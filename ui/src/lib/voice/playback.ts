/**
 * Sequential PCM playback for `/ws/voice` output segments.
 *
 * Raw 24k PCM16LE chunks are decoded, resampled to the AudioContext rate,
 * faded (8 ms in/out to avoid clicks), and scheduled back-to-back on
 * AudioBufferSourceNodes. `audio.flush` / local barge-in stop every source and
 * clear the queue; unstarted filler clips are dropped once an answer starts.
 */

import { decodePcm16, fadeIn, StreamingResampler } from './pcm';
import { VOICE_OUTPUT_SAMPLE_RATE, type VoiceAudioSegmentKind } from './protocol';

const SEGMENT_FADE_IN_MS = 4;
/** Cap the scheduled-ahead horizon (30 s) so a stalled consumer cannot queue forever. */
const MAX_QUEUED_AHEAD_SEC = 30;

interface ActiveSegment {
  segmentId: string;
  kind: VoiceAudioSegmentKind;
  sampleRate: number;
}

interface ScheduledSource {
  node: AudioBufferSourceNode;
  kind: VoiceAudioSegmentKind;
  startAt: number;
  endAt: number;
}

export class VoicePlaybackQueue {
  private readonly context: AudioContext;
  private readonly sources: ScheduledSource[] = [];
  private segment: ActiveSegment | null = null;
  private resampler: StreamingResampler | null = null;
  private segmentFirstChunk = true;
  private nextStartAt = 0;
  private answerStarted = false;

  constructor(context: AudioContext) {
    this.context = context;
  }

  beginSegment(info: {
    segmentId: string;
    kind: VoiceAudioSegmentKind;
    sampleRate?: number;
  }): void {
    const sampleRate = info.sampleRate ?? VOICE_OUTPUT_SAMPLE_RATE;
    this.segment = {
      segmentId: info.segmentId,
      kind: info.kind,
      sampleRate,
    };
    // Keep resampling phase/last sample continuous across every streamed
    // chunk; a fresh resampler per chunk (and per-chunk fades) made streamed
    // 166 ms TTS frames sound warbled/robotic.
    this.resampler = new StreamingResampler(sampleRate, this.context.sampleRate);
    this.segmentFirstChunk = true;
    if (info.kind !== 'filler') {
      this.answerStarted = true;
      this.dropUnstartedFillers();
    } else {
      // A new filler arrives at the start of a new turn (or before the answer):
      // clear the previous turn's answer flag so the filler is not dropped.
      this.answerStarted = false;
    }
  }

  pushChunk(bytes: ArrayBuffer | ArrayBufferView): void {
    const segment = this.segment;
    if (!segment) return;
    if (segment.kind === 'filler' && this.answerStarted) return;

    const decoded = decodePcm16(bytes);
    if (decoded.length === 0) return;

    const sampleRate = this.context.sampleRate;
    const resampler =
      this.resampler ?? (this.resampler = new StreamingResampler(segment.sampleRate, sampleRate));
    const resampled = resampler.push(decoded);
    if (resampled.length === 0) return;
    // Fade only the very first samples of a segment; fading every chunk's
    // edges produced an audible dip at every TTS frame boundary (8 ms in/out
    // per 166 ms frame).
    const samples = this.segmentFirstChunk
      ? fadeIn(resampled, sampleRate, SEGMENT_FADE_IN_MS)
      : resampled;
    this.segmentFirstChunk = false;

    const now = this.context.currentTime;
    if (this.nextStartAt - now > MAX_QUEUED_AHEAD_SEC) return;

    const buffer = this.context.createBuffer(1, samples.length, sampleRate);
    buffer.getChannelData(0).set(samples);

    const node = this.context.createBufferSource();
    node.buffer = buffer;
    node.connect(this.context.destination);

    const startAt = Math.max(now, this.nextStartAt);
    const entry: ScheduledSource = {
      node,
      kind: segment.kind,
      startAt,
      endAt: startAt + buffer.duration,
    };
    node.onended = () => {
      this.removeSource(entry);
      try {
        node.disconnect();
      } catch {
        /* already disconnected */
      }
    };
    node.start(startAt);
    this.sources.push(entry);
    this.nextStartAt = entry.endAt;
  }

  endSegment(segmentId?: string): void {
    if (!segmentId || !this.segment || this.segment.segmentId === segmentId) {
      this.segment = null;
      this.resampler = null;
      this.segmentFirstChunk = true;
    }
  }

  /** Stop everything immediately (barge-in, `audio.flush`, hangup). */
  flush(): void {
    const now = this.context.currentTime;
    const entries = this.sources.splice(0, this.sources.length);
    for (const entry of entries) {
      entry.node.onended = null;
      try {
        entry.node.stop();
      } catch {
        /* never started or already ended */
      }
      try {
        entry.node.disconnect();
      } catch {
        /* already disconnected */
      }
    }
    this.segment = null;
    this.resampler = null;
    this.segmentFirstChunk = true;
    this.nextStartAt = now;
    this.answerStarted = false;
  }

  /** True while any scheduled audio is still sounding (or queued to sound). */
  isPlaying(): boolean {
    const now = this.context.currentTime;
    return this.sources.some((entry) => entry.endAt > now);
  }

  /**
   * True while playback is sounding or a segment is still open (waiting for
   * more chunks). The open-segment half is important: provider TTS bursts can
   * leave short scheduling gaps, and uploading mic audio in such a gap could
   * feed the speaker tail/echo back into STT.
   */
  isBusy(): boolean {
    return this.segment !== null || this.isPlaying();
  }

  get activeSourceCount(): number {
    return this.sources.length;
  }

  private removeSource(target: ScheduledSource): void {
    const index = this.sources.indexOf(target);
    if (index >= 0) this.sources.splice(index, 1);
    if (this.sources.length === 0) {
      this.nextStartAt = this.context.currentTime;
    }
  }

  /**
   * Drop fillers that have not begun yet; a filler already sounding is left to
   * finish so the answer does not start with an abrupt cut.
   */
  private dropUnstartedFillers(): void {
    const now = this.context.currentTime;
    for (let i = this.sources.length - 1; i >= 0; i--) {
      const entry = this.sources[i];
      if (!entry) continue;
      if (entry.kind !== 'filler' || entry.startAt <= now) continue;
      this.sources.splice(i, 1);
      entry.node.onended = null;
      try {
        entry.node.stop();
      } catch {
        /* already stopped */
      }
      try {
        entry.node.disconnect();
      } catch {
        /* already disconnected */
      }
    }
    let next = now;
    for (const entry of this.sources) {
      if (entry.endAt > next) next = entry.endAt;
    }
    this.nextStartAt = next;
  }
}

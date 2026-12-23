/**
 * Sequential PCM playback for `/ws/voice` output segments.
 *
 * Raw 24k PCM16LE chunks are decoded, resampled to the AudioContext rate,
 * faded (8 ms in/out to avoid clicks), and scheduled back-to-back on
 * AudioBufferSourceNodes. `audio.flush` / local barge-in stop every source and
 * clear the queue; unstarted filler clips are dropped once an answer starts.
 */

import { decodePcm16, fadeInOut, resampleLinear } from './pcm';
import { VOICE_OUTPUT_SAMPLE_RATE, type VoiceAudioSegmentKind } from './protocol';

const FADE_MS = 8;
/** Cap the scheduled-ahead horizon (10 s) so a stalled consumer cannot queue forever. */
const MAX_QUEUED_AHEAD_SEC = 10;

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
    this.segment = {
      segmentId: info.segmentId,
      kind: info.kind,
      sampleRate: info.sampleRate ?? VOICE_OUTPUT_SAMPLE_RATE,
    };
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
    const samples =
      segment.sampleRate === sampleRate
        ? decoded.slice()
        : resampleLinear(decoded, segment.sampleRate, sampleRate);
    if (samples.length === 0) return;
    fadeInOut(samples, sampleRate, FADE_MS);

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
    this.nextStartAt = now;
    this.answerStarted = false;
  }

  /** True while any scheduled audio is still sounding (or queued to sound). */
  isPlaying(): boolean {
    const now = this.context.currentTime;
    return this.sources.some((entry) => entry.endAt > now);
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

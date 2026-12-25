/**
 * Sequential PCM playback for `/ws/voice` output segments.
 *
 * Raw 24k PCM16LE chunks are decoded, resampled to the AudioContext rate,
 * faded (8 ms in/out to avoid clicks), and scheduled back-to-back on
 * AudioBufferSourceNodes. `audio.flush` / local barge-in stop every source and
 * clear the queue; unstarted filler clips are dropped once an answer starts.
 */

import { fadeIn, Pcm16StreamDecoder, StreamingResampler } from './pcm';
import { VOICE_OUTPUT_SAMPLE_RATE, type VoiceAudioSegmentKind } from './protocol';

const SEGMENT_FADE_IN_MS = 4;
/** Short fade-out when a newer reply interrupts already-sounding audio. */
const SEGMENT_FADE_OUT_MS = 35;
const SEGMENT_FADE_OUT_SEC = SEGMENT_FADE_OUT_MS / 1000;
/** Pause server TTS once ahead-of-playback scheduling exceeds this. */
const HIGH_WATER_AHEAD_SEC = 2;
/** Resume server TTS once buffered playback falls below this. */
const LOW_WATER_AHEAD_SEC = 0.5;

export interface VoicePlaybackQueueOptions {
  /** Called when playback lookahead crosses the high/low water marks. */
  onBackpressure?: (paused: boolean, segmentId?: string) => void;
  /** Called when local playback fully drains (no open segment, no audio left). */
  onIdle?: (segmentId?: string) => void;
}

interface ActiveSegment {
  segmentId: string;
  kind: VoiceAudioSegmentKind;
  sampleRate: number;
}

interface ScheduledSource {
  node: AudioBufferSourceNode;
  gain?: GainNode;
  segmentId: string;
  kind: VoiceAudioSegmentKind;
  startAt: number;
  endAt: number;
}

export class VoicePlaybackQueue {
  private readonly context: AudioContext;
  private readonly sources: ScheduledSource[] = [];
  private readonly onBackpressure?: (paused: boolean, segmentId?: string) => void;
  private readonly onIdle?: (segmentId?: string) => void;
  private segment: ActiveSegment | null = null;
  private resampler: StreamingResampler | null = null;
  private readonly pcmDecoder = new Pcm16StreamDecoder();
  private segmentFirstChunk = true;
  private nextStartAt = 0;
  private answerStarted = false;
  private backpressured = false;
  private lastSegmentId?: string;
  private idleNotified = true;

  constructor(context: AudioContext, options: VoicePlaybackQueueOptions = {}) {
    this.context = context;
    this.onBackpressure = options.onBackpressure;
    this.onIdle = options.onIdle;
  }

  beginSegment(info: {
    segmentId: string;
    kind: VoiceAudioSegmentKind;
    sampleRate?: number;
  }): void {
    const sampleRate = info.sampleRate ?? VOICE_OUTPUT_SAMPLE_RATE;
    const previousSegmentId = this.segment?.segmentId ?? this.lastSegmentId;
    this.segment = {
      segmentId: info.segmentId,
      kind: info.kind,
      sampleRate,
    };
    this.lastSegmentId = info.segmentId;
    this.idleNotified = false;
    // Keep resampling phase/last sample continuous across every streamed
    // chunk; a fresh resampler per chunk (and per-chunk fades) made streamed
    // 166 ms TTS frames sound warbled/robotic.
    this.resampler = new StreamingResampler(sampleRate, this.context.sampleRate);
    // Each audio.start begins a fresh provider byte stream / sample alignment.
    this.pcmDecoder.reset();
    this.segmentFirstChunk = true;
    if (info.kind !== 'filler') {
      this.answerStarted = true;
      this.dropUnstartedFillers();
      // A new answer run interrupts previously scheduled answer/notice audio
      // (a new reply cuts off the previous reply instead of queueing behind it)
      // unless it continues the same segment.
      if (info.kind === 'answer' && previousSegmentId !== info.segmentId) {
        this.interruptNonFillerSegments(info.segmentId);
      }
    } else {
      // A new filler arrives at the start of a new turn (or before the answer):
      // clear the previous turn's answer flag so the filler is not dropped.
      if (this.answerStarted) {
        // The previous reply's audio tail must not keep playing under a new
        // turn's thinking filler.
        this.interruptNonFillerSegments(info.segmentId);
      }
      this.answerStarted = false;
    }
  }

  pushChunk(bytes: ArrayBuffer | ArrayBufferView): void {
    const segment = this.segment;
    if (!segment) return;
    if (segment.kind === 'filler' && this.answerStarted) return;

    // Frame across WS messages: one PCM16 sample can be split between chunks.
    const decoded = this.pcmDecoder.push(bytes);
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
    // Schedule every chunk of the current reply: silently returning here would
    // truncate long answers (>30 s) instead of playing them back.
    const buffer = this.context.createBuffer(1, samples.length, sampleRate);
    buffer.getChannelData(0).set(samples);

    const node = this.context.createBufferSource();
    node.buffer = buffer;
    // Optional per-source gain so an interrupting reply can fade the old
    // audio out instead of cutting it with an audible click.
    let gain: GainNode | undefined;
    const createGain = (this.context as { createGain?: () => GainNode }).createGain;
    if (typeof createGain === 'function') {
      try {
        gain = createGain.call(this.context);
        node.connect(gain);
        gain.connect(this.context.destination);
      } catch {
        gain = undefined;
        node.connect(this.context.destination);
      }
    } else {
      node.connect(this.context.destination);
    }

    const startAt = Math.max(now, this.nextStartAt);
    const entry: ScheduledSource = {
      node,
      ...(gain ? { gain } : {}),
      segmentId: segment.segmentId,
      kind: segment.kind,
      startAt,
      endAt: startAt + buffer.duration,
    };
    node.onended = () => {
      this.removeSource(entry);
      this.disconnectSource(entry);
    };
    node.start(startAt);
    this.sources.push(entry);
    this.nextStartAt = entry.endAt;
    this.updateBackpressure();
  }

  endSegment(segmentId?: string): void {
    if (!segmentId || !this.segment || this.segment.segmentId === segmentId) {
      this.segment = null;
      this.resampler = null;
      this.segmentFirstChunk = true;
      this.maybeNotifyIdle();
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
      this.disconnectSource(entry);
    }
    this.segment = null;
    this.resampler = null;
    this.pcmDecoder.reset();
    this.segmentFirstChunk = true;
    this.nextStartAt = now;
    this.answerStarted = false;
    this.setBackpressured(false);
    this.maybeNotifyIdle();
  }

  get isBackpressured(): boolean {
    return this.backpressured;
  }

  private updateBackpressure(): void {
    const ahead = Math.max(0, this.nextStartAt - this.context.currentTime);
    if (!this.backpressured && ahead >= HIGH_WATER_AHEAD_SEC) {
      this.setBackpressured(true);
    } else if (this.backpressured && ahead <= LOW_WATER_AHEAD_SEC) {
      this.setBackpressured(false);
    }
  }

  private setBackpressured(paused: boolean): void {
    if (this.backpressured === paused) return;
    this.backpressured = paused;
    try {
      this.onBackpressure?.(paused, this.lastSegmentId);
    } catch {
      /* transport closed or callback faulty: playback still drains locally */
    }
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
    this.updateBackpressure();
    this.maybeNotifyIdle();
  }

  private disconnectSource(entry: ScheduledSource): void {
    try {
      entry.node.disconnect();
    } catch {
      /* already disconnected */
    }
    if (entry.gain) {
      try {
        entry.gain.disconnect();
      } catch {
        /* already disconnected */
      }
    }
  }

  /** Re-announce the current pause so a context suspend/resume updates the server reason. */
  notifyContextState(): void {
    if (!this.backpressured) return;
    try {
      this.onBackpressure?.(true, this.lastSegmentId);
    } catch {
      /* transport closed or callback faulty */
    }
  }

  private maybeNotifyIdle(): void {
    if (this.idleNotified) return;
    if (this.segment !== null || this.sources.length > 0) return;
    this.idleNotified = true;
    try {
      this.onIdle?.(this.lastSegmentId);
    } catch {
      /* transport closed or callback faulty */
    }
  }

  /**
   * Stop previously scheduled answer/notice audio when a new reply (or a new
   * turn's filler) starts. Sounding sources fade out over ~35 ms; unstarted
   * ones are dropped silently. Fillers and the incoming segment are kept.
   */
  private interruptNonFillerSegments(keepSegmentId: string): void {
    const now = this.context.currentTime;
    const remaining: ScheduledSource[] = [];
    let interruptedAudible = false;
    for (const entry of this.sources) {
      if (entry.kind === 'filler' || entry.segmentId === keepSegmentId) {
        remaining.push(entry);
        continue;
      }
      const sounding = entry.startAt <= now + 0.001 && entry.endAt > now;
      if (sounding) {
        interruptedAudible = true;
        const gain = entry.gain;
        const param = gain?.gain;
        if (param && typeof param.linearRampToValueAtTime === 'function') {
          try {
            if (typeof param.cancelScheduledValues === 'function') {
              param.cancelScheduledValues(now);
            }
            if (typeof param.setValueAtTime === 'function') {
              param.setValueAtTime(param.value ?? 1, now);
            }
            param.linearRampToValueAtTime(0, now + SEGMENT_FADE_OUT_SEC);
          } catch {
            /* fall back to an immediate stop below */
          }
        }
        const fadeAt = now + SEGMENT_FADE_OUT_SEC + 0.01;
        entry.node.onended = () => {
          this.disconnectSource(entry);
        };
        try {
          entry.node.stop(fadeAt);
        } catch {
          /* never started or already ended */
          this.disconnectSource(entry);
        }
      } else {
        entry.node.onended = null;
        try {
          entry.node.stop();
        } catch {
          /* never started or already ended */
        }
        this.disconnectSource(entry);
      }
    }
    this.sources.splice(0, this.sources.length, ...remaining);
    let next = interruptedAudible ? now + SEGMENT_FADE_OUT_SEC : now;
    for (const entry of remaining) {
      if (entry.endAt > next) next = entry.endAt;
    }
    this.nextStartAt = next;
    this.updateBackpressure();
    this.maybeNotifyIdle();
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
    this.updateBackpressure();
  }
}

/**
 * Sequential PCM playback for `/ws/voice` output segments.
 *
 * Raw 24k PCM16LE chunks are decoded, resampled to the AudioContext rate,
 * faded (4 ms in) and scheduled back-to-back on AudioBufferSourceNodes.
 * `audio.flush` / local barge-in stop sources with a short fade-out and clear
 * the queue; unstarted filler clips are dropped once an answer starts.
 *
 * Soft barge-in: `holdForBargeIn()` silences current sources while retaining
 * their unplayed tail (computed against audible-now = currentTime - output
 * latency), buffers incoming raw bytes and defers `endSegment`. The server
 * either accepts the barge-in (`audio.flush`, which cancels the held state) or
 * rejects it (`barge_in.cancel` -> `resumeFromBargeIn()` reschedules the tail
 * and continues decoding the buffered bytes in order).
 */

import { fadeIn, Pcm16StreamDecoder, StreamingResampler } from './pcm';
import { VOICE_OUTPUT_SAMPLE_RATE, type VoiceAudioSegmentKind } from './protocol';

const SEGMENT_FADE_IN_MS = 4;
/** Short fade-out when a newer reply interrupts already-sounding audio. */
const SEGMENT_FADE_OUT_MS = 35;
const SEGMENT_FADE_OUT_SEC = SEGMENT_FADE_OUT_MS / 1000;
/** Short fade-out/hold ramp so a held source stops without an audible click. */
const HOLD_FADE_OUT_MS = 20;
/** Fade-in applied to the first rescheduled chunk after a rejected barge-in. */
const RESUME_FADE_IN_MS = 4;
/** Pause server TTS once ahead-of-playback scheduling exceeds this. */
const HIGH_WATER_AHEAD_SEC = 2;
/** Resume server TTS once buffered playback falls below this. */
const LOW_WATER_AHEAD_SEC = 1;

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
  /** Resampled Float32 samples held for a soft barge-in resume. */
  samples: Float32Array;
}

interface HeldTail {
  samples: Float32Array;
  segmentId: string;
  kind: VoiceAudioSegmentKind;
}

interface SegmentStartInfo {
  segmentId: string;
  kind: VoiceAudioSegmentKind;
  sampleRate?: number;
}

interface HeldEvent {
  type: 'begin';
  info: SegmentStartInfo;
}
interface HeldChunkEvent {
  type: 'chunk';
  bytes: Uint8Array;
  segmentId?: string;
}
interface HeldEndEvent {
  type: 'end';
  segmentId?: string;
}

type HeldEventUnion = HeldEvent | HeldChunkEvent | HeldEndEvent;

function heldEventSegmentId(event: HeldEventUnion): string | undefined {
  return event.type === 'begin' ? event.info.segmentId : event.segmentId;
}

function copyBytes(bytes: ArrayBuffer | ArrayBufferView): Uint8Array {
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes.slice(0));
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength).slice();
}

export class VoicePlaybackQueue {
  private readonly context: AudioContext;
  /** Master output gain used by the local speaker-mute toggle. */
  private readonly masterGain: GainNode | null = null;
  /** Output analyser driving the orb's speaking-level animation. */
  private readonly analyser: AnalyserNode | null = null;
  private analyserBuffer: Float32Array<ArrayBuffer> | null = null;
  private outputMuted = false;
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
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  /** Render-time end of the latest scheduled source (used to delay idle). */
  private lastEndAt = 0;
  private held = false;
  private heldSegmentId?: string;
  private heldCurrentSegmentId?: string;
  private heldTails: HeldTail[] = [];
  /** Protocol events buffered while held, in arrival order (begin → chunk → end). */
  private heldEvents: HeldEventUnion[] = [];

  constructor(context: AudioContext, options: VoicePlaybackQueueOptions = {}) {
    this.context = context;
    this.onBackpressure = options.onBackpressure;
    this.onIdle = options.onIdle;
    const createGain = (context as { createGain?: () => GainNode }).createGain;
    if (typeof createGain === 'function') {
      try {
        const master = createGain.call(context);
        master.gain.value = 1;
        this.masterGain = master;
      } catch {
        /* fall back to per-source gains connected directly to destination */
      }
    }
    const createAnalyser = (context as { createAnalyser?: () => AnalyserNode }).createAnalyser;
    if (this.masterGain && typeof createAnalyser === 'function') {
      try {
        const analyser = createAnalyser.call(context);
        analyser.fftSize = 256;
        if (typeof analyser.smoothingTimeConstant === 'number') {
          analyser.smoothingTimeConstant = 0.3;
        }
        // Keep the analyser on the path to the destination so the audio graph
        // actually pulls/render it, and read the post-master (muted) signal.
        this.masterGain.connect(analyser);
        analyser.connect(context.destination);
        this.analyser = analyser;
        this.analyserBuffer = new Float32Array(analyser.fftSize);
        return;
      } catch {
        /* level animation degrades to no signal; connect master directly */
      }
    }
    if (this.masterGain) {
      try {
        this.masterGain.connect(context.destination);
      } catch {
        /* ignore */
      }
    }
  }

  /**
   * Mute or unmute audible output without pausing the queue: scheduled PCM
   * keeps playing into the muted master gain, so `audio.end`, playback.idle
   * and the server TTS pipeline advance exactly as if the user were listening.
   */
  setOutputMuted(muted: boolean): void {
    this.outputMuted = muted;
    if (this.masterGain) {
      try {
        this.masterGain.gain.value = muted ? 0 : 1;
      } catch {
        /* keep the previous gain if the param is unavailable */
      }
      return;
    }
    for (const entry of this.sources) {
      if (!entry.gain) continue;
      try {
        entry.gain.gain.value = muted ? 0 : 1;
      } catch {
        /* ignore */
      }
    }
  }

  /** Current audible output RMS normalised to 0..1, for the orb animation. */
  getOutputLevel(): number {
    if (!this.analyser || !this.analyserBuffer) return 0;
    try {
      if (typeof this.analyser.getFloatTimeDomainData === 'function') {
        this.analyser.getFloatTimeDomainData(this.analyserBuffer);
      } else {
        return 0;
      }
    } catch {
      return 0;
    }
    let sum = 0;
    for (let i = 0; i < this.analyserBuffer.length; i++) {
      const sample = this.analyserBuffer[i] ?? 0;
      sum += sample * sample;
    }
    const rms = Math.sqrt(sum / this.analyserBuffer.length);
    return Math.min(1, rms * 2.2);
  }

  beginSegment(info: SegmentStartInfo): void {
    if (this.held) {
      // Preserve protocol order while held: a new segment can arrive in flight
      // before the server processes barge_in. Replaying it after the old
      // segment's buffered bytes keeps each chunk on its own decoder/resampler
      // and prevents a new answer from being decoded as the old segment.
      const infoCopy: SegmentStartInfo = { ...info };
      this.heldEvents.push({ type: 'begin', info: infoCopy });
      this.heldCurrentSegmentId = infoCopy.segmentId;
      this.idleNotified = false;
      return;
    }
    const sampleRate = info.sampleRate ?? VOICE_OUTPUT_SAMPLE_RATE;
    const previousSegmentId = this.segment?.segmentId ?? this.lastSegmentId;
    this.clearIdleTimer();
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
    if (this.held) {
      this.heldEvents.push({
        type: 'chunk',
        bytes: copyBytes(bytes),
        ...(this.heldCurrentSegmentId ? { segmentId: this.heldCurrentSegmentId } : {}),
      });
      return;
    }
    this.pushChunkNow(bytes);
  }

  private pushChunkNow(bytes: ArrayBuffer | ArrayBufferView): void {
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
    const startAt = Math.max(now, this.nextStartAt);
    const entry = this.scheduleSamples(samples, segment.segmentId, segment.kind, startAt);
    this.nextStartAt = entry.endAt;
    this.updateBackpressure();
  }

  private scheduleSamples(
    samples: Float32Array,
    segmentId: string,
    kind: VoiceAudioSegmentKind,
    startAt: number,
  ): ScheduledSource {
    const sampleRate = this.context.sampleRate;
    // Schedule every chunk of the current reply: silently returning here would
    // truncate long answers (>30 s) instead of playing them back.
    const buffer = this.context.createBuffer(1, samples.length, sampleRate);
    buffer.getChannelData(0).set(samples);

    const node = this.context.createBufferSource();
    node.buffer = buffer;
    // Optional per-source gain so an interrupting/hold/flush can fade the old
    // audio out instead of cutting it with an audible click.
    let gain: GainNode | undefined;
    const target = this.masterGain ?? this.context.destination;
    const createGain = (this.context as { createGain?: () => GainNode }).createGain;
    if (typeof createGain === 'function') {
      try {
        gain = createGain.call(this.context);
        node.connect(gain);
        gain.connect(target);
      } catch {
        gain = undefined;
        node.connect(target);
      }
    } else {
      node.connect(target);
    }
    if (!this.masterGain && gain) {
      try {
        gain.gain.value = this.outputMuted ? 0 : 1;
      } catch {
        /* ignore */
      }
    }

    const entry: ScheduledSource = {
      node,
      ...(gain ? { gain } : {}),
      segmentId,
      kind,
      startAt,
      endAt: startAt + buffer.duration,
      samples,
    };
    node.onended = () => {
      this.removeSource(entry);
      this.disconnectSource(entry);
    };
    node.start(startAt);
    this.sources.push(entry);
    this.lastEndAt = Math.max(this.lastEndAt, entry.endAt);
    return entry;
  }

  endSegment(segmentId?: string): void {
    if (this.held) {
      this.heldEvents.push({
        type: 'end',
        ...(segmentId !== undefined ? { segmentId } : {}),
      });
      if (!segmentId || this.heldCurrentSegmentId === segmentId) {
        this.heldCurrentSegmentId = undefined;
      }
      return;
    }
    if (!segmentId || !this.segment || this.segment.segmentId === segmentId) {
      this.segment = null;
      this.resampler = null;
      this.segmentFirstChunk = true;
      this.maybeNotifyIdle();
    }
  }

  /**
   * Stop everything (local barge-in flush, `audio.flush`, hangup) or, when a
   * `segmentId` is given, only the matching segment's sources/state. Clears any
   * held soft-barge-in state.
   */
  flush(segmentId?: string): void {
    const now = this.context.currentTime;
    if (segmentId === undefined) {
      this.clearIdleTimer();
      this.cancelHeldState();
      const entries = this.sources.splice(0, this.sources.length);
      for (const entry of entries) this.stopSourceQuietly(entry, now, SEGMENT_FADE_OUT_MS);
      this.segment = null;
      this.resampler = null;
      this.pcmDecoder.reset();
      this.segmentFirstChunk = true;
      this.nextStartAt = now;
      this.answerStarted = false;
      this.lastEndAt = now;
      this.setBackpressured(false);
      this.notifyIdleNow();
      return;
    }

    const remaining: ScheduledSource[] = [];
    for (const entry of this.sources) {
      if (entry.segmentId === segmentId) {
        this.stopSourceQuietly(entry, now, SEGMENT_FADE_OUT_MS);
      } else {
        remaining.push(entry);
      }
    }
    this.sources.splice(0, this.sources.length, ...remaining);

    if (this.held) {
      const ownedBefore =
        this.heldSegmentId === segmentId || this.heldCurrentSegmentId === segmentId;
      const tailsBefore = this.heldTails.length;
      const eventsBefore = this.heldEvents.length;
      this.heldTails = this.heldTails.filter((tail) => tail.segmentId !== segmentId);
      this.heldEvents = this.heldEvents.filter((event) => heldEventSegmentId(event) !== segmentId);
      const removed =
        this.heldTails.length !== tailsBefore || this.heldEvents.length !== eventsBefore;
      if (this.heldCurrentSegmentId === segmentId) this.heldCurrentSegmentId = undefined;
      if (this.heldSegmentId === segmentId) {
        this.heldSegmentId =
          this.heldTails[0]?.segmentId ??
          this.heldEvents.map(heldEventSegmentId).find((id) => id !== undefined);
      }
      if ((ownedBefore || removed) && this.heldTails.length === 0 && this.heldEvents.length === 0) {
        this.held = false;
        this.heldSegmentId = undefined;
        this.heldCurrentSegmentId = undefined;
        this.lastEndAt = Math.max(this.lastEndAt, now);
      } else if (ownedBefore) {
        this.lastEndAt = Math.max(this.lastEndAt, now);
      }
    }

    if (this.segment?.segmentId === segmentId) {
      const kind = this.segment.kind;
      this.segment = null;
      this.resampler = null;
      this.pcmDecoder.reset();
      this.segmentFirstChunk = true;
      if (kind !== 'filler') this.answerStarted = false;
    }

    let next = now;
    for (const entry of remaining) {
      if (entry.endAt > next) next = entry.endAt;
    }
    this.nextStartAt = next;
    this.lastEndAt = next;
    this.updateBackpressure();
    this.maybeNotifyIdle();
  }

  /**
   * Soft barge-in hold: retain the not-yet-audible tail, stop current sources
   * quietly, buffer incoming bytes and defer segment ends until resume/flush.
   * Idempotent while already held.
   */
  holdForBargeIn(): void {
    if (this.held) return;
    this.held = true;
    this.heldSegmentId = this.segment?.segmentId ?? this.lastSegmentId;
    this.heldCurrentSegmentId = this.heldSegmentId;
    this.heldEvents = [];
    this.clearIdleTimer();
    const now = this.context.currentTime;
    const latency = this.outputLatency();
    const audibleNow = now - latency;
    const sampleRate = this.context.sampleRate;
    const entries = this.sources.splice(0, this.sources.length);
    const holdFadeSec = HOLD_FADE_OUT_MS / 1000;
    for (const entry of entries) {
      const sounding = entry.startAt <= now + 0.001 && entry.endAt > now;
      const elapsedSinceAudible = Math.max(0, audibleNow - entry.startAt);
      // A sounding source keeps fading out for holdFadeSec after the hold;
      // advance the retained offset by that window so resume does not replay
      // audio the listener already heard during the fade-out.
      const heardSec = elapsedSinceAudible + (sounding ? holdFadeSec : 0);
      const offset = Math.min(entry.samples.length, Math.max(0, Math.ceil(heardSec * sampleRate)));
      if (offset < entry.samples.length) {
        this.heldTails.push({
          samples: offset > 0 ? entry.samples.slice(offset) : entry.samples,
          segmentId: entry.segmentId,
          kind: entry.kind,
        });
      }
      this.stopSourceQuietly(entry, now, HOLD_FADE_OUT_MS);
    }
    this.nextStartAt = now;
    this.setBackpressured(false);
  }

  /**
   * Resume a held soft barge-in: reschedule the retained tail from now with a
   * short fade-in, then replay the buffered raw bytes through the preserved
   * decoder/resampler and apply deferred `endSegment` calls in order.
   */
  resumeFromBargeIn(): void {
    if (!this.held) return;
    this.held = false;
    const now = this.context.currentTime;
    const tails = this.heldTails;
    const events = this.heldEvents;
    this.heldTails = [];
    this.heldEvents = [];
    this.heldSegmentId = undefined;
    this.heldCurrentSegmentId = undefined;

    const sampleRate = this.context.sampleRate;
    let cursor = now;
    let first = true;
    for (const tail of tails) {
      if (tail.samples.length === 0) continue;
      const samples = first
        ? fadeIn(tail.samples.slice(), sampleRate, RESUME_FADE_IN_MS)
        : tail.samples;
      first = false;
      const entry = this.scheduleSamples(samples, tail.segmentId, tail.kind, cursor);
      cursor = entry.endAt;
    }
    this.nextStartAt = Math.max(now, cursor);
    if (cursor > now) this.lastEndAt = Math.max(this.lastEndAt, cursor);

    // Replay buffered protocol events in arrival order so each segment starts
    // with its own decoder/resampler and endSegment is applied where it arrived.
    for (const event of events) {
      if (event.type === 'begin') this.beginSegment(event.info);
      else if (event.type === 'chunk') this.pushChunkNow(event.bytes);
      else this.endSegment(event.segmentId);
    }
    this.updateBackpressure();
    this.maybeNotifyIdle();
  }

  private cancelHeldState(): void {
    this.held = false;
    this.heldSegmentId = undefined;
    this.heldCurrentSegmentId = undefined;
    this.heldTails = [];
    this.heldEvents = [];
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

  private outputLatency(): number {
    const context = this.context as AudioContext & {
      baseLatency?: number;
      outputLatency?: number;
    };
    const base =
      typeof context.baseLatency === 'number' && Number.isFinite(context.baseLatency)
        ? Math.max(0, context.baseLatency)
        : 0;
    const output =
      typeof context.outputLatency === 'number' && Number.isFinite(context.outputLatency)
        ? Math.max(0, context.outputLatency)
        : 0;
    return base + output;
  }

  /** True while any scheduled audio is still audible (or queued to sound). */
  isPlaying(): boolean {
    const now = this.context.currentTime;
    const latency = this.outputLatency();
    if (this.sources.some((entry) => entry.endAt + latency > now)) return true;
    if (this.held && this.heldTails.length > 0) return true;
    return !this.idleNotified && this.segment === null && this.lastEndAt + latency > now;
  }

  /**
   * True while playback is sounding, held or a segment is still open (waiting
   * for more chunks). The open-segment half is important: provider TTS bursts
   * can leave short scheduling gaps, and uploading mic audio in such a gap
   * could feed the speaker tail/echo back into STT.
   */
  isBusy(): boolean {
    return this.held || this.segment !== null || this.isPlaying();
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

  /**
   * Stop one source quietly: sounding sources get a short gain fade-out before
   * stop; unstarted ones are dropped immediately. The source is assumed to have
   * been removed from `sources` already.
   */
  private stopSourceQuietly(entry: ScheduledSource, now: number, fadeMs: number): void {
    const fadeSec = fadeMs / 1000;
    const sounding = entry.startAt <= now + 0.001 && entry.endAt > now;
    if (sounding) {
      const param = entry.gain?.gain;
      if (param && typeof param.linearRampToValueAtTime === 'function') {
        try {
          if (typeof param.cancelScheduledValues === 'function') {
            param.cancelScheduledValues(now);
          }
          if (typeof param.setValueAtTime === 'function') {
            param.setValueAtTime(param.value ?? 1, now);
          }
          param.linearRampToValueAtTime(0, now + fadeSec);
        } catch {
          /* fall back to an immediate stop below */
        }
      }
      entry.node.onended = () => {
        this.disconnectSource(entry);
      };
      try {
        entry.node.stop(now + fadeSec + 0.01);
      } catch {
        /* never started or already ended */
        this.disconnectSource(entry);
      }
      return;
    }
    entry.node.onended = null;
    try {
      entry.node.stop();
    } catch {
      /* never started or already ended */
    }
    this.disconnectSource(entry);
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

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private notifyIdleNow(): void {
    if (this.idleNotified) return;
    this.clearIdleTimer();
    this.idleNotified = true;
    try {
      this.onIdle?.(this.lastSegmentId);
    } catch {
      /* transport closed or callback faulty */
    }
  }

  private maybeNotifyIdle(): void {
    if (this.idleNotified) return;
    if (this.held || this.segment !== null || this.sources.length > 0) {
      this.clearIdleTimer();
      return;
    }
    const remainingSec = this.lastEndAt + this.outputLatency() - this.context.currentTime;
    if (remainingSec > 0) {
      if (this.idleTimer === null) {
        this.idleTimer = setTimeout(
          () => {
            this.idleTimer = null;
            if (
              this.idleNotified ||
              this.held ||
              this.segment !== null ||
              this.sources.length > 0
            ) {
              return;
            }
            this.notifyIdleNow();
          },
          Math.ceil(remainingSec * 1000),
        );
      }
      return;
    }
    this.notifyIdleNow();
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
    this.lastEndAt = next;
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
    this.lastEndAt = next;
    this.updateBackpressure();
  }
}

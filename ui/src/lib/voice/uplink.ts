/**
 * Local VAD-gated uplink buffer.
 *
 * The browser keeps only a short pre-roll ring of the most recent 16k PCM
 * frames while nothing is being uploaded. When local VAD reports speech onset,
 * the hook sends `speech.start` and flushes this pre-roll plus the speech
 * frames; silence between utterances never goes over the network. Frames that
 * arrive while an utterance is streaming are sent immediately when the server
 * can accept them (or dropped during local playback to avoid hearing the
 * agent's own voice).
 */
import { VOICE_FRAME_MS } from './protocol';

export const DEFAULT_UPLINK_PREROLL_MS = 320;

export function prerollFrameCount(prerollMs: number | undefined): number {
  const ms = prerollMs === undefined ? DEFAULT_UPLINK_PREROLL_MS : prerollMs;
  if (!Number.isFinite(ms) || ms <= 0) return 0;
  return Math.max(1, Math.ceil(ms / VOICE_FRAME_MS));
}

export class VoiceUplinkGate {
  private streaming = false;
  private preroll: ArrayBuffer[] = [];

  constructor(
    private readonly maxPrerollFrames: number = prerollFrameCount(DEFAULT_UPLINK_PREROLL_MS),
  ) {}

  get isStreaming(): boolean {
    return this.streaming;
  }

  get bufferedFrameCount(): number {
    return this.preroll.length;
  }

  /**
   * Account for one assembled 40 ms frame.
   * @param sendNow whether the hook can send binary audio right now
   * @returns true when the caller should send this frame immediately
   */
  acceptFrame(frame: ArrayBuffer, sendNow: boolean): boolean {
    if (this.streaming) return sendNow;
    if (this.maxPrerollFrames <= 0 || frame.byteLength === 0) return false;
    this.preroll.push(frame);
    while (this.preroll.length > this.maxPrerollFrames) this.preroll.shift();
    return false;
  }

  /** Enter an utterance: returns the buffered pre-roll to upload before live frames. */
  beginUtterance(): ArrayBuffer[] {
    if (this.streaming) return [];
    this.streaming = true;
    const preroll = this.preroll;
    this.preroll = [];
    return preroll;
  }

  /** Leave the utterance and discard any leftover pre-roll. */
  endUtterance(): void {
    this.streaming = false;
    this.preroll = [];
  }

  reset(): void {
    this.streaming = false;
    this.preroll = [];
  }
}

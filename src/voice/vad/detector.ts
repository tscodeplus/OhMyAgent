import type { ServerVadOptions, VadTransition } from './types.js';

/**
 * Frame-level speech detector state machine. Kept pure so the exact onset /
 * hangover / barge-in policy is unit-testable without ONNX Runtime.
 */
export class VadStateMachine {
  private readonly options: ServerVadOptions;
  private mode: 'normal' | 'bargeIn' = 'normal';
  private inSpeech = false;
  private elapsedMs = 0;
  private speechMs = 0;
  private trailingSilenceMs = 0;
  private speechRunMs = 0;
  private frames = 0;

  constructor(options: ServerVadOptions) {
    this.options = { ...options };
  }

  get currentMode(): 'normal' | 'bargeIn' {
    return this.mode;
  }

  get isSpeaking(): boolean {
    return this.inSpeech;
  }

  setMode(mode: 'normal' | 'bargeIn'): void {
    this.mode = mode;
  }

  reset(): void {
    this.inSpeech = false;
    this.elapsedMs = 0;
    this.speechMs = 0;
    this.trailingSilenceMs = 0;
    this.speechRunMs = 0;
    this.frames = 0;
  }

  /**
   * Feed one Silero probability (32 ms frame). Returns transitions triggered by
   * this frame (normally zero or one; onset and max-duration cannot coincide).
   */
  process(probability: number, frameMs = 32): VadTransition[] {
    const p = Number.isFinite(probability) ? Math.max(0, Math.min(1, probability)) : 0;
    this.frames++;
    this.elapsedMs += frameMs;
    const transitions: VadTransition[] = [];

    if (!this.inSpeech) {
      const threshold =
        this.mode === 'bargeIn' ? this.options.bargeInThreshold : this.options.threshold;
      const minSpeech =
        this.mode === 'bargeIn' ? this.options.bargeInMinSpeechMs : this.options.minSpeechMs;
      if (p >= threshold) {
        this.speechRunMs += frameMs;
      } else {
        this.speechRunMs = 0;
      }
      if (this.speechRunMs >= Math.max(0, minSpeech)) {
        this.inSpeech = true;
        this.speechMs = this.speechRunMs;
        this.trailingSilenceMs = 0;
        transitions.push({
          type: 'speech.start',
          timeMs: Math.round(this.elapsedMs),
          probability: p,
          mode: this.mode,
          reason: this.mode === 'bargeIn' ? 'barge_in_confirmed' : 'min_speech',
        });
      }
      return transitions;
    }

    this.speechMs += frameMs;
    if (p >= this.options.exitThreshold) {
      this.trailingSilenceMs = 0;
    } else {
      this.trailingSilenceMs += frameMs;
    }
    if (this.options.maxSpeechMs > 0 && this.speechMs >= this.options.maxSpeechMs) {
      transitions.push({
        type: 'speech.end',
        timeMs: Math.round(this.elapsedMs),
        probability: p,
        mode: this.mode,
        reason: 'max_speech',
      });
      this.endSpeech();
      return transitions;
    }
    if (this.trailingSilenceMs >= this.options.endpointSilenceMs) {
      transitions.push({
        type: 'speech.end',
        timeMs: Math.round(this.elapsedMs),
        probability: p,
        mode: this.mode,
        reason: 'endpoint_silence',
      });
      this.endSpeech();
    }
    return transitions;
  }

  private endSpeech(): void {
    this.inSpeech = false;
    this.speechMs = 0;
    this.trailingSilenceMs = 0;
    this.speechRunMs = 0;
  }
}

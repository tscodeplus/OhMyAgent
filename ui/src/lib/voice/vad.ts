/**
 * Client-side RMS voice activity detection.
 *
 * Runs on the resampled 16k capture stream: an adaptive noise floor tracks
 * ambient room noise, a ~120 ms onset confirmation rejects short clicks before
 * reporting speech, and ~500 ms of trailing silence ends the utterance. The
 * detector only reports transitions; callers decide whether an onset means
 * `speech.start` (listening) or a barge-in (speaking). `reset()` clears the
 * speech state but preserves the learned noise floor.
 *
 * Note: `VadOptions.initialNoiseFloor` is only the constructor seed; it is not
 * restored by `reset()`.
 */

export interface VadOptions {
  /** Continuous speech needed before reporting speech.start. */
  onsetMs?: number;
  /** Trailing silence needed before reporting speech.end. */
  silenceMs?: number;
  /** Absolute RMS floor so a silent room does not trigger on noise floor drift. */
  minRms?: number;
  /** Speech threshold relative to the adaptive noise floor. */
  noiseMultiplier?: number;
  /** How quickly the noise floor follows quiet input (0..1). */
  noiseAdaptRate?: number;
  /** Initial noise floor before enough quiet frames arrive. */
  initialNoiseFloor?: number;
}

export interface VadEvent {
  type: 'speech.start' | 'speech.end';
  /** Stream time at which the transition was reported. */
  timeMs: number;
}

export function computeRms(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) {
    const sample = samples[i] ?? 0;
    sum += sample * sample;
  }
  return Math.sqrt(sum / samples.length);
}

const DEFAULTS = {
  onsetMs: 120,
  silenceMs: 500,
  minRms: 0.012,
  noiseMultiplier: 2.8,
  noiseAdaptRate: 0.05,
  initialNoiseFloor: 0.004,
};

export class VoiceActivityDetector {
  private readonly onsetMs: number;
  private readonly silenceMs: number;
  private readonly minRms: number;
  private readonly noiseMultiplier: number;
  private readonly noiseAdaptRate: number;
  private noiseFloor: number;
  private speaking = false;
  private speechMs = 0;
  private trailingSilenceMs = 0;
  private elapsedMs = 0;

  constructor(options: VadOptions = {}) {
    this.onsetMs = options.onsetMs ?? DEFAULTS.onsetMs;
    this.silenceMs = options.silenceMs ?? DEFAULTS.silenceMs;
    this.minRms = options.minRms ?? DEFAULTS.minRms;
    this.noiseMultiplier = options.noiseMultiplier ?? DEFAULTS.noiseMultiplier;
    this.noiseAdaptRate = options.noiseAdaptRate ?? DEFAULTS.noiseAdaptRate;
    this.noiseFloor = options.initialNoiseFloor ?? DEFAULTS.initialNoiseFloor;
  }

  get isSpeaking(): boolean {
    return this.speaking;
  }

  get currentNoiseFloor(): number {
    return this.noiseFloor;
  }

  get threshold(): number {
    return Math.max(this.minRms, this.noiseFloor * this.noiseMultiplier);
  }

  /**
   * Clear speech/timing state (mute, unmute, server mute) while keeping the
   * learned noise floor: wiping it forced the detector to relearn the room
   * after every mute/unmute and could false-trigger on ambient noise.
   */
  reset(): void {
    this.speaking = false;
    this.speechMs = 0;
    this.trailingSilenceMs = 0;
    this.elapsedMs = 0;
  }

  process(samples: Float32Array, sampleRate: number): VadEvent[] {
    if (samples.length === 0 || sampleRate <= 0) return [];
    const durationMs = (samples.length / sampleRate) * 1000;
    this.elapsedMs += durationMs;
    const level = computeRms(samples);
    const loud = level >= this.threshold;
    const events: VadEvent[] = [];

    if (loud) {
      this.speechMs += durationMs;
      this.trailingSilenceMs = 0;
      if (!this.speaking && this.speechMs >= this.onsetMs) {
        this.speaking = true;
        events.push({ type: 'speech.start', timeMs: this.elapsedMs });
      }
      return events;
    }

    // Quiet frame: any partial onset resets.
    this.speechMs = 0;
    if (this.speaking) {
      this.trailingSilenceMs += durationMs;
      if (this.trailingSilenceMs >= this.silenceMs) {
        this.speaking = false;
        this.trailingSilenceMs = 0;
        events.push({ type: 'speech.end', timeMs: this.elapsedMs });
      }
      return events;
    }

    // Track the room and follow it gradually; clamp so a near-silent input
    // cannot drive the floor to zero and make every noise frame "loud".
    const adapted = this.noiseFloor + (level - this.noiseFloor) * this.noiseAdaptRate;
    this.noiseFloor = Math.max(0.0005, Math.min(0.5, adapted));
    return events;
  }
}

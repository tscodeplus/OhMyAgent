import { describe, expect, it } from 'vitest';
import { VoiceActivityDetector, computeRms } from './vad';

const RATE = 16000;

function block(ms: number, amplitude: number): Float32Array {
  const length = Math.round((RATE * ms) / 1000);
  return new Float32Array(length).fill(amplitude);
}

describe('computeRms', () => {
  it('measures the root mean square of the block', () => {
    expect(computeRms(new Float32Array(0))).toBe(0);
    expect(computeRms(Float32Array.from([0, 0, 0]))).toBe(0);
    expect(computeRms(Float32Array.from([0.5, -0.5, 0.5, -0.5]))).toBeCloseTo(0.5, 6);
  });
});

describe('VoiceActivityDetector', () => {
  it('needs ~120 ms of speech before reporting speech.start', () => {
    const vad = new VoiceActivityDetector();
    const events = [];
    for (let i = 0; i < 5; i++) events.push(...vad.process(block(20, 0.2), RATE));
    expect(events).toHaveLength(0);
    expect(vad.isSpeaking).toBe(false);

    // 6th 20 ms block completes 120 ms of continuous speech.
    events.push(...vad.process(block(20, 0.2), RATE));
    expect(events).toEqual([{ type: 'speech.start', timeMs: 120 }]);
    expect(vad.isSpeaking).toBe(true);
  });

  it('rejects short clicks and resets the onset timer', () => {
    const vad = new VoiceActivityDetector();
    for (let i = 0; i < 5; i++) expect(vad.process(block(20, 0.2), RATE)).toEqual([]);
    expect(vad.process(block(20, 0), RATE)).toEqual([]);
    for (let i = 0; i < 5; i++) expect(vad.process(block(20, 0.2), RATE)).toEqual([]);
    expect(vad.isSpeaking).toBe(false);
  });

  it('ends speech after ~500 ms of trailing silence', () => {
    const vad = new VoiceActivityDetector();
    for (let i = 0; i < 6; i++) vad.process(block(20, 0.2), RATE);
    expect(vad.isSpeaking).toBe(true);

    let endTime = 0;
    let ended = 0;
    for (let i = 0; i < 26; i++) {
      const events = vad.process(block(20, 0), RATE);
      for (const event of events) {
        if (event.type === 'speech.end') {
          ended += 1;
          endTime = event.timeMs;
        }
      }
      if (i < 24) expect(vad.isSpeaking).toBe(true);
    }
    expect(ended).toBe(1);
    // 6 loud blocks = 120 ms; speech.end lands on the 25th quiet block (500 ms).
    expect(endTime).toBe(120 + 500);
    expect(vad.isSpeaking).toBe(false);
  });

  it('does not end speech on a short pause shorter than silenceMs', () => {
    const vad = new VoiceActivityDetector();
    for (let i = 0; i < 6; i++) vad.process(block(20, 0.2), RATE);
    for (let i = 0; i < 10; i++) expect(vad.process(block(20, 0), RATE)).toEqual([]);
    expect(vad.isSpeaking).toBe(true);
    expect(vad.process(block(20, 0.2), RATE)).toEqual([]);
    expect(vad.isSpeaking).toBe(true);
  });

  it('adapts the noise floor toward quiet room noise', () => {
    const vad = new VoiceActivityDetector();
    const initial = vad.currentNoiseFloor;
    for (let i = 0; i < 40; i++) vad.process(block(20, 0.006), RATE);
    expect(vad.currentNoiseFloor).toBeGreaterThan(initial);
    // Quiet 0.006-level noise stays below the raised threshold (no false onset).
    expect(vad.isSpeaking).toBe(false);
  });

  it('raises the threshold with the noise floor so louder speech is still detected', () => {
    const vad = new VoiceActivityDetector();
    for (let i = 0; i < 60; i++) vad.process(block(20, 0.008), RATE);
    expect(vad.isSpeaking).toBe(false);
    let started = false;
    for (let i = 0; i < 8; i++) {
      for (const event of vad.process(block(20, 0.25), RATE)) {
        if (event.type === 'speech.start') started = true;
      }
    }
    expect(started).toBe(true);
  });

  it('clears speech and timing on reset while preserving the learned noise floor', () => {
    const vad = new VoiceActivityDetector();
    const initialFloor = vad.currentNoiseFloor;
    for (let i = 0; i < 40; i++) vad.process(block(20, 0.006), RATE);
    const learnedFloor = vad.currentNoiseFloor;
    expect(learnedFloor).toBeGreaterThan(initialFloor);

    for (let i = 0; i < 6; i++) vad.process(block(20, 0.2), RATE);
    expect(vad.isSpeaking).toBe(true);

    vad.reset();
    expect(vad.isSpeaking).toBe(false);
    expect(vad.currentNoiseFloor).toBe(learnedFloor);

    // Onset timing restarts from zero after reset.
    const events: Array<{ type: string; timeMs: number }> = [];
    for (let i = 0; i < 5; i++) events.push(...vad.process(block(20, 0.2), RATE));
    expect(events).toEqual([]);
    expect(vad.process(block(20, 0.2), RATE)).toEqual([{ type: 'speech.start', timeMs: 120 }]);
  });
});

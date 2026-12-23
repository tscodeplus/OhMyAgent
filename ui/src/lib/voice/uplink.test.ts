import { describe, expect, it } from 'vitest';
import { DEFAULT_UPLINK_PREROLL_MS, VoiceUplinkGate, prerollFrameCount } from './uplink';

function frame(tag: number): ArrayBuffer {
  return new Uint8Array([tag, tag, tag, tag]).buffer;
}

describe('prerollFrameCount', () => {
  it('converts milliseconds to whole 40 ms frames and defaults to 320 ms', () => {
    expect(prerollFrameCount(undefined)).toBe(Math.ceil(DEFAULT_UPLINK_PREROLL_MS / 40));
    expect(prerollFrameCount(320)).toBe(8);
    expect(prerollFrameCount(321)).toBe(9);
    expect(prerollFrameCount(0)).toBe(0);
    expect(prerollFrameCount(-50)).toBe(0);
  });
});

describe('VoiceUplinkGate', () => {
  it('buffers recent silence frames in a bounded ring and never sends them while idle', () => {
    const gate = new VoiceUplinkGate(3);
    for (let i = 1; i <= 5; i++) {
      expect(gate.acceptFrame(frame(i), true)).toBe(false);
    }
    expect(gate.isStreaming).toBe(false);
    expect(gate.bufferedFrameCount).toBe(3);

    expect(gate.beginUtterance()).toEqual([frame(3), frame(4), frame(5)]);
    expect(gate.isStreaming).toBe(true);
    expect(gate.bufferedFrameCount).toBe(0);
    // A second onset (duplicate VAD transition) must not flush stale frames.
    expect(gate.beginUtterance()).toEqual([]);
  });

  it('sends live frames immediately while streaming and drops them when not sendable', () => {
    const gate = new VoiceUplinkGate(2);
    gate.acceptFrame(frame(1), false);
    gate.beginUtterance();

    expect(gate.acceptFrame(frame(2), true)).toBe(true);
    expect(gate.acceptFrame(frame(3), false)).toBe(false);
    expect(gate.bufferedFrameCount).toBe(0);
    expect(gate.isStreaming).toBe(true);
  });

  it('ends the utterance, discards preroll and resets for a new call', () => {
    const gate = new VoiceUplinkGate(2);
    gate.acceptFrame(frame(1), false);
    gate.beginUtterance();
    gate.endUtterance();
    expect(gate.isStreaming).toBe(false);

    gate.acceptFrame(frame(2), false);
    gate.reset();
    expect(gate.bufferedFrameCount).toBe(0);
    expect(gate.beginUtterance()).toEqual([]);
  });

  it('supports disabling the pre-roll (0 ms)', () => {
    const gate = new VoiceUplinkGate(prerollFrameCount(0));
    gate.acceptFrame(frame(1), true);
    expect(gate.bufferedFrameCount).toBe(0);
    expect(gate.beginUtterance()).toEqual([]);
  });
});

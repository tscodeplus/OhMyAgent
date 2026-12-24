import { describe, expect, it } from 'vitest';
import type {
  VoiceClientMessage,
  VoiceErrorMessage,
  VoicePlaybackStateMessage,
  VoiceServerCallEndMessage,
} from '../../src/voice/types.js';

describe('voice protocol types', () => {
  it('includes client playback backpressure in the client message union', () => {
    const message: VoicePlaybackStateMessage = { type: 'playback.state', paused: true };
    const clientMessage: VoiceClientMessage = message;
    expect(clientMessage).toEqual({ type: 'playback.state', paused: true });
  });

  it('aligns optional server error/call.end fields with the shared UI protocol', () => {
    const minimalError: VoiceErrorMessage = { type: 'error', code: 'asr_error' };
    const fullError: VoiceErrorMessage = {
      type: 'error',
      code: 'asr_error',
      message: 'failed',
      recoverable: true,
    };
    const ended: VoiceServerCallEndMessage = { type: 'call.end' };
    const withReason: VoiceServerCallEndMessage = { type: 'call.end', reason: 'idle_timeout' };

    expect(minimalError.code).toBe('asr_error');
    expect(fullError).toMatchObject({ message: 'failed', recoverable: true });
    expect(ended.type).toBe('call.end');
    expect(withReason.reason).toBe('idle_timeout');
  });
});

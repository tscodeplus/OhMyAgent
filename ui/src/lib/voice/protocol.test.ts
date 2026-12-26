import { describe, expect, it } from 'vitest';
import {
  VOICE_INPUT_FORMAT,
  VOICE_INPUT_SAMPLE_RATE,
  VOICE_OUTPUT_FORMAT,
  VOICE_OUTPUT_SAMPLE_RATE,
  VOICE_PROTOCOL_VERSION,
  binaryPcmBytes,
  buildCallStartMessage,
  buildVoiceWsUrl,
  parseServerVoiceMessage,
  voiceErrorForCloseCode,
} from './protocol';

describe('buildCallStartMessage', () => {
  it('builds the v1 cascade handshake with 16k in / 24k out PCM', () => {
    expect(buildCallStartMessage()).toEqual({
      type: 'call.start',
      protocol: VOICE_PROTOCOL_VERSION,
      mode: 'cascade',
      inputFormat: { encoding: 'pcm_s16le', sampleRate: 16000, channels: 1 },
      outputFormat: { encoding: 'pcm_s16le', sampleRate: 24000, channels: 1 },
      playbackAck: true,
    });
    expect(VOICE_INPUT_FORMAT.sampleRate).toBe(VOICE_INPUT_SAMPLE_RATE);
    expect(VOICE_OUTPUT_FORMAT.sampleRate).toBe(VOICE_OUTPUT_SAMPLE_RATE);
  });

  it('echoes an optional reconnect callId on call.start', () => {
    expect(buildCallStartMessage('call-1')).toMatchObject({ callId: 'call-1' });
    expect(buildCallStartMessage()).not.toHaveProperty('callId');
  });
});

describe('buildVoiceWsUrl', () => {
  it('uses wss on https and URL-encodes token and ids', () => {
    const url = buildVoiceWsUrl({
      token: 'a+b/c=',
      projectId: 'proj 1',
      sessionId: 'sess&2',
      protocol: 'https:',
      host: 'example.test:9191',
    });
    expect(url).toBe(
      'wss://example.test:9191/ws/voice?token=a%2Bb%2Fc%3D&projectId=proj%201&sessionId=sess%262',
    );
  });

  it('uses ws on plain http', () => {
    const url = buildVoiceWsUrl({
      token: 't',
      projectId: 'p',
      sessionId: 's',
      protocol: 'http:',
      host: 'localhost:9191',
    });
    expect(url).toBe('ws://localhost:9191/ws/voice?token=t&projectId=p&sessionId=s');
  });

  it('adds an encoded callId query param when reconnecting', () => {
    const url = buildVoiceWsUrl({
      token: 't',
      projectId: 'p',
      sessionId: 's',
      callId: 'call/1 x',
      protocol: 'http:',
      host: 'localhost:9191',
    });
    expect(url).toBe(
      'ws://localhost:9191/ws/voice?token=t&projectId=p&sessionId=s&callId=call%2F1%20x',
    );
  });
});

describe('parseServerVoiceMessage', () => {
  it('round-trips each documented JSON event', () => {
    const samples: Array<[string, string]> = [
      [
        JSON.stringify({
          type: 'ready',
          callId: 'c1',
          state: 'listening',
          inputFormat: { encoding: 'pcm_s16le', sampleRate: 16000, channels: 1 },
          outputFormat: { encoding: 'pcm_s16le', sampleRate: 24000, channels: 1 },
        }),
        'ready',
      ],
      [JSON.stringify({ type: 'state', state: 'speaking' }), 'state'],
      [JSON.stringify({ type: 'mute', muted: true }), 'mute'],
      [JSON.stringify({ type: 'asr.partial', text: 'hel' }), 'asr.partial'],
      [JSON.stringify({ type: 'asr.final', text: 'hello', utteranceId: 'u1' }), 'asr.final'],
      [JSON.stringify({ type: 'turn.start', turnId: 't1' }), 'turn.start'],
      [
        JSON.stringify({
          type: 'audio.start',
          segmentId: 'seg1',
          kind: 'answer',
          format: { encoding: 'pcm_s16le', sampleRate: 24000, channels: 1 },
        }),
        'audio.start',
      ],
      [JSON.stringify({ type: 'audio.end', segmentId: 'seg1' }), 'audio.end'],
      [JSON.stringify({ type: 'audio.flush' }), 'audio.flush'],
      [JSON.stringify({ type: 'barge_in.hold' }), 'barge_in.hold'],
      [JSON.stringify({ type: 'barge_in.cancel' }), 'barge_in.cancel'],
      [JSON.stringify({ type: 'caption', text: 'hello', final: true }), 'caption'],
      [
        JSON.stringify({ type: 'error', code: 'asr_error', message: 'bad', recoverable: true }),
        'error',
      ],
      [JSON.stringify({ type: 'call.end', reason: 'hangup' }), 'call.end'],
    ];
    for (const [raw, expectedType] of samples) {
      expect(parseServerVoiceMessage(raw)?.type).toBe(expectedType);
    }
  });

  it('parses the resumed flag on reconnect ready frames', () => {
    expect(
      parseServerVoiceMessage(
        JSON.stringify({ type: 'ready', callId: 'call-1', state: 'thinking', resumed: true }),
      ),
    ).toMatchObject({ type: 'ready', callId: 'call-1', state: 'thinking', resumed: true });
    expect(parseServerVoiceMessage(JSON.stringify({ type: 'ready', resumed: 'yes' }))).toEqual({
      type: 'ready',
    });
  });

  it('keeps audio.start fields and defaults an unknown kind to answer', () => {
    const start = parseServerVoiceMessage(
      JSON.stringify({
        type: 'audio.start',
        segmentId: 's',
        kind: 'unexpected',
        format: { encoding: 'pcm_s16le', sampleRate: 24000, channels: 1 },
      }),
    );
    expect(start).toMatchObject({
      type: 'audio.start',
      segmentId: 's',
      kind: 'answer',
      format: { encoding: 'pcm_s16le', sampleRate: 24000, channels: 1 },
    });
  });

  it('returns null for malformed JSON, missing types, invalid state and unknown events', () => {
    expect(parseServerVoiceMessage('not json')).toBeNull();
    expect(parseServerVoiceMessage('{}')).toBeNull();
    expect(parseServerVoiceMessage('[]')).toBeNull();
    expect(parseServerVoiceMessage(JSON.stringify({ type: 'state', state: 'dancing' }))).toBeNull();
    expect(parseServerVoiceMessage(JSON.stringify({ type: 'future.event' }))).toBeNull();
    expect(parseServerVoiceMessage(JSON.stringify({ type: 'asr.partial' }))).toBeNull();
    expect(parseServerVoiceMessage(JSON.stringify({ type: 'audio.start' }))).toBeNull();
    expect(parseServerVoiceMessage(JSON.stringify({ type: 'mute' }))).toBeNull();
    expect(parseServerVoiceMessage(JSON.stringify({ type: 'mute', muted: 'yes' }))).toBeNull();
  });

  it('normalizes missing optional fields', () => {
    expect(parseServerVoiceMessage(JSON.stringify({ type: 'audio.flush' }))).toEqual({
      type: 'audio.flush',
    });
    expect(
      parseServerVoiceMessage(JSON.stringify({ type: 'audio.flush', segmentId: 's1' })),
    ).toEqual({
      type: 'audio.flush',
      segmentId: 's1',
    });
    expect(parseServerVoiceMessage(JSON.stringify({ type: 'barge_in.hold' }))).toEqual({
      type: 'barge_in.hold',
    });
    expect(parseServerVoiceMessage(JSON.stringify({ type: 'barge_in.cancel' }))).toEqual({
      type: 'barge_in.cancel',
    });
    expect(parseServerVoiceMessage(JSON.stringify({ type: 'error', code: 'busy' }))).toEqual({
      type: 'error',
      code: 'busy',
    });
    expect(parseServerVoiceMessage(JSON.stringify({ type: 'ready' }))).toEqual({ type: 'ready' });
    expect(parseServerVoiceMessage(JSON.stringify({ type: 'call.end' }))).toEqual({
      type: 'call.end',
    });
  });

  it('parses server-VAD ready capabilities and authoritative speech events', () => {
    expect(
      parseServerVoiceMessage(
        JSON.stringify({
          type: 'ready',
          vadLocation: 'server',
          uplinkMode: 'continuous',
          ptt: true,
          isolation: 'server',
        }),
      ),
    ).toEqual({
      type: 'ready',
      vadLocation: 'server',
      uplinkMode: 'continuous',
      ptt: true,
      isolation: 'server',
    });
    expect(
      parseServerVoiceMessage(
        JSON.stringify({
          type: 'speech.start',
          source: 'server-vad',
          timeMs: 128,
          probability: 0.9,
        }),
      ),
    ).toEqual({ type: 'speech.start', source: 'server-vad', timeMs: 128, probability: 0.9 });
    expect(
      parseServerVoiceMessage(
        JSON.stringify({ type: 'speech.end', source: 'ptt', reason: 'muted' }),
      ),
    ).toEqual({ type: 'speech.end', source: 'ptt', reason: 'muted' });
    // Invalid capability values are dropped rather than breaking forward compatibility.
    expect(
      parseServerVoiceMessage(
        JSON.stringify({
          type: 'ready',
          vadLocation: 'cloud',
          uplinkMode: 'magic',
          isolation: 'x',
        }),
      ),
    ).toEqual({ type: 'ready' });
  });
});

describe('binaryPcmBytes', () => {
  it('accepts ArrayBuffer and typed-array views and rejects text', () => {
    const buffer = new Uint8Array([1, 2, 3, 4]).buffer;
    expect(Array.from(binaryPcmBytes(buffer) ?? [])).toEqual([1, 2, 3, 4]);

    const view = new Uint8Array(new Uint8Array([9, 1, 2, 3]).buffer, 1, 3);
    expect(Array.from(binaryPcmBytes(view) ?? [])).toEqual([1, 2, 3]);

    expect(binaryPcmBytes('{"type":"state"}')).toBeNull();
    expect(binaryPcmBytes(null)).toBeNull();
  });
});

describe('voiceErrorForCloseCode', () => {
  it('maps documented voice close codes to meaningful errors and ignores ordinary closes', () => {
    expect(voiceErrorForCloseCode(4401)).toEqual({ code: 'unauthorized', recoverable: false });
    expect(voiceErrorForCloseCode(4404)).toEqual({ code: 'call_not_found', recoverable: false });
    expect(voiceErrorForCloseCode(4409)).toEqual({ code: 'busy', recoverable: true });
    expect(voiceErrorForCloseCode(4429)).toEqual({ code: 'rate_limited', recoverable: true });
    expect(voiceErrorForCloseCode(4503)).toEqual({ code: 'voice_disabled', recoverable: false });
    expect(voiceErrorForCloseCode(1006)).toBeNull();
    expect(voiceErrorForCloseCode(undefined)).toBeNull();
    expect(voiceErrorForCloseCode(Number.NaN)).toBeNull();
  });
});

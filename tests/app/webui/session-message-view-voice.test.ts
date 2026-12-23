import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/voice/audio-history.js', () => ({
  voiceAudioHistory: {
    readInfo: (sessionId: string, turnId: string, role: string) => {
      if (sessionId !== 's1' || turnId !== 'voice-call-1-utt-1') return undefined;
      if (role !== 'user' && role !== 'assistant') return undefined;
      return {
        url: `/api/voice/audio?sessionId=${sessionId}&turnId=${turnId}&role=${role}`,
        role,
        durationMs: 1200,
        sampleRate: role === 'user' ? 16000 : 24000,
      };
    },
  },
}));

import { formatMessageRows } from '../../../src/app/webui/session-message-view.js';

describe('session message voiceAudio projection', () => {
  it('attaches voiceAudio only when the clip exists and the row carries voiceTurnId', () => {
    const rows = formatMessageRows([
      {
        id: 'u1',
        session_id: 's1',
        role: 'user',
        content: '你好',
        created_at: 1,
        metadata: JSON.stringify({
          modality: 'voice',
          voiceTurnId: 'voice-call-1-utt-1',
        }),
      },
      {
        id: 'a1',
        session_id: 's1',
        role: 'assistant',
        content: '好的。',
        created_at: 2,
        metadata: JSON.stringify({ voiceTurnId: 'voice-call-1-utt-1' }),
      },
      {
        id: 'u2',
        session_id: 's1',
        role: 'user',
        content: '普通打字',
        created_at: 3,
        metadata: null,
      },
      {
        id: 'a2',
        session_id: 's1',
        role: 'assistant',
        content: '普通回复',
        created_at: 4,
        metadata: JSON.stringify({ voiceTurnId: 'voice-missing' }),
      },
    ]);

    expect(rows[0].voiceAudio).toMatchObject({ role: 'user', durationMs: 1200 });
    expect(rows[1].voiceAudio).toMatchObject({ role: 'assistant', durationMs: 1200 });
    expect(rows[2].voiceAudio).toBeUndefined();
    expect(rows[3].voiceAudio).toBeUndefined();
  });
});

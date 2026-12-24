import { describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import {
  formatMessageRows,
  loadSessionMessages,
  type VoiceAudioLookup,
} from '../../../src/app/webui/session-message-view.js';
import type { VoiceAudioInfoReader } from '../../../src/voice/audio-history.js';

function voiceRow(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    id: 'r1',
    session_id: 's1',
    role: 'user',
    content: '你好',
    created_at: 1,
    metadata: JSON.stringify({ modality: 'voice', voiceTurnId: 'voice-call-1-utt-1' }),
    ...overrides,
  };
}

describe('session message voiceAudio projection', () => {
  it('attaches voiceAudio only when the clip exists and the row carries voiceTurnId', () => {
    const lookup: VoiceAudioLookup = (sessionId, turnId, role) => {
      if (sessionId !== 's1' || turnId !== 'voice-call-1-utt-1') return undefined;
      if (role !== 'user' && role !== 'assistant') return undefined;
      return {
        url: `/api/voice/audio?sessionId=${sessionId}&turnId=${turnId}&role=${role}`,
        role,
        durationMs: 1200,
        sampleRate: role === 'user' ? 16000 : 24000,
      };
    };
    const spy = vi.fn(lookup);

    const rows = formatMessageRows(
      [
        voiceRow({ id: 'u1', role: 'user', created_at: 1 }),
        voiceRow({
          id: 'a1',
          role: 'assistant',
          content: '好的。',
          created_at: 2,
          metadata: JSON.stringify({ voiceTurnId: 'voice-call-1-utt-1' }),
        }),
        {
          id: 'u2',
          session_id: 's1',
          role: 'user',
          content: '普通打字',
          created_at: 3,
          metadata: null,
        },
        voiceRow({
          id: 'a2',
          role: 'assistant',
          content: '普通回复',
          created_at: 4,
          metadata: JSON.stringify({ voiceTurnId: 'voice-missing' }),
        }),
        voiceRow({
          id: 'tool1',
          role: 'tool',
          created_at: 5,
          metadata: JSON.stringify({ voiceTurnId: 'voice-call-1-utt-1' }),
        }),
      ],
      undefined,
      spy,
    );

    expect(rows[0].voiceAudio).toMatchObject({ role: 'user', durationMs: 1200 });
    expect(rows[1].voiceAudio).toMatchObject({ role: 'assistant', durationMs: 1200 });
    expect(rows[2].voiceAudio).toBeUndefined();
    expect(rows[3].voiceAudio).toBeUndefined();
    // Tool rows are never offered a voice bar even if metadata has a turn id.
    expect(rows[4].voiceAudio).toBeUndefined();
    expect(spy).toHaveBeenCalledTimes(3);
  });

  it('loadSessionMessages resolves clip metadata asynchronously through the reader', async () => {
    const db = new Database(':memory:');
    db.exec(
      'CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, created_at TEXT, metadata TEXT)',
    );
    const insert = db.prepare(
      'INSERT INTO messages (id, session_id, role, content, created_at, metadata) VALUES (?, ?, ?, ?, ?, ?)',
    );
    insert.run(
      'u1',
      's1',
      'user',
      '你好',
      '1',
      JSON.stringify({ modality: 'voice', voiceTurnId: 'vt-1' }),
    );
    insert.run('a1', 's1', 'assistant', '好的。', '2', JSON.stringify({ voiceTurnId: 'vt-1' }));
    insert.run('u2', 's1', 'user', '打字', '3', null);

    const readInfoAsync = vi.fn(async (sessionId: string, turnId: string, role: string) => {
      if (sessionId !== 's1' || turnId !== 'vt-1') return undefined;
      return {
        url: `/api/voice/audio?sessionId=${sessionId}&turnId=${turnId}&role=${role}`,
        role: role as 'user' | 'assistant',
        durationMs: 900,
        sampleRate: role === 'user' ? 16000 : 24000,
      };
    });
    const reader: VoiceAudioInfoReader = { readInfoAsync };

    const { messages, hasMore } = await loadSessionMessages(db, 's1', {
      limit: 10,
      audioHistory: reader,
    });

    expect(hasMore).toBe(false);
    expect(readInfoAsync).toHaveBeenCalledTimes(2);
    expect(readInfoAsync).toHaveBeenCalledWith('s1', 'vt-1', 'user');
    expect(readInfoAsync).toHaveBeenCalledWith('s1', 'vt-1', 'assistant');
    expect(messages[0].voiceAudio).toMatchObject({ role: 'user', durationMs: 900 });
    expect(messages[1].voiceAudio).toMatchObject({ role: 'assistant', durationMs: 900 });
    expect(messages[2].voiceAudio).toBeUndefined();
    db.close();
  });
});

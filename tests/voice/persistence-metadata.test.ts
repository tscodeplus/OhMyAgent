import { describe, it, expect } from 'vitest';
import { persistMessages } from '../../src/agent/message-persister.js';

function makeRepo() {
  const rows: Array<{ id: string; role: string; content: string; metadata: unknown }> = [];
  return {
    rows,
    repo: {
      create: (input: { id: string; role: string; content: string; metadata?: unknown }) => {
        rows.push({
          id: input.id,
          role: input.role,
          content: input.content,
          metadata: input.metadata,
        });
      },
      findCardCreatedAts: () => [],
    } as never,
  };
}

function makeAgent(messages: unknown[]) {
  return { state: { messages } } as never;
}

const logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

describe('voice user message metadata persistence', () => {
  it('writes runtime userMessageMetadata when the opening user row reaches the persister (replay path)', async () => {
    const { rows, repo } = makeRepo();
    await persistMessages({
      agent: makeAgent([
        {
          role: 'user',
          content: [{ type: 'text', text: '你好' }],
          timestamp: 1000,
        },
        { role: 'assistant', content: [{ type: 'text', text: '你好！' }], timestamp: 2000 },
      ]),
      sessionKey: 's-voice',
      runtime: {
        persistedMessageCount: 0,
        userMessageMetadata: {
          modality: 'voice',
          voiceTurnId: 'voice-call-1-u1',
          voiceCallId: 'call-1',
          utteranceId: 'u1',
        },
      } as never,
      messageRepository: repo,
      logger: logger as never,
      ensureSession: () => {},
    });
    const user = rows.find((r) => r.role === 'user');
    expect(JSON.parse(String(user?.metadata))).toMatchObject({
      modality: 'voice',
      voiceTurnId: 'voice-call-1-u1',
      voiceCallId: 'call-1',
      utteranceId: 'u1',
    });
    const assistant = rows.find((r) => r.role === 'assistant');
    expect(JSON.parse(String(assistant?.metadata))).toMatchObject({
      voiceTurnId: 'voice-call-1-u1',
    });
  });

  it('does not tag assistant rows with a voiceTurnId for typed turns', async () => {
    const { rows, repo } = makeRepo();
    await persistMessages({
      agent: makeAgent([
        { role: 'user', content: [{ type: 'text', text: '打字' }], timestamp: 1000 },
        { role: 'assistant', content: [{ type: 'text', text: '好的' }], timestamp: 2000 },
      ]),
      sessionKey: 's-typed',
      runtime: { persistedMessageCount: 0 } as never,
      messageRepository: repo,
      logger: logger as never,
      ensureSession: () => {},
    });
    const assistant = rows.find((r) => r.role === 'assistant');
    const meta = assistant?.metadata ? JSON.parse(String(assistant.metadata)) : {};
    expect(meta).not.toHaveProperty('voiceTurnId');
    expect(meta).not.toHaveProperty('speculativeTurnId');
  });

  it('tags assistant rows of a speculative voice turn with an internal speculative marker', async () => {
    const { rows, repo } = makeRepo();
    await persistMessages({
      agent: makeAgent([
        { role: 'user', content: [{ type: 'text', text: '语音' }], timestamp: 1000 },
        { role: 'assistant', content: [{ type: 'text', text: '回答' }], timestamp: 2000 },
      ]),
      sessionKey: 's-spec',
      runtime: {
        persistedMessageCount: 0,
        userMessageMetadata: {
          modality: 'voice',
          voiceTurnId: 'voice-call-spec-u1',
          speculative: true,
        },
      } as never,
      messageRepository: repo,
      logger: logger as never,
      ensureSession: () => {},
    });
    const assistant = rows.find((r) => r.role === 'assistant');
    expect(JSON.parse(String(assistant?.metadata))).toMatchObject({
      voiceTurnId: 'voice-call-spec-u1',
      speculativeTurnId: 'voice-call-spec-u1',
    });
  });

  it('keeps per-part metadata on steered voice messages', async () => {
    const { rows, repo } = makeRepo();
    await persistMessages({
      agent: makeAgent([
        {
          role: 'user',
          content: [{ type: 'text', text: '补充一句' }],
          timestamp: 1000,
          ohmyagentSteer: true,
          ohmyagentSteerParts: [
            {
              text: '补充一句',
              id: 'voice-u2',
              at: 1000,
              metadata: { modality: 'voice', voiceCallId: 'call-1', utteranceId: 'u2' },
            },
          ],
        },
        { role: 'assistant', content: [{ type: 'text', text: '好的' }], timestamp: 2000 },
      ]),
      sessionKey: 's-voice',
      runtime: { persistedMessageCount: 0 } as never,
      messageRepository: repo,
      logger: logger as never,
      ensureSession: () => {},
    });
    const user = rows.find((r) => r.role === 'user');
    expect(JSON.parse(String(user?.metadata))).toMatchObject({
      steer: true,
      modality: 'voice',
      voiceCallId: 'call-1',
      utteranceId: 'u2',
    });
  });
});

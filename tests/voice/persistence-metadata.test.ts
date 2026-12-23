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
        userMessageMetadata: { modality: 'voice', voiceCallId: 'call-1', utteranceId: 'u1' },
      } as never,
      messageRepository: repo,
      logger: logger as never,
      ensureSession: () => {},
    });
    const user = rows.find((r) => r.role === 'user');
    expect(JSON.parse(String(user?.metadata))).toMatchObject({
      modality: 'voice',
      voiceCallId: 'call-1',
      utteranceId: 'u1',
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

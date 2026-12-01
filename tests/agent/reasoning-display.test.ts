/**
 * Reasoning strength is two values, not one: the policy a turn asked for
 * (`auto` or a concrete level) and the level it actually runs at. The footer
 * needs both to render `自动→高`, and history needs them per message — hence the
 * per-agent record and the `reasoning` metadata field.
 */

import { describe, it, expect, vi } from 'vitest';
import { getTurnReasoning, rememberTurnReasoning } from '../../src/agent/reasoning-display';
import { persistMessages } from '../../src/agent/message-persister';
import type { Agent } from '../../src/pi-mono/agent/agent';

function makeAgent(messages: unknown[] = []) {
  return { state: { messages }, ohmyagent_agentName: undefined } as unknown as Agent;
}

function makeLogger() {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

describe('turn reasoning record', () => {
  it('round-trips policy and level for one agent', () => {
    const agent = makeAgent();
    rememberTurnReasoning(agent, 'auto', 'high');
    expect(getTurnReasoning(agent)).toEqual({ policy: 'auto', level: 'high' });
  });

  it('keeps agents apart', () => {
    const a = makeAgent();
    const b = makeAgent();
    rememberTurnReasoning(a, 'auto', 'low');
    rememberTurnReasoning(b, 'medium', 'medium');
    expect(getTurnReasoning(a)?.level).toBe('low');
    expect(getTurnReasoning(b)?.level).toBe('medium');
  });

  it('records nothing when the turn has no resolvable strength', () => {
    const agent = makeAgent();
    rememberTurnReasoning(agent, undefined, 'high');
    expect(getTurnReasoning(agent)).toBeUndefined();
    expect(getTurnReasoning(undefined)).toBeUndefined();
  });

  it('is persisted on the assistant row so history keeps the resolved level', async () => {
    const created: Array<{ role: string; metadata: string | null }> = [];
    const agent = makeAgent([
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'done' }],
        model: 'deepseek-chat',
        provider: 'deepseek',
        usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
        timestamp: Date.now(),
      },
    ]);
    rememberTurnReasoning(agent, 'auto', 'high');

    await persistMessages({
      agent,
      sessionKey: 's1',
      runtime: { persistedMessageCount: 0, footerConfig: { showReasoning: true } as never },
      messageRepository: {
        create: (row: unknown) => created.push(row as { role: string; metadata: string | null }),
      } as never,
      logger: makeLogger() as never,
      ensureSession: () => {},
    });

    const assistant = created.find((row) => row.role === 'assistant');
    expect(assistant).toBeDefined();
    expect(JSON.parse(assistant!.metadata ?? '{}').reasoning).toEqual({
      policy: 'auto',
      level: 'high',
    });
  });
});

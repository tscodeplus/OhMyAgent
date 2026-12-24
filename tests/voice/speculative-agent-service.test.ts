import { describe, expect, it, vi } from 'vitest';
import {
  AgentService,
  SpeculativeTurnCancelledError,
  type SpeculativeTurnControl,
} from '../../src/agent/agent-service.js';
import type { AgentFactory } from '../../src/agent/agent-factory.js';
import type { ReplyDispatcher } from '../../src/app/types.js';

function makeDispatcher(): ReplyDispatcher {
  return {
    onStart: vi.fn(),
    onTextDelta: vi.fn(),
    onReasoningDelta: vi.fn(),
    onToolStart: vi.fn(),
    onToolEnd: vi.fn(),
    setApprovalStatus: vi.fn(),
    setApprovalRecords: vi.fn(),
    getReplyMessageId: vi.fn(),
    setAgentName: vi.fn(),
    setModel: vi.fn(),
    onComplete: vi.fn(),
    onError: vi.fn(),
    onAborted: vi.fn(),
  };
}

function makeAgent() {
  const state: { messages: any[]; isStreaming: boolean; model: any } = {
    messages: [{ role: 'system', content: 'baseline' }],
    isStreaming: false,
    model: { id: 'mock', provider: 'mock', api: 'mock' },
  };
  const agent: any = {
    state,
    prompt: vi.fn(async (input: string) => {
      state.isStreaming = true;
      state.messages.push(
        { role: 'user', content: [{ type: 'text', text: input }], timestamp: Date.now() },
        { role: 'assistant', content: [{ type: 'text', text: 'ok' }], timestamp: Date.now() },
      );
      state.isStreaming = false;
    }),
    abort: vi.fn(),
    waitForIdle: vi.fn(async () => undefined),
    subscribe: vi.fn(() => () => {}),
    steer: vi.fn(),
    clearSteeringQueue: vi.fn(),
    hasQueuedMessages: vi.fn(() => false),
    clearAllQueues: vi.fn(),
  };
  return agent;
}

function makeFactory(agent = makeAgent()) {
  return {
    create: vi.fn(() => agent),
    rejectPendingApprovals: vi.fn(() => 0),
    rejectPendingQuestions: vi.fn(() => 0),
    resolveApproval: vi.fn(() => true),
    resolveUserQuestion: vi.fn(() => true),
    resolveFirstPendingQuestion: vi.fn(() => true),
    resolveFirstPendingApproval: vi.fn(() => true),
    resolveAllPendingApprovals: vi.fn(() => 0),
    getAutoCompressConfig: vi.fn(() => undefined),
    updateConfig: vi.fn(),
    agent,
  };
}

describe('AgentService speculative turn hooks', () => {
  it('exits before creating a runtime when the speculative control is already cancelled', async () => {
    const factory = makeFactory();
    const service = new AgentService(factory as unknown as AgentFactory, () => makeDispatcher());
    const control: SpeculativeTurnControl = { cancelled: true };
    await expect(
      service.execute('old partial', { sessionId: 'spec-cancel', speculativeControl: control }),
    ).rejects.toBeInstanceOf(SpeculativeTurnCancelledError);
    expect(factory.create).not.toHaveBeenCalled();
  });

  it('rolls back messages appended by a discarded speculative turn', async () => {
    const agent = makeAgent();
    const factory = makeFactory(agent);
    const service = new AgentService(factory as unknown as AgentFactory, () => makeDispatcher());
    const control: SpeculativeTurnControl = { cancelled: false };
    const baseline = [...agent.state.messages];

    await service.execute('speculative partial', {
      sessionId: 'spec-rollback',
      channel: 'webui',
      userMessageMetadata: { modality: 'voice', utteranceId: 'spec-1', speculative: true },
      speculativeControl: control,
    });
    expect(agent.state.messages.length).toBeGreaterThan(baseline.length);

    expect(service.discardSpeculativeTurn('spec-rollback')).toBe(true);
    expect(agent.state.messages).toEqual(baseline);
    expect(service.isTurnActive('spec-rollback')).toBe(false);
  });
});

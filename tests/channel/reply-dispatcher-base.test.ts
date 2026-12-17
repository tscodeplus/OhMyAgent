import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BaseReplyDispatcher } from '../../src/channel/reply-dispatcher-base.js';
import { harnessApprovalRegistry } from '../../src/harness/harness-approval-registry.js';
import type { Usage } from '../../src/app/types.js';
import type { HarnessImprovementPrompt } from '../../src/harness/types.js';
import { i18n } from '../../src/i18n/index.js';

/** The smallest real subclass: records what the base asked it to send. */
class FakeDispatcher extends BaseReplyDispatcher {
  prompts: string[] = [];
  deliveryFails = false;

  protected get harnessChannel() {
    return 'qq' as const;
  }
  protected get harnessChatId(): string | undefined {
    return 'chat-1';
  }
  protected presentHarnessPrompt(prompt: HarnessImprovementPrompt): void | Promise<void> {
    this.prompts.push(prompt.title);
    return this.deliveryFails ? Promise.reject(new Error('send failed')) : undefined;
  }
  setApprovalStatus(): void {}
  getReplyMessageId(): string | undefined {
    return undefined;
  }
  async onComplete(): Promise<void> {}
  async onError(): Promise<void> {}
  async onAborted(): Promise<void> {}

  // Expose protected state for assertions.
  get text(): string {
    return this.buffer;
  }
  footer(usage?: Usage): string {
    return this.footerText(usage);
  }
}

/** A channel that streams every append, like Telegram. */
class StreamingDispatcher extends FakeDispatcher {
  streamed: string[] = [];
  protected override deliver(text: string): void {
    super.deliver(text);
    this.streamed.push(text);
  }
}

const prompt = (id: string): HarnessImprovementPrompt =>
  ({
    id,
    title: `proposal ${id}`,
    failureSummary: 'summary',
    detail: 'detail',
    impact: { scope: 'global', riskLevel: 'low' },
  }) as HarnessImprovementPrompt;

describe('BaseReplyDispatcher', () => {
  let dispatcher: FakeDispatcher;

  beforeEach(() => {
    dispatcher = new FakeDispatcher();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('starts a new line after a completed tool annotation', () => {
    dispatcher.onToolStart('shell', { command: 'ls' });
    dispatcher.onToolEnd('shell', 'ok');
    dispatcher.onTextDelta('done');

    expect(dispatcher.text).toContain('✅ **shell**');
    expect(dispatcher.text.endsWith('\n\ndone')).toBe(true);
  });

  it('replaces only the line of the tool call that ended', () => {
    dispatcher.onToolStart('shell', { command: 'ls' }, 't1');
    dispatcher.onToolStart('shell', { command: 'pwd' }, 't2');
    dispatcher.onToolEnd('shell', 'ok', false, 't1');

    expect(dispatcher.text).toContain('✅ **shell**');
    expect(dispatcher.text).toContain('⏳ **shell**');
    expect((dispatcher.text.match(/✅/g) ?? []).length).toBe(1);
  });

  it('renders skill activation as a bold line followed by a blank line', () => {
    dispatcher.onSkillActivated('notes | capture');
    expect(dispatcher.text).toMatch(/^> ⚡️ .+ \u2014 \*\*notes \| capture\*\*\n\n$/);
  });

  it('routes every append through deliver so a streaming channel can forward it', () => {
    const streaming = new StreamingDispatcher();
    streaming.onTextDelta('hello');
    streaming.onSkillActivated('my-skill');

    expect(streaming.streamed[0]).toBe('hello');
    expect(streaming.streamed[1]?.startsWith('> ⚡️ ')).toBe(true);
    expect(streaming.streamed).toHaveLength(2);
    expect(streaming.text).toBe(streaming.streamed.join(''));
  });

  it('assembles the footer from the values the turn reported', () => {
    dispatcher.onStart();
    dispatcher.setAgentName('OhMy');
    dispatcher.setModel('test/model');
    dispatcher.setReasoningStrength({ policy: 'high', level: 'high' });

    const footer = dispatcher.footer({
      input: 100,
      output: 20,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 120,
      cost: 0,
    });

    expect(footer.startsWith('\n\n')).toBe(true);
    expect(footer).toContain('OhMy');
    expect(footer).toContain('test/model');
    expect(footer).toContain(i18n.t('messages:footer.elapsed', { duration: '0.0s' }));
    expect(footer).toContain(' · ');
  });

  it('resolves a harness approval through the process-wide registry', async () => {
    const pending = dispatcher.requestHarnessApproval(prompt('p1'), 5_000);
    expect(dispatcher.prompts).toEqual(['proposal p1']);

    expect(harnessApprovalRegistry.resolve('p1', 'approve')).toBe(true);
    await expect(pending).resolves.toEqual({ decision: 'approve' });
    expect(harnessApprovalRegistry.has('p1')).toBe(false);
  });

  it('resolves as timeout when nothing answers', async () => {
    vi.useFakeTimers();
    const pending = dispatcher.requestHarnessApproval(prompt('p2'), 1_000);
    await vi.advanceTimersByTimeAsync(1_000);

    await expect(pending).resolves.toEqual({ decision: 'timeout' });
    expect(harnessApprovalRegistry.has('p2')).toBe(false);
  });

  it('treats a failed prompt delivery as timeout instead of blocking the turn', async () => {
    dispatcher.deliveryFails = true;
    const pending = dispatcher.requestHarnessApproval(prompt('p3'), 5_000);

    await expect(pending).resolves.toEqual({ decision: 'timeout' });
    expect(harnessApprovalRegistry.has('p3')).toBe(false);
  });
});

/**
 * WechatReplyDispatcher — bridges AgentService events to text replies
 * for WeChat.
 *
 * WeChat (iLink) does not support editing messages or streaming
 * intermediate updates. All text deltas are buffered and the final
 * complete response is sent as a single (or chunked) message on
 * onComplete().
 *
 * Supports typing indicators and placeholder messages via optional
 * callbacks.
 *
 * Implements the ReplyDispatcher interface so it can be plugged into
 * AgentService.execute() as a replyDispatcherOverride.
 */

import type { Usage, FooterConfig } from '../../src/app/types.js';
import { StreamingMarkdownFilter } from './markdown-filter.js';
import { fixCjkEmphasis } from '../../src/shared/markdown-cjk.js';
import { i18n } from '../../src/i18n/index.js';
import type { HarnessImprovementPrompt, ApprovalDecision } from '../../src/harness/types.js';
import {
  BaseReplyDispatcher,
  type HarnessChannel,
} from '../../src/channel/reply-dispatcher-base.js';
/** Typing keepalive interval in milliseconds. */
const TYPING_KEEPALIVE_MS = 5000;

export interface WechatReplyDispatcherOptions {
  /** Async function that sends a text reply. Called on onComplete(). */
  sendText: (text: string) => Promise<void>;
  /** Optional: send typing indicator. */
  startTyping?: () => Promise<void>;
  /** Optional: cancel typing indicator. */
  stopTyping?: () => Promise<void>;
  /** Optional: send a placeholder message with GENERATING state. */
  sendPlaceholder?: () => Promise<void>;
  /** Show tool execution indicators. Default: true. */
  showToolCalls?: boolean;
  /** Show skill activation notifications. Default: true. */
  showSkillCalls?: boolean;
  /** Footer display configuration. */
  footerConfig?: FooterConfig;
  /** Chat/user identifier — used to register pending harness approvals for
   * numeric-reply interception in the inbound message handler. */
  chatId?: string;
}

export class WechatReplyDispatcher extends BaseReplyDispatcher {
  private typingInterval?: ReturnType<typeof setInterval>;

  constructor(private options: WechatReplyDispatcherOptions) {
    super({
      showToolCalls: options.showToolCalls,
      showSkillCalls: options.showSkillCalls,
      footerConfig: options.footerConfig,
    });
  }

  // -------------------------------------------------------------------------
  // ReplyDispatcher interface
  // -------------------------------------------------------------------------

  override onStart(): void {
    this.markStart();

    // Typing indicators and the placeholder are cosmetic, and none of them is
    // awaited from this sync hook — an unhandled rejection would exit the
    // process, so each swallows its own failure.
    // 1. Send typing indicator
    this.options.startTyping?.().catch(() => {});

    // 2. Start typing keepalive interval (5s)
    this.typingInterval = setInterval(() => {
      this.options.startTyping?.().catch(() => {});
    }, TYPING_KEEPALIVE_MS);

    // 3. Send placeholder message with GENERATING state
    this.options.sendPlaceholder?.().catch(() => {});
  }

  setApprovalStatus(_status: string | null): void {
    // WeChat cannot edit sent messages — approval status is surfaced via the
    // separate approval sender messages instead.
  }

  protected get harnessChannel(): HarnessChannel {
    return 'wechat';
  }

  protected get harnessChatId(): string | undefined {
    return this.options.chatId;
  }

  /**
   * WeChat has no buttons: the card lists numeric options and the inbound
   * message handler intercepts the reply (see tryHandleHarnessReply).
   */
  protected presentHarnessPrompt(prompt: HarnessImprovementPrompt) {
    const text = [
      i18n.t('harness:card.title'),
      '',
      `${i18n.t('harness:card.problem')}：${prompt.failureSummary}`,
      '',
      `${i18n.t('harness:card.suggestion')}：${prompt.title}`,
      prompt.detail.slice(0, 300),
      '',
      `${i18n.t('harness:card.impact')}：${prompt.impact.scope} | ${i18n.t('harness:card.risk')}：${prompt.impact.riskLevel}`,
      '',
      i18n.t('harness:card.replyNumber'),
      `1. ${i18n.t('harness:card.approveAndApply')}`,
      `2. ${i18n.t('harness:card.rejectEmoji')}`,
      `3. ${i18n.t('harness:card.ignoreText')}`,
    ].join('\n');
    return this.options.sendText(text);
  }

  getReplyMessageId(): string | undefined {
    // WeChat does not return a message ID for sent messages.
    return undefined;
  }

  async onComplete(usage?: Usage): Promise<void> {
    // 1. Stop typing keepalive
    this.clearTypingInterval();

    // 2. Send cancel typing
    await this.options.stopTyping?.();

    if (!this.buffer) {
      return;
    }

    // 3. Send final filtered text
    const filter = new StreamingMarkdownFilter();
    // CJK-quoted emphasis (`**“甲”**还是…`) needs the zero-width-space rescue
    // before the renderer sees it — same transform as the WebUI and QQ.
    let finalText = filter.feed(fixCjkEmphasis(this.buffer)) + filter.flush();

    finalText += this.footerText(usage);

    await this.options.sendText(finalText);
  }

  async onError(error: Error): Promise<void> {
    this.clearTypingInterval();
    await this.options.stopTyping?.();

    const errorText = `Error: ${error.message}`;
    await this.options.sendText(errorText).catch(() => {});
  }

  async onAborted(): Promise<void> {
    this.clearTypingInterval();
    await this.options.stopTyping?.();
  }

  // -------------------------------------------------------------------------
  // Internal
  // -------------------------------------------------------------------------

  private clearTypingInterval(): void {
    if (this.typingInterval) {
      clearInterval(this.typingInterval);
      this.typingInterval = undefined;
    }
  }

  /**
   * Handle a text reply that may contain a harness approval decision.
   * Returns true if the text matched a pending harness request.
   */
  tryHandleHarnessReply(text: string): boolean {
    if (this.harnessPendingCount === 0) return false;

    const trimmed = text.trim();
    let action: ApprovalDecision | null = null;

    if (trimmed === '1' || trimmed.includes('批准')) {
      action = 'approve';
    } else if (trimmed === '2' || trimmed.includes('拒绝')) {
      action = 'reject';
    } else if (trimmed === '3' || trimmed.includes('忽略')) {
      action = 'reject';
    }

    if (action) {
      // Resolve the oldest pending harness request
      const proposalId = this.oldestHarnessProposalId();
      if (proposalId) return this.resolveHarnessDecision(proposalId, action);
    }

    return false;
  }
}

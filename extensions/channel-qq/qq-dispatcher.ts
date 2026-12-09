// ---------------------------------------------------------------------------
// QQReplyDispatcher — bridges AgentService events to QQ one-shot messages.
//
// Implements the ReplyDispatcher interface for non-streaming output.
// All text deltas are buffered and sent as a single (or chunked) message
// when onComplete() is called. Tool start/end markers are appended inline.
//
// QQ Bot API does not support message editing, so there is no incremental
// update mechanism — everything is assembled and sent at completion.
// ---------------------------------------------------------------------------

import type { Usage, FooterConfig } from '../../src/app/types.js';
import type { QQGateway, ReplyTracker } from './qq-gateway.js';
import type { QQConfig } from './qq-types.js';
import { sendChunkedText, sendKeyboardMessage } from './send-message.js';
import { buildHarnessKeyboard } from './qq-keyboard.js';
import { i18n } from '../../src/i18n/index.js';
import type { HarnessImprovementPrompt } from '../../src/harness/types.js';
import {
  BaseReplyDispatcher,
  type HarnessChannel,
} from '../../src/channel/reply-dispatcher-base.js';

export class QQReplyDispatcher extends BaseReplyDispatcher {
  /** Optional reply tracker for rate-limit recording. */
  private replyTracker: ReplyTracker | null = null;
  private replyTrackerOpenid: string | null = null;

  constructor(
    private gateway: QQGateway,
    private target: { openid?: string; groupOpenid?: string },
    private config: QQConfig,
    showToolCalls = true,
    showSkillCalls = true,
    footerConfig?: FooterConfig,
  ) {
    super({ showToolCalls, showSkillCalls, footerConfig });
  }

  // ------------------------------------------------------------------
  // ReplyDispatcher interface
  // ------------------------------------------------------------------

  override onStart(): void {
    this.markStart();
  }

  setApprovalStatus(status: string | null): void {
    if (status) {
      // QQ does not support message editing — send a brief status message.
      sendChunkedText(this.gateway, `⏳ ${status}`, this.target, this.config.textLimit).catch(
        () => {},
      );
    }
  }

  getReplyMessageId(): string | undefined {
    // QQ does not support message editing, so there is no persistent
    // message ID to track for incremental updates.
    return undefined;
  }

  protected get harnessChannel(): HarnessChannel {
    return 'qq';
  }

  protected get harnessChatId(): string | undefined {
    return this.target.openid ?? this.target.groupOpenid ?? '';
  }

  protected presentHarnessPrompt(prompt: HarnessImprovementPrompt) {
    // QQ text replies are queued behind the awaiting agent execution, so a
    // numeric reply could never arrive in time -- interactive keyboard
    // buttons (INTERACTION_CREATE) are used instead, like tool approvals.
    const markdown = [
      `**${i18n.t('harness:card.title')}**`,
      '',
      `${i18n.t('harness:card.problem')}：${prompt.failureSummary}`,
      '',
      `${i18n.t('harness:card.suggestion')}：${prompt.title}`,
      prompt.detail.slice(0, 300),
      '',
      `${i18n.t('harness:card.impact')}：${prompt.impact.scope} | ${i18n.t('harness:card.risk')}：${prompt.impact.riskLevel}`,
    ].join('\n');

    const keyboard = buildHarnessKeyboard(prompt.id, {
      approve: i18n.t('harness:card.approveAndApply'),
      reject: i18n.t('harness:actions.reject'),
      ignore: i18n.t('harness:actions.ignore'),
    });

    return sendKeyboardMessage(this.gateway, {
      markdown,
      keyboard,
      target: this.target,
    });
  }

  /** Attach a ReplyTracker to record replies after sending. */
  setReplyTracker(tracker: ReplyTracker, openid: string): void {
    this.replyTracker = tracker;
    this.replyTrackerOpenid = openid;
  }

  async onComplete(usage?: Usage): Promise<void> {
    if (!this.hasContent) return;

    let finalText = this.buffer.trim();

    // Append footer if there is room
    if (this.config.textLimit > 200) {
      const footer = this.footerText(usage);
      if (finalText.length + footer.length <= this.config.textLimit * 2) {
        finalText += footer;
      }
    }

    await sendChunkedText(this.gateway, finalText, this.target, this.config.textLimit);

    // Record the reply for rate-limit tracking
    if (this.replyTracker && this.replyTrackerOpenid) {
      this.replyTracker.recordMessageReply(this.replyTrackerOpenid);
    }
  }

  async onError(error: Error): Promise<void> {
    // Detect timeout errors and show a user-friendly message
    const isTimeout =
      error.message?.toLowerCase().includes('timeout') ||
      error.name === 'TimeoutError' ||
      error.name === 'AbortError';

    const errorMsg = isTimeout
      ? i18n.t('messages:errors.timeout')
      : i18n.t('messages:errors.generic', { message: error.message });

    await sendChunkedText(this.gateway, errorMsg, this.target, this.config.textLimit).catch(
      () => {},
    );

    // Record the reply for rate-limit tracking even on errors
    if (this.replyTracker && this.replyTrackerOpenid) {
      this.replyTracker.recordMessageReply(this.replyTrackerOpenid);
    }
  }

  async onAborted(): Promise<void> {
    if (this.hasContent) {
      const text = this.buffer.trim() + '\n\n[Aborted]';
      await sendChunkedText(this.gateway, text, this.target, this.config.textLimit).catch(() => {});
    }

    // Record the reply for rate-limit tracking on abort
    if (this.replyTracker && this.replyTrackerOpenid) {
      this.replyTracker.recordMessageReply(this.replyTrackerOpenid);
    }
  }
}

/**
 * TelegramReplyDispatcher — bridges AgentService events to a StreamController
 * for incremental Telegram message updates.
 *
 * Implements the ReplyDispatcher interface so it can be plugged directly into
 * AgentService.execute() as a replyDispatcherOverride.
 */

import type { Usage, FooterConfig } from '../../src/app/types.js';
import type { TelegramConfig, StreamController } from './telegram-types.js';
import type { ReplyContent } from '../../src/channel/types.js';
import type { HarnessImprovementPrompt, ApprovalDecision } from '../../src/harness/types.js';
import { summarizeToolInput } from '../../src/channel/tool-summary.js';
import { i18n } from '../../src/i18n/index.js';
import { encodeCallbackAction } from './inline-keyboard.js';
import {
  BaseReplyDispatcher,
  type HarnessChannel,
} from '../../src/channel/reply-dispatcher-base.js';

export class TelegramReplyDispatcher extends BaseReplyDispatcher {
  private streamCtrl: StreamController;
  private bot: any;
  private chatId: number;

  constructor(
    bot: any,
    chatId: number,
    streamCtrl: StreamController,
    _config: TelegramConfig,
    showToolCalls = true,
    showSkillCalls = true,
    footerConfig?: FooterConfig,
  ) {
    super({ showToolCalls, showSkillCalls, footerConfig });
    this.bot = bot;
    this.chatId = chatId;
    this.streamCtrl = streamCtrl;
  }

  // ------------------------------------------------------------------
  // ReplyDispatcher interface
  // ------------------------------------------------------------------

  override async onStart(): Promise<void> {
    this.markStart();
    await this.streamCtrl.start(this.chatId);
  }

  /** Streaming channel: every append also goes to the live message. */
  protected override deliver(text: string): void {
    this.buffer += text;
    this.streamCtrl.onDelta(text);
  }

  override onReasoningDelta(_delta: string): void {
    // Reasoning output is deliberately suppressed in Telegram — it would
    // consume message space and is not useful in the chat UI.
  }

  /** Track tool args keyed by toolCallId — only flush on completion. */
  private pendingToolArgs = new Map<string, { name: string; args: unknown }>();

  override onToolStart(name: string, args: unknown, toolCallId?: string): void {
    if (!this.showToolCalls) return;
    // Don't stream ⏳ — only show completed tool lines to avoid
    // duplicate lines (⏳ + ✅) and keep the Markdown output clean.
    const key = toolCallId ?? name;
    this.pendingToolArgs.set(key, { name, args });
  }

  override onToolEnd(name: string, _result: unknown, isError?: boolean, toolCallId?: string): void {
    if (!this.showToolCalls) return;
    const key = toolCallId ?? name;
    const entry = this.pendingToolArgs.get(key);
    this.pendingToolArgs.delete(key);
    const icon = isError ? '❌' : '✅';
    const summary = summarizeToolInput(name, entry?.args);
    const truncated = summary.length > 100 ? summary.slice(0, 100) + '…' : summary;
    // No "> " prefix — Telegram uses HTML parse_mode where ">" is literal text,
    // and the Markdown→HTML converter doesn't handle blockquote syntax.
    const text = truncated ? `\n${icon} **${name}** — ${truncated}` : `\n${icon} **${name}**`;
    this.buffer += text;
    this.streamCtrl.onDelta(text);
    this.justCompletedTool = true;
  }

  setApprovalStatus(status: string | null): void {
    if (status) {
      // Append the status as a visible hint in the streaming output.
      // StreamController has no dedicated status-line API, so onDelta is the
      // single text-append channel.
      this.streamCtrl.onDelta(`\n⏳ ${status}`);
    }
  }

  getReplyMessageId(): string | undefined {
    const id = this.streamCtrl.getMessageId();
    return id != null ? String(id) : undefined;
  }

  async onComplete(usage?: Usage): Promise<void> {
    let finalText = this.buffer;
    finalText += this.footerText(usage);
    await this.streamCtrl.onComplete(finalText);
  }

  async onError(error: Error): Promise<void> {
    await this.streamCtrl.onError(error);
  }

  async onAborted(): Promise<void> {
    this.streamCtrl.abort();
  }

  // ------------------------------------------------------------------
  // Harness approval
  // ------------------------------------------------------------------

  protected get harnessChannel(): HarnessChannel {
    return 'telegram';
  }

  protected get harnessChatId(): string | undefined {
    return String(this.chatId);
  }

  protected presentHarnessPrompt(prompt: HarnessImprovementPrompt) {
    // Send text message with inline keyboard
    const text = [
      i18n.t('harness:card.title'),
      '',
      `*${i18n.t('harness:card.problem')}*：${prompt.failureSummary}`,
      '',
      prompt.detail.slice(0, 500),
      '',
      `*${i18n.t('harness:card.impact')}*：${prompt.impact.scope} | *${i18n.t('harness:card.risk')}*：${prompt.impact.riskLevel}`,
      '',
      i18n.t('harness:card.selectAction'),
    ].join('\n');

    const inlineKeyboard = {
      inline_keyboard: [
        [
          {
            text: i18n.t('harness:card.approveEmoji'),
            callback_data: encodeCallbackAction({
              type: 'harness',
              proposalId: prompt.id,
              action: 'approve',
            }),
          },
          {
            text: i18n.t('harness:card.rejectButton'),
            callback_data: encodeCallbackAction({
              type: 'harness',
              proposalId: prompt.id,
              action: 'reject',
            }),
          },
          {
            text: i18n.t('harness:card.ignoreText'),
            callback_data: encodeCallbackAction({
              type: 'harness',
              proposalId: prompt.id,
              action: 'dismiss',
            }),
          },
        ],
      ],
    };

    return this.bot.api.sendMessage(this.chatId, text, {
      parse_mode: 'Markdown',
      reply_markup: inlineKeyboard,
    });
  }

  /**
   * Handle a callback query from a harness approval inline keyboard.
   * Returns true if the callback data was recognised and resolved.
   * @deprecated Routed via harnessApprovalRegistry in message-handler instead;
   * kept for direct dispatcher-level use/tests.
   */
  handleHarnessCallback(callbackData: string): boolean {
    const match = callbackData.match(/^harness:(.+):(.+)$/);
    if (!match) return false;
    const [, proposalId, action] = match;
    if (!proposalId || !action) return false;
    return this.resolveHarnessDecision(
      proposalId,
      action === 'dismiss' ? 'dismiss' : (action as ApprovalDecision),
    );
  }

  // ------------------------------------------------------------------
  // Additional helpers
  // ------------------------------------------------------------------

  /**
   * Return a reply function compatible with ChannelAdapter.sendReply.
   *
   * This can be used to send non-streaming responses (command results,
   * error messages) through the same bot instance.
   */
  createReply(): (content: ReplyContent) => Promise<void> {
    return async (content: ReplyContent) => {
      if (content.text) {
        await this.bot.api
          .sendMessage(this.chatId, content.text, { parse_mode: 'HTML' })
          .catch(() => {});
      }
    };
  }
}

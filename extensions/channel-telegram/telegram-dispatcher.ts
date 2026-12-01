/**
 * TelegramReplyDispatcher — bridges AgentService events to a StreamController
 * for incremental Telegram message updates.
 *
 * Implements the ReplyDispatcher interface so it can be plugged directly into
 * AgentService.execute() as a replyDispatcherOverride.
 */

import type { ReplyDispatcher, Usage, FooterConfig } from '../../src/app/types.js';
import type { TelegramConfig, StreamController } from './telegram-types.js';
import type { ReplyContent } from '../../src/channel/types.js';
import type {
  HarnessImprovementPrompt,
  ApprovalDecision,
  HarnessApprovalResult,
} from '../../src/harness/types.js';
import { summarizeToolInput } from '../../src/channel/tool-summary.js';
import { formatUsageSummary, formatReasoningStrength } from '../../src/channel/usage-summary.js';
import { i18n } from '../../src/i18n/index.js';
import { harnessApprovalRegistry } from '../../src/harness/harness-approval-registry.js';
import { encodeCallbackAction } from './inline-keyboard.js';

export class TelegramReplyDispatcher implements ReplyDispatcher {
  private streamCtrl: StreamController;
  private bot: any;
  private chatId: number;
  private showToolCalls: boolean;
  private showSkillCalls: boolean;
  private footerConfig: FooterConfig;

  /** Full accumulated text (text deltas + tool annotations) for final rendering. */
  private buffer = '';

  private model = '';
  private agentName = '';
  /** Reasoning strength of this turn (`policy` + resolved `level`), if reported. */
  private reasoning?: { policy: string; level: string };
  private justCompletedTool = false;
  private startTime = 0;

  /** Resolver map for harness approval prompts, keyed by prompt id. */
  private _harnessResolvers = new Map<string, (decision: ApprovalDecision) => void>();

  constructor(
    bot: any,
    chatId: number,
    streamCtrl: StreamController,
    _config: TelegramConfig,
    showToolCalls = true,
    showSkillCalls = true,
    footerConfig?: FooterConfig,
  ) {
    this.bot = bot;
    this.chatId = chatId;
    this.streamCtrl = streamCtrl;
    this.showToolCalls = showToolCalls;
    this.showSkillCalls = showSkillCalls;
    this.footerConfig = footerConfig ?? {
      showAgentName: true,
      showModel: true,
      showCompleted: false,
      showElapsed: true,
      showUsage: false,
      showCacheHitRate: false,
    };
  }

  // ------------------------------------------------------------------
  // ReplyDispatcher interface
  // ------------------------------------------------------------------

  async onStart(): Promise<void> {
    this.startTime = Date.now();
    await this.streamCtrl.start(this.chatId);
  }

  onTextDelta(delta: string): void {
    if (this.justCompletedTool) {
      delta = delta.replace(/^\n+/, '');
      this.justCompletedTool = false;
      if (delta) {
        delta = '\n\n' + delta;
      } else {
        return;
      }
    }
    this.buffer += delta;
    this.streamCtrl.onDelta(delta);
  }

  onReasoningDelta(_delta: string): void {
    // Reasoning output is deliberately suppressed in Telegram — it would
    // consume message space and is not useful in the chat UI.
  }

  /** Track tool args keyed by toolCallId — only flush on completion. */
  private pendingToolArgs = new Map<string, { name: string; args: unknown }>();

  onToolStart(name: string, args: unknown, toolCallId?: string): void {
    if (!this.showToolCalls) return;
    // Don't stream ⏳ — only show completed tool lines to avoid
    // duplicate lines (⏳ + ✅) and keep the Markdown output clean.
    const key = toolCallId ?? name;
    this.pendingToolArgs.set(key, { name, args });
  }

  onToolEnd(name: string, _result: unknown, isError?: boolean, toolCallId?: string): void {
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

  setModel(model: string): void {
    this.model = model;
  }

  setAgentName(name: string): void {
    this.agentName = name;
  }

  setReasoningStrength(strength: { policy: string; level: string }): void {
    this.reasoning = strength;
  }

  onSkillActivated(skillName: string): void {
    if (!this.showSkillCalls) return;
    // No leading \n — onSkillActivated is always the first content after
    // onStart, so a leading newline would create an unwanted blank line.
    // Trailing \n\n separates the skill line from the response text.
    const key = skillName.includes(' | ') ? 'messages:skill.merged' : 'messages:skill.activated';
    const label = i18n.t(key);
    const text = `⚡️ ${label} — **${skillName}**\n\n`;
    this.buffer += text;
    this.streamCtrl.onDelta(text);
  }

  setApprovalStatus(status: string | null): void {
    if (status) {
      // Append the status as a visible hint in the streaming output.
      // StreamController has no dedicated status-line API, so onDelta is the
      // single text-append channel.
      this.streamCtrl.onDelta(`\n⏳ ${status}`);
    }
  }

  setApprovalRecords(
    _records: Array<{
      requestId: string;
      command: string;
      risk: 'low' | 'medium' | 'high';
      status: 'pending' | 'approved' | 'rejected';
      decision?: string;
      updatedAt: number;
    }>,
    _expanded: boolean,
  ): void {
    // Approval records are not rendered in Telegram for now.
    // Future iterations may add an inline-keyboard-based approve/reject flow.
  }

  getReplyMessageId(): string | undefined {
    const id = this.streamCtrl.getMessageId();
    return id != null ? String(id) : undefined;
  }

  async onComplete(usage?: Usage): Promise<void> {
    let finalText = this.buffer;
    const footerParts: string[] = [];
    if (this.footerConfig.showAgentName && this.agentName) footerParts.push(this.agentName);
    if (this.footerConfig.showElapsed && this.startTime) {
      const elapsedMs = Date.now() - this.startTime;
      const elapsed =
        elapsedMs < 60_000
          ? `${(elapsedMs / 1000).toFixed(1)}s`
          : `${Math.floor(elapsedMs / 60_000)}m ${Math.floor((elapsedMs % 60_000) / 1000)}s`;
      footerParts.push(`耗时 ${elapsed}`);
    }
    if (this.footerConfig.showModel && this.model) footerParts.push(this.model);
    const reasoning = formatReasoningStrength(this.reasoning, this.footerConfig);
    if (reasoning) footerParts.push(reasoning);
    const usageSummary = formatUsageSummary(usage, this.footerConfig);
    if (usageSummary) footerParts.push(usageSummary);
    if (footerParts.length > 0) {
      finalText += `\n\n${footerParts.join(' · ')}`;
    }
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

  async requestHarnessApproval(
    prompt: HarnessImprovementPrompt,
    timeoutMs?: number,
  ): Promise<HarnessApprovalResult> {
    return new Promise((resolve) => {
      const timeout = setTimeout(() => {
        this._harnessResolvers.delete(prompt.id);
        harnessApprovalRegistry.remove(prompt.id);
        resolve({ decision: 'timeout' });
      }, timeoutMs ?? 120_000);

      this._harnessResolvers.set(prompt.id, (decision: ApprovalDecision) => {
        clearTimeout(timeout);
        harnessApprovalRegistry.remove(prompt.id);
        resolve({ decision });
      });

      // Expose the resolver via the process-wide registry so the Telegram
      // callback_query handler (which has no dispatcher reference) can route
      // inline-keyboard clicks back here.
      harnessApprovalRegistry.register({
        proposalId: prompt.id,
        channel: 'telegram',
        chatId: String(this.chatId),
        resolve: (decision) => {
          const resolver = this._harnessResolvers.get(prompt.id);
          this._harnessResolvers.delete(prompt.id);
          resolver?.(decision);
        },
      });

      // Send text message with inline keyboard
      const text = [
        i18n.t('harness:card.title'),
        '',
        `*${i18n.t('harness:card.problem')}*：${prompt.failureSummary}`,
        '',
        prompt.detail.slice(0, 500),
        '',
        `*${i18n.t('harness:card.impact')}*：${prompt.impact.scope} | ${i18n.t('harness:card.risk')}：${prompt.impact.riskLevel}`,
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

      // Delivery failure must not become an unhandled rejection (src/index.ts
      // exits the process on one), and must not leave the turn blocked until
      // the timeout — treat it as the same 'timeout' outcome.
      const onDeliveryFailed = (): void => {
        clearTimeout(timeout);
        this._harnessResolvers.delete(prompt.id);
        harnessApprovalRegistry.remove(prompt.id);
        resolve({ decision: 'timeout' });
      };

      Promise.resolve(
        this.bot.api.sendMessage(this.chatId, text, {
          parse_mode: 'Markdown',
          reply_markup: inlineKeyboard,
        }),
      ).then(undefined, onDeliveryFailed);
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
    const resolver = this._harnessResolvers.get(proposalId);
    if (resolver) {
      this._harnessResolvers.delete(proposalId);
      const decision = action === 'dismiss' ? 'dismiss' : (action as ApprovalDecision);
      resolver(decision);
      return true;
    }
    return false;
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

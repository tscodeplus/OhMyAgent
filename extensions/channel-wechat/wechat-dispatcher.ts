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

import type { ReplyDispatcher, Usage, FooterConfig } from '../../src/app/types.js';
import { StreamingMarkdownFilter } from './markdown-filter.js';
import { fixCjkEmphasis } from '../../src/shared/markdown-cjk.js';
import { summarizeToolInput } from '../../src/channel/tool-summary.js';
import { formatUsageSummary, formatReasoningStrength } from '../../src/channel/usage-summary.js';
import { i18n } from '../../src/i18n/index.js';
import type {
  HarnessImprovementPrompt,
  ApprovalDecision,
  HarnessApprovalResult,
} from '../../src/harness/types.js';
import { harnessApprovalRegistry } from '../../src/harness/harness-approval-registry.js';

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

export class WechatReplyDispatcher implements ReplyDispatcher {
  /** Full accumulated response text. */
  private buffer = '';
  private model = '';
  private agentName = '';
  /** Reasoning strength of this turn (`policy` + resolved `level`), if reported. */
  private reasoning?: { policy: string; level: string };
  private typingInterval?: ReturnType<typeof setInterval>;
  private justCompletedTool = false;
  private footerConfig: FooterConfig;
  private showSkillCalls: boolean;
  private startTime = 0;
  /** Map of pending harness proposal IDs to their resolvers. */
  private _harnessResolvers = new Map<string, (decision: ApprovalDecision) => void>();

  constructor(private options: WechatReplyDispatcherOptions) {
    this.showSkillCalls = options.showSkillCalls !== false;
    this.footerConfig = options.footerConfig ?? {
      showAgentName: true,
      showModel: true,
      showCompleted: false,
      showElapsed: true,
      showUsage: false,
      showCacheHitRate: false,
    };
  }

  // -------------------------------------------------------------------------
  // ReplyDispatcher interface
  // -------------------------------------------------------------------------

  onStart(): void {
    this.startTime = Date.now();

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
  }

  onReasoningDelta(_delta: string): void {
    // Reasoning output is suppressed — it would clutter WeChat messages
    // and is not useful in the chat UI.
  }

  /** Track exact ⏳ line text keyed by toolCallId for precise replacement. */
  private pendingToolLines = new Map<string, string>();

  onToolStart(name: string, args: unknown, toolCallId?: string): void {
    if (this.options.showToolCalls === false) return;
    const summary = summarizeToolInput(name, args);
    const truncated = summary.length > 100 ? summary.slice(0, 100) + '…' : summary;
    const line = truncated ? `\n> ⏳ **${name}** — ${truncated}` : `\n> ⏳ **${name}**`;
    this.buffer += line;
    const key = toolCallId ?? name;
    this.pendingToolLines.set(key, line);
  }

  onToolEnd(name: string, _result: unknown, isError?: boolean, toolCallId?: string): void {
    if (this.options.showToolCalls === false) return;
    const key = toolCallId ?? name;
    const oldLine = this.pendingToolLines.get(key);
    this.pendingToolLines.delete(key);
    const icon = isError ? '❌' : '✅';
    if (oldLine) {
      const newLine = oldLine.replace('⏳', icon);
      this.buffer = this.buffer.replace(oldLine, newLine);
    }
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
    // onStart, so a leading newline would just be trimmed by onComplete.
    // Trailing \n\n separates the skill line from the response text.
    const key = skillName.includes(' | ') ? 'messages:skill.merged' : 'messages:skill.activated';
    const label = i18n.t(key);
    this.buffer += `> ⚡️ ${label} — **${skillName}**\n\n`;
  }

  setApprovalStatus(_status: string | null): void {
    // WeChat cannot edit sent messages — approval status is surfaced via the
    // separate approval sender messages instead.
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
    // Approval records not rendered in WeChat.
  }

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

      // Expose the resolver via the process-wide registry so the inbound
      // message handler can intercept numeric replies (1/2/3) — WeChat has no
      // button mechanism, and queued text would otherwise arrive only after
      // the awaiting execution (and thus the timeout) has finished.
      if (this.options.chatId) {
        harnessApprovalRegistry.register({
          proposalId: prompt.id,
          channel: 'wechat',
          chatId: this.options.chatId,
          resolve: (decision) => {
            const resolver = this._harnessResolvers.get(prompt.id);
            this._harnessResolvers.delete(prompt.id);
            resolver?.(decision);
          },
        });
      }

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

      void this.options.sendText(text);
    });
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
    if (this._harnessResolvers.size === 0) return false;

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
      const [proposalId, resolver] = [...this._harnessResolvers.entries()][0] || [];
      if (resolver) {
        this._harnessResolvers.delete(proposalId);
        resolver(action);
        return true;
      }
    }

    return false;
  }
}

/**
 * BaseReplyDispatcher — the part every channel's ReplyDispatcher shares.
 *
 * The three text channels (QQ, Telegram, WeChat) each implemented the same
 * reply lifecycle around a different transport: accumulate deltas with a blank
 * line after a completed tool, render `⚡️ skill` and `✅ tool` annotations,
 * track model / agent name / reasoning strength for a footer, and coordinate
 * harness-approval prompts through the process-wide registry.
 *
 * This class owns that lifecycle. Subclasses decide only what "deliver" means
 * (append to the buffer, or stream the delta too) and how the final message and
 * the harness prompt are actually sent. Channel-specific extras (typing
 * indicators, message editing, callback parsing) stay in the subclass.
 */

import type { ApprovalDecisionType, FooterConfig, ReplyDispatcher, Usage } from '../app/types.js';
import type {
  ApprovalDecision,
  HarnessApprovalResult,
  HarnessImprovementPrompt,
} from '../harness/types.js';
import { harnessApprovalRegistry } from '../harness/harness-approval-registry.js';
import { i18n } from '../i18n/index.js';
import { formatReasoningStrength, formatUsageSummary } from './usage-summary.js';
import { summarizeToolInput } from './tool-summary.js';

/** Footer defaults shared by every channel (nothing is shown unless asked). */
export const DEFAULT_FOOTER_CONFIG: FooterConfig = {
  showAgentName: true,
  showModel: true,
  showCompleted: false,
  showElapsed: true,
  showUsage: false,
  showCacheHitRate: false,
};

export interface ReplyDispatcherBaseOptions {
  showToolCalls?: boolean;
  showSkillCalls?: boolean;
  footerConfig?: FooterConfig;
}

/** Channel names accepted by the harness approval registry. */
export type HarnessChannel = 'feishu' | 'telegram' | 'qq' | 'wechat';

export abstract class BaseReplyDispatcher implements ReplyDispatcher {
  /** Accumulated text deltas + tool annotations. */
  protected buffer = '';
  protected model = '';
  protected agentName = '';
  /** Reasoning strength of this turn (`policy` + resolved `level`), if reported. */
  protected reasoning?: { policy: string; level: string };
  protected startTime = 0;
  /** Set whenever content was appended, even if it is later replaced. */
  protected hasContent = false;
  /** Set after a tool annotation; the next delta gets a blank line, not a join. */
  protected justCompletedTool = false;

  protected readonly showToolCalls: boolean;
  protected readonly showSkillCalls: boolean;
  protected readonly footerConfig: FooterConfig;

  /** Resolver map for harness approval prompts keyed by proposal ID. */
  private readonly harnessResolvers = new Map<string, (decision: ApprovalDecision) => void>();

  /** Exact pending ⏳ line per tool call, so onToolEnd replaces only that line. */
  private readonly pendingToolLines = new Map<string, string>();

  constructor(options: ReplyDispatcherBaseOptions = {}) {
    this.showToolCalls = options.showToolCalls !== false;
    this.showSkillCalls = options.showSkillCalls !== false;
    this.footerConfig = options.footerConfig ?? { ...DEFAULT_FOOTER_CONFIG };
  }

  // ── Hooks a channel implements ──────────────────────────────────────────

  /**
   * Where an append goes. The default only buffers (one-shot channels);
   * streaming channels override it to also push the delta to their transport.
   */
  protected deliver(text: string): void {
    this.buffer += text;
  }

  /** Harness approval registry channel name. */
  protected abstract get harnessChannel(): HarnessChannel;

  /** Chat identifier for routing harness approvals back to this conversation. */
  protected abstract get harnessChatId(): string | undefined;

  /** Send the harness proposal card. Delivery failures must be reported. */
  /** The send promise is observed by the base: a rejection resolves the
   *  approval as timeout instead of leaving an unhandled rejection behind. */
  protected abstract presentHarnessPrompt(
    prompt: HarnessImprovementPrompt,
  ): void | Promise<unknown>;

  abstract setApprovalStatus(status: string | null): void;
  abstract getReplyMessageId(): string | undefined;
  abstract onComplete(usage?: Usage): void | Promise<void>;
  abstract onError(error: Error): void | Promise<void>;
  abstract onAborted(): void | Promise<void>;

  // ── Lifecycle ───────────────────────────────────────────────────────────

  protected markStart(): void {
    this.startTime = Date.now();
  }

  onStart(): void | Promise<void> {
    this.markStart();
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
    this.hasContent = true;
    this.deliver(delta);
  }

  onReasoningDelta(_delta: string): void {
    // Reasoning output is suppressed on the text channels: it consumes
    // message space and is not useful in the chat UI.
  }

  onToolStart(name: string, args: unknown, toolCallId?: string): void {
    if (!this.showToolCalls) return;
    const summary = summarizeToolInput(name, args);
    const truncated = summary.length > 100 ? summary.slice(0, 100) + '…' : summary;
    const line = truncated ? `\n> ⏳ **${name}** — ${truncated}` : `\n> ⏳ **${name}**`;
    this.hasContent = true;
    this.deliver(line);
    this.pendingToolLines.set(toolCallId ?? name, line);
  }

  onToolEnd(name: string, _result: unknown, isError?: boolean, toolCallId?: string): void {
    if (!this.showToolCalls) return;
    const key = toolCallId ?? name;
    const oldLine = this.pendingToolLines.get(key);
    this.pendingToolLines.delete(key);
    if (oldLine) {
      // Replace the exact line: two tools with the same name must not clash.
      this.buffer = this.buffer.replace(oldLine, oldLine.replace('⏳', isError ? '❌' : '✅'));
    }
    this.justCompletedTool = true;
  }

  onSkillActivated(skillName: string): void {
    if (!this.showSkillCalls) return;
    // No leading \n: this is always the first content after onStart, and a
    // leading newline would just be trimmed. Trailing \n\n separates the skill
    // line from the response text.
    const key = skillName.includes(' | ') ? 'messages:skill.merged' : 'messages:skill.activated';
    this.hasContent = true;
    this.deliver(`> ⚡️ ${i18n.t(key)} — **${skillName}**\n\n`);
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

  setApprovalRecords(
    _records: Array<{
      requestId: string;
      command: string;
      risk: 'low' | 'medium' | 'high';
      status: 'pending' | 'approved' | 'rejected';
      decision?: ApprovalDecisionType;
      reason?: string;
      updatedAt: number;
    }>,
    _expanded: boolean,
  ): void {
    // Approval records are not rendered on the text channels.
  }

  // ── Footer ─────────────────────────────────────────────────────────────

  /** Footer parts for this turn, in display order (empty when nothing is on). */
  protected footerParts(usage?: Usage): string[] {
    const parts: string[] = [];
    if (this.footerConfig.showAgentName && this.agentName) parts.push(this.agentName);
    if (this.footerConfig.showElapsed && this.startTime) {
      parts.push(
        i18n.t('messages:footer.elapsed', { duration: formatElapsed(Date.now() - this.startTime) }),
      );
    }
    if (this.footerConfig.showModel && this.model) parts.push(this.model);
    const reasoning = formatReasoningStrength(this.reasoning, this.footerConfig);
    if (reasoning) parts.push(reasoning);
    const usageSummary = formatUsageSummary(usage, this.footerConfig);
    if (usageSummary) parts.push(usageSummary);
    return parts;
  }

  /** `\n\npart · part` ready to append, or '' when the footer is empty. */
  protected footerText(usage?: Usage): string {
    const parts = this.footerParts(usage);
    return parts.length > 0 ? `\n\n${parts.join(' · ')}` : '';
  }

  // ── Harness approval ───────────────────────────────────────────────────

  /**
   * Shared harness-approval skeleton: one timeout, one resolver, one registry
   * registration; the channel only renders and sends the card.
   */
  async requestHarnessApproval(
    prompt: HarnessImprovementPrompt,
    timeoutMs?: number,
  ): Promise<HarnessApprovalResult> {
    return new Promise((resolve) => {
      const settle = (decision: ApprovalDecision): void => {
        clearTimeout(timeout);
        this.harnessResolvers.delete(prompt.id);
        harnessApprovalRegistry.remove(prompt.id);
        resolve({ decision });
      };
      const timeout = setTimeout(() => settle('timeout'), timeoutMs ?? 120_000);

      this.harnessResolvers.set(prompt.id, settle);

      // The inbound handler (button callback, numeric reply) has no reference
      // to this dispatcher, so the resolver is exposed process-wide.
      const chatId = this.harnessChatId;
      // undefined = this channel has no way to route a reply back (WeChat
      // without a chat id); '' is still registered, as QQ always did.
      if (chatId !== undefined) {
        harnessApprovalRegistry.register({
          proposalId: prompt.id,
          channel: this.harnessChannel,
          chatId,
          resolve: (decision) => {
            const resolver = this.harnessResolvers.get(prompt.id);
            this.harnessResolvers.delete(prompt.id);
            resolver?.(decision);
          },
        });
      }

      // Delivery failure must resolve as timeout: the turn must not stay
      // blocked until the timeout just because the card never arrived.
      try {
        Promise.resolve(this.presentHarnessPrompt(prompt)).then(undefined, () => settle('timeout'));
      } catch {
        settle('timeout');
      }
    });
  }

  /** Resolve a pending harness prompt by proposal id. Returns true if found. */
  protected resolveHarnessDecision(proposalId: string, decision: ApprovalDecision): boolean {
    const resolver = this.harnessResolvers.get(proposalId);
    if (!resolver) return false;
    this.harnessResolvers.delete(proposalId);
    resolver(decision);
    return true;
  }

  /** Proposal id of the oldest pending harness prompt, if any. */
  protected oldestHarnessProposalId(): string | undefined {
    return this.harnessResolvers.keys().next().value;
  }

  protected get harnessPendingCount(): number {
    return this.harnessResolvers.size;
  }
}

/** `12.3s` under a minute, `3m 07s` above it. */
export function formatElapsed(elapsedMs: number): string {
  return elapsedMs < 60_000
    ? `${(elapsedMs / 1000).toFixed(1)}s`
    : `${Math.floor(elapsedMs / 60_000)}m ${Math.floor((elapsedMs % 60_000) / 1000)}s`;
}

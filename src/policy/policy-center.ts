// ---------------------------------------------------------------------------
// v4 PolicyCenter — concrete implementation
// ---------------------------------------------------------------------------

import type {
  PolicyCenter,
  PolicyMode,
  ToolPolicyInput,
  ToolPolicyDecision,
  ShellPolicyInput,
  ShellPolicyDecision,
  PathPolicyInput,
  PathPolicyDecision,
  AgentPolicyScope,
  ChildAgentPolicyRequest,
  ApprovalDecisionRecord,
} from './types.js';
import type { ToolVisibilityPolicy, SkillToolOverrides } from './tool-visibility.js';
import type { PathAccessPolicy } from './path-policy.js';
import type { ShellExecutionPolicy } from './shell/evaluator.js';
import type { ApprovalResolutionPolicy } from './approval/resolution.js';
import type { AgentInheritancePolicy } from './inheritance/scope-merge.js';
import { extractPathArg } from '../shared/path-utils.js';
import { matchesAnyToolPattern } from './tool-pattern.js';
import {
  computerUseApprovalSubject,
  computerUseApprovalSubjectCandidates,
} from '../computer-use/app-approval-subject.js';
import {
  FORCE_OVERRIDE_APPROVAL_REASON,
  focusFallbackApprovalReason,
  isComputerUseFocusFallbackAction,
  isComputerUseForceOverride,
  resolveComputerUseActionEffects,
} from '../computer-use/focus-policy.js';

export { type PolicyCenter } from './types.js';

// ─── Dependencies ───────────────────────────────────────────────────────────

export interface PolicyCenterDeps {
  mode: PolicyMode;
  toolVisibility: ToolVisibilityPolicy;
  pathAccess: PathAccessPolicy;
  shellExecution: ShellExecutionPolicy;
  approvalResolution: ApprovalResolutionPolicy;
  agentInheritance: AgentInheritancePolicy;
}

export type { SkillToolOverrides } from './tool-visibility.js';

/**
 * {@link ToolPolicyInput} extended with the compiled skill tool policy.
 *
 * Declared here instead of on the base `ToolPolicyInput` so the many existing
 * callers that construct a plain input keep compiling; pass an object of this
 * type to opt a single evaluation into skill-level visibility rules.
 */
export interface ToolPolicyInputWithSkill extends ToolPolicyInput {
  skillToolOverrides?: SkillToolOverrides;
}

/** Reads the optional skill tool policy attached to a {@link ToolPolicyInput}. */
export function skillToolOverridesOf(input: ToolPolicyInput): SkillToolOverrides | undefined {
  return input.skillToolOverrides;
}

// ─── Implementation ─────────────────────────────────────────────────────────

export class PolicyCenterImpl implements PolicyCenter {
  private mode: PolicyMode;
  private toolVisibility: ToolVisibilityPolicy;
  private pathAccess: PathAccessPolicy;
  private shellExecution: ShellExecutionPolicy;
  private approvalResolution: ApprovalResolutionPolicy;
  private agentInheritance: AgentInheritancePolicy;

  constructor(deps: PolicyCenterDeps) {
    this.mode = deps.mode;
    this.toolVisibility = deps.toolVisibility;
    this.pathAccess = deps.pathAccess;
    this.shellExecution = deps.shellExecution;
    this.approvalResolution = deps.approvalResolution;
    this.agentInheritance = deps.agentInheritance;
  }

  /** Hot-reload the policy mode without restarting. */
  updateMode(mode: PolicyMode): void {
    this.mode = mode;
  }

  // ── evaluateToolCall ────────────────────────────────────────────────────

  async evaluateToolCall(input: ToolPolicyInput): Promise<ToolPolicyDecision> {
    let resolvedPath: string | undefined;

    // 0. Per-chat deny list (`bots.items[].policy.deny_tools`). Checked before
    // every other rule, including the bypass short-circuit: it is the
    // operator's statement that this chat has no such capability, not a
    // heuristic about the call, and the whole point of the key is that no
    // later rule (profile, skill, approval reuse, mode) can re-open it.
    if (matchesAnyToolPattern(input.policyScope.deniedTools, input.toolName)) {
      return {
        allowed: false,
        requiresApproval: false,
        reason: `Tool "${input.toolName}" is denied for this chat`,
      };
    }

    // 1. Bypass mode: skip ALL checks, allow everything
    if (this.mode === 'bypass') {
      return { allowed: true, requiresApproval: false };
    }

    // 2. Tool visibility check (profile + compiled skill allow/deny lists).
    // The third argument is passed only when a skill policy exists, so callers
    // without skill context keep the exact pre-existing isVisible call shape.
    const skillOverrides = skillToolOverridesOf(input);
    const visible = skillOverrides
      ? this.toolVisibility.isVisible(input.toolName, input.policyScope, skillOverrides)
      : this.toolVisibility.isVisible(input.toolName, input.policyScope);
    if (!visible) {
      // Pattern match (trailing `*` = prefix) so the reason matches the verdict
      // `isVisible()` reached with the same matcher (§12.2).
      const deniedBySkill = matchesAnyToolPattern(skillOverrides?.deniedTools, input.toolName);
      return {
        allowed: false,
        requiresApproval: false,
        reason: deniedBySkill
          ? `Tool "${input.toolName}" is not available: denied by the active skill`
          : `Tool "${input.toolName}" is not available in profile "${input.policyScope.toolsProfile}"`,
      };
    }

    // 3. If tool uses shell, delegate to shell execution policy
    if (input.capability.usesShell) {
      const shellInput: ShellPolicyInput = {
        command:
          typeof (input.args as any)?.command === 'string' ? (input.args as any).command : '',
        sessionId: input.sessionId,
        agentId: input.agentId,
        scope: input.policyScope,
      };
      return this.evaluateShellCommand(shellInput);
    }

    // 4. If tool reads/writes files, check path access
    if (input.capability.pathAccess !== 'none') {
      const path = extractPathArgument(input.args);

      if (path) {
        const operations =
          input.capability.pathAccess === 'read_write'
            ? (['read', 'write'] as const)
            : ([input.capability.pathAccess] as const);

        for (const operation of operations) {
          const pathDecision = this.pathAccess.check({
            path,
            operation,
            sessionId: input.sessionId,
            agentId: input.agentId,
            scope: input.policyScope,
          });
          resolvedPath = pathDecision.resolvedPath ?? resolvedPath;

          if (!pathDecision.allowed) {
            if (input.sessionId) {
              const reuse = await this.approvalResolution.checkReuse(
                input.sessionId,
                'path',
                pathApprovalSubject(input.toolName, path),
              );
              if (reuse.canReuse && reuse.decision?.startsWith('approve')) {
                continue;
              }
            }
            return {
              allowed: false,
              requiresApproval: true,
              reason: pathDecision.reason ?? `Path access denied: ${path}`,
              approvalKind: 'path',
              resolvedPath,
            };
          }
        }
      }
    }

    // 5. Check approval reuse
    if (input.sessionId) {
      const subjects = approvalSubjects(input.toolName, input.args);
      for (const subject of subjects) {
        const reuse = await this.approvalResolution.checkReuse(input.sessionId, 'tool', subject);
        if (reuse.canReuse && reuse.decision?.startsWith('approve')) {
          return { allowed: true, requiresApproval: false, resolvedPath };
        }
      }
      // Skip generic tool-level approval reuse for computer_use: app-specific
      // subjects are generated above, and a blanket "computer_use" allow must
      // not bypass per-app approval checks.
      if (input.toolName !== 'computer_use' && !subjects.includes(input.toolName)) {
        const toolReuse = await this.approvalResolution.checkReuse(
          input.sessionId,
          'tool',
          input.toolName,
        );
        if (toolReuse.canReuse && toolReuse.decision?.startsWith('approve')) {
          return { allowed: true, requiresApproval: false, resolvedPath };
        }
      }
    }

    // 5.5 Computer Use focus/foreground fallback. Approval reuse and explicit
    // denies have already returned above; global bypass also returns earlier.
    // This adds a focus-specific approval decision for known physical routes
    // without weakening the normal high-risk Computer Use gate.
    if (
      input.toolName === 'computer_use' &&
      (input.policyScope.computerUseFocusFallbackPolicy ?? 'allow') === 'require_approval' &&
      isComputerUseFocusFallbackAction(input.args)
    ) {
      return {
        allowed: false,
        requiresApproval: true,
        approvalKind: 'computer_use_action',
        reason: focusFallbackApprovalReason(resolveComputerUseActionEffects(input.args).effects),
        resolvedPath,
      };
    }

    // 5.6 Approval-gated `force` override: it deliberately skips the
    // user-activity guard, so it is approved explicitly even when
    // focus_fallback_policy=allow. Explicit denies, tool visibility and
    // approval reuse already returned above.
    if (input.toolName === 'computer_use' && isComputerUseForceOverride(input.args)) {
      return {
        allowed: false,
        requiresApproval: true,
        approvalKind: 'computer_use_action',
        reason: FORCE_OVERRIDE_APPROVAL_REASON,
        resolvedPath,
      };
    }

    // 6. Default based on capability AND policy mode
    if (this.mode === 'safe') {
      // Safe: all non-readOnly tools require approval (ignore approvalDefault: 'none')
      if (!input.capability.readOnly) {
        return {
          allowed: false,
          requiresApproval: true,
          approvalKind: input.capability.usesComputerUse ? 'computer_use_action' : 'tool',
          resolvedPath,
        };
      }
    } else if (this.mode === 'balanced') {
      // Balanced: honor approvalDefault (current behavior)
      if (input.capability.approvalDefault === 'high_risk') {
        return {
          allowed: false,
          requiresApproval: true,
          approvalKind: input.capability.usesComputerUse ? 'computer_use_action' : 'tool',
          resolvedPath,
        };
      }

      if (input.capability.approvalDefault === 'mutating' && !input.capability.readOnly) {
        return {
          allowed: false,
          requiresApproval: true,
          approvalKind: 'tool',
          resolvedPath,
        };
      }
    }
    // Permissive: skip mutating/high_risk checks (path access already handled in step 4)

    return { allowed: true, requiresApproval: false, resolvedPath };
  }

  // ── evaluateShellCommand ────────────────────────────────────────────────

  async evaluateShellCommand(input: ShellPolicyInput): Promise<ShellPolicyDecision> {
    return this.shellExecution.evaluate(input);
  }

  // ── evaluatePathAccess ──────────────────────────────────────────────────

  evaluatePathAccess(input: PathPolicyInput): PathPolicyDecision {
    return this.pathAccess.check(input);
  }

  // ── inheritScope ────────────────────────────────────────────────────────

  inheritScope(parent: AgentPolicyScope, child: ChildAgentPolicyRequest): AgentPolicyScope {
    return this.agentInheritance.deriveChildScope(parent, child);
  }

  // ── recordApprovalDecision ─────────────────────────────────────────────

  async recordApprovalDecision(input: ApprovalDecisionRecord): Promise<void> {
    await this.approvalResolution.recordDecision(input);
  }
}

function extractPathArgument(args: unknown): string | undefined {
  return extractPathArg(args);
}

/**
 * Subject a stored approval is keyed by — identical to what the reuse lookup in
 * {@link PolicyCenterImpl.evaluateToolCall} builds, so an approval is bound to
 * the arguments it actually covered and cannot be replayed for a different call.
 */
export function toolApprovalSubject(toolName: string, args: unknown): string {
  return approvalSubject(toolName, args);
}

function approvalSubjects(toolName: string, args: unknown): string[] {
  if (toolName === 'computer_use' && args && typeof args === 'object') {
    const record = args as Record<string, unknown>;
    if (
      typeof record.action === 'string' &&
      ['open_app', 'focus_app', 'close_app'].includes(record.action) &&
      typeof record.target === 'string' &&
      record.target.trim()
    ) {
      return computerUseApprovalSubjectCandidates(
        record.action,
        record.target,
        computerUseDeviceKey(record),
      );
    }
  }

  return [approvalSubject(toolName, args)];
}

function approvalSubject(toolName: string, args: unknown): string {
  if (toolName === 'computer_use' && args && typeof args === 'object') {
    const record = args as Record<string, unknown>;
    if (
      typeof record.action === 'string' &&
      ['open_app', 'focus_app', 'close_app'].includes(record.action) &&
      typeof record.target === 'string' &&
      record.target.trim()
    ) {
      return computerUseApprovalSubject(record.action, record.target, computerUseDeviceKey(record));
    }
  }

  const pathArg = extractPathArgument(args);
  if (pathArg) return `${toolName} ${pathArg}`;
  return `${toolName} ${JSON.stringify(args ?? {})}`;
}

/** Approval subjects are device-scoped so an approval cannot leak across machines. */
function computerUseDeviceKey(record: Record<string, unknown>): string | undefined {
  if (typeof record.device === 'string' && record.device.trim()) return record.device.trim();
  if (typeof record.platform === 'string' && record.platform.trim()) {
    return `platform:${record.platform.trim()}`;
  }
  return undefined;
}

function pathApprovalSubject(toolName: string, path: string): string {
  return `${toolName}:${path}`;
}

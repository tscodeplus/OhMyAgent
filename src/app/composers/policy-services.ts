import type { AppConfig } from '../types.js';
import type { openDatabase } from '../../memory/db.js';
import { ApprovalPolicyRepository } from '../../memory/repositories/approval-policy-repository.js';
import { SQLiteApprovalGate } from '../../tools/approval-gate.js';
import { ReplyApprovalRegistry } from '../../../extensions/channel-feishu/render/reply-approval-registry.js';
import type { PathAccessPolicyConfig } from '../../policy/path-policy.js';
import { PathAccessPolicyImpl } from '../../policy/path-policy.js';
import { ShellExecutionPolicyImpl } from '../../policy/shell/evaluator.js';
import { ToolVisibilityPolicyImpl } from '../../policy/tool-visibility.js';
import { ApprovalResolutionPolicyImpl } from '../../policy/approval/resolution.js';
import { AgentInheritancePolicyImpl } from '../../policy/inheritance/scope-merge.js';
import { PolicyCenterImpl } from '../../policy/policy-center.js';
import { getAgentHome } from '../../shared/agent-home.js';
import { configEventBus } from '../config-event-bus.js';
import { resolveArtifactRoots } from '../../policy/artifact-roots.js';

export interface PolicyServices {
  policyRepository: ApprovalPolicyRepository;
  approvalGate: SQLiteApprovalGate;
  replyApprovalRegistry: ReplyApprovalRegistry;
  pathPolicy: PathAccessPolicyImpl;
  approvalResolution: ApprovalResolutionPolicyImpl;
  policyCenter: PolicyCenterImpl;
}

/**
 * Effective shell exec mode, honoring the global policy mode.
 *
 * Shell commands bypass the tool-level gate entirely (policy-center delegates
 * them to the shell execution policy), so `policy.mode: safe` would otherwise
 * never constrain shell commands. When the global policy mode is `safe`, a
 * `trusted` shell exec mode is downgraded to `safe` — a safe global policy
 * must not be silently bypassed by trusted shell auto-approval (e.g. `rm`
 * classifies as `unknown` and trusted mode approves unknown programs).
 */
export function effectiveShellExecMode(
  policyMode: string | undefined,
  execMode: 'safe' | 'balanced' | 'trusted',
): 'safe' | 'balanced' | 'trusted' {
  if (policyMode === 'safe' && execMode === 'trusted') return 'safe';
  return execMode;
}

/**
 * Path-policy config for a given config snapshot, including the artifact roots.
 *
 * Exported so a test can build the *same* policy the gateway builds and assert
 * that every artifact root is readable — the check that would have caught the
 * offload root never being injected.
 */
export function buildPathPolicyConfig(config: AppConfig): PathAccessPolicyConfig {
  const roots = resolveArtifactRoots(config);
  const root = (id: 'offload' | 'media-cache') => roots.find((r) => r.id === id)?.path;
  return {
    readRoots: config.policy?.path?.readRoots ?? config.tools.fileRead.allowedRoots,
    writeRoots: config.policy?.path?.writeRoots ?? [],
    deniedPatterns: config.policy?.path?.deniedPatterns ?? config.tools.fileRead.deniedPatterns,
    // cwd: readable only (launch dir is not a write boundary). agentHome: the
    // explicit read+write root, from OHMYAGENT_HOME — see src/shared/agent-home.ts.
    autoInjectCwd: true,
    agentHome: getAgentHome(),
    autoInjectMediaCache: root('media-cache'),
    autoInjectOffloadRoot: root('offload'),
  };
}

export function createPolicyServices(
  config: AppConfig,
  db: ReturnType<typeof openDatabase>,
): PolicyServices {
  const policyRepository = new ApprovalPolicyRepository(db);
  const approvalGate = new SQLiteApprovalGate(policyRepository, {
    execMode: effectiveShellExecMode(config.policy?.mode, config.tools.shellExecMode),
    shellAllowlist: config.tools.shellAllowlist,
    fileReadAllowedRoots: config.tools.fileRead.allowedRoots,
    shellApprovalMode: config.tools.shellApprovalMode,
    shellApprovalWhitelist: config.tools.shellApprovalWhitelist,
  });

  const seedAllowlist =
    (config.tools.shellAllowlist?.length ?? 0) > 0
      ? config.tools.shellAllowlist
      : config.tools.shellApprovalWhitelist;
  approvalGate.createWhitelistPolicies(seedAllowlist);

  const replyApprovalRegistry = new ReplyApprovalRegistry();
  const pathPolicy = new PathAccessPolicyImpl(buildPathPolicyConfig(config));

  const shellPolicy = new ShellExecutionPolicyImpl({ approvalGate });
  const toolVisibility = new ToolVisibilityPolicyImpl();
  const approvalResolution = new ApprovalResolutionPolicyImpl({ approvalGate });
  // `orchestrator.inherit_approvals` / `inherit_app_approvals` were saved and
  // displayed but never read: the derivation copied the parent's remembered
  // approvals unconditionally. Wired here (tighten-only; the defaults keep the
  // old behaviour) and updated on reload so a save applies to the next spawn.
  const inheritanceOptions = (c: AppConfig) => ({
    inheritSessionApprovals: c.orchestrator?.inheritApprovals ?? true,
    inheritAppApprovals: c.orchestrator?.inheritAppApprovals ?? true,
  });
  const agentInheritance = new AgentInheritancePolicyImpl(inheritanceOptions(config));

  const policyCenter = new PolicyCenterImpl({
    mode: config.policy?.mode ?? 'balanced',
    toolVisibility,
    pathAccess: pathPolicy,
    shellExecution: shellPolicy,
    approvalResolution,
    agentInheritance,
  });

  // Register config-reload handlers for approval gate and path policy
  configEventBus.onReload((c) => {
    policyCenter.updateMode(c.policy?.mode ?? 'balanced');
    approvalGate.updateConfig({
      execMode: effectiveShellExecMode(c.policy?.mode, c.tools.shellExecMode),
      shellAllowlist: c.tools.shellAllowlist,
      fileReadAllowedRoots: c.tools.fileRead.allowedRoots,
      shellApprovalMode: c.tools.shellApprovalMode,
      shellApprovalWhitelist: c.tools.shellApprovalWhitelist,
    });
    approvalGate.createWhitelistPolicies(
      (c.tools.shellAllowlist?.length ?? 0) > 0
        ? c.tools.shellAllowlist
        : c.tools.shellApprovalWhitelist,
    );
  });
  configEventBus.onReload((c) => {
    pathPolicy.updateConfig(buildPathPolicyConfig(c));
  });
  configEventBus.onReload((c) => {
    agentInheritance.updateConfig(inheritanceOptions(c));
  });

  return {
    policyRepository,
    approvalGate,
    replyApprovalRegistry,
    pathPolicy,
    approvalResolution,
    policyCenter,
  };
}

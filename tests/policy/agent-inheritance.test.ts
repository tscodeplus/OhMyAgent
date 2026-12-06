/**
 * `orchestrator.inherit_approvals` / `inherit_app_approvals`, wired.
 *
 * Both switches existed in `config.yaml` and in the 编排 settings block and were
 * read by nothing: `deriveChildScope()` copied the parent's remembered approvals
 * unconditionally. Turning one off must only ever REMOVE approvals from a child
 * scope (the child asks again) — it can never grant anything the parent did not
 * have, so the switch is tighten-only and the default (`true`) reproduces the
 * previous behaviour exactly.
 */

import { describe, it, expect } from 'vitest';
import { AgentInheritancePolicyImpl } from '../../src/policy/inheritance/scope-merge.js';
import type { AgentPolicyScope, ChildAgentPolicyRequest } from '../../src/policy/types.js';

function parentScope(): AgentPolicyScope {
  return {
    toolsProfile: 'standard',
    readRoots: ['/data'],
    writeRoots: [],
    deniedPatterns: [],
    shellExecMode: 'balanced',
    sessionApprovals: ['shell:install'],
    appApprovals: ['app:deploy'],
    readOnly: false,
    computerUseEnabled: false,
    policyMode: 'balanced',
  };
}

const childRequest: ChildAgentPolicyRequest = { requestedReadOnly: false };

describe('AgentInheritancePolicyImpl approval inheritance', () => {
  it('copies both approval lists by default (unchanged behaviour)', () => {
    const policy = new AgentInheritancePolicyImpl();
    const scope = policy.deriveChildScope(parentScope(), childRequest);
    expect(scope.sessionApprovals).toEqual(['shell:install']);
    expect(scope.appApprovals).toEqual(['app:deploy']);
  });

  it('drops the session approvals when inherit_approvals is off', () => {
    const policy = new AgentInheritancePolicyImpl({ inheritSessionApprovals: false });
    const scope = policy.deriveChildScope(parentScope(), childRequest);
    expect(scope.sessionApprovals).toEqual([]);
    // The other list is governed by its own switch.
    expect(scope.appApprovals).toEqual(['app:deploy']);
  });

  it('drops the app approvals when inherit_app_approvals is off', () => {
    const policy = new AgentInheritancePolicyImpl({ inheritAppApprovals: false });
    const scope = policy.deriveChildScope(parentScope(), childRequest);
    expect(scope.appApprovals).toEqual([]);
    expect(scope.sessionApprovals).toEqual(['shell:install']);
  });

  it('applies a hot reload to the next derivation', () => {
    const policy = new AgentInheritancePolicyImpl();
    expect(policy.deriveChildScope(parentScope(), childRequest).sessionApprovals).toEqual([
      'shell:install',
    ]);

    policy.updateConfig({ inheritSessionApprovals: false, inheritAppApprovals: false });
    const tightened = policy.deriveChildScope(parentScope(), childRequest);
    expect(tightened.sessionApprovals).toEqual([]);
    expect(tightened.appApprovals).toEqual([]);

    policy.updateConfig({ inheritSessionApprovals: true, inheritAppApprovals: true });
    expect(policy.deriveChildScope(parentScope(), childRequest).appApprovals).toEqual([
      'app:deploy',
    ]);
  });

  it('never widens the rest of the child scope', () => {
    // Guard-rail for the switch's neighbours: the derivation stays an
    // intersection/tightening, and computer use is denied to children outright.
    const policy = new AgentInheritancePolicyImpl({
      inheritSessionApprovals: false,
      inheritAppApprovals: false,
    });
    const scope = policy.deriveChildScope(parentScope(), {
      requestedToolsProfile: 'full',
      requestedReadRoots: ['/data', '/etc'],
      requestedComputerUse: true,
    });
    expect(scope.toolsProfile).toBe('standard');
    expect(scope.readRoots).toEqual(['/data']);
    expect(scope.computerUseEnabled).toBe(false);
  });
});

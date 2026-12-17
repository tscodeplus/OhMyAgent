import { i18n } from '../../src/i18n/index.js';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { handleCommand } from '../../src/commands/command-handler.js';
import type { CommandDeps } from '../../src/commands/command-handler.js';

function makeDeps(overrides?: Partial<CommandDeps>): CommandDeps {
  return {
    agentService: {
      abort: vi.fn(),
      isRunning: vi.fn(() => true),
      reset: vi.fn(() => true),
      destroyRuntime: vi.fn(() => true),
      rejectPendingApprovals: vi.fn(() => 0),
      resolveFirstPendingApproval: vi.fn(() => false),
      resolveAllPendingApprovals: vi.fn(() => 0),
      rejectPendingQuestions: vi.fn(() => 0),
      resolveUserQuestion: vi.fn(() => false),
      resolveFirstPendingQuestion: vi.fn(() => false),
      steer: vi.fn(() => true),
      followUp: vi.fn(
        async (_sessionId: string, _message: string, _replyToMessageId?: string) => true,
      ),
      swapCard: vi.fn(async () => true),
      onNextAgentEnd: vi.fn(),
      setSessionAgentId: vi.fn(),
    },
    skillRegistry: {
      getSkills: vi.fn(() => [
        { manifest: { id: 'researcher', name: 'Researcher', description: 'Research assistant' } },
        {
          manifest: { id: 'android-operator', name: 'Android Operator', description: 'ADB helper' },
        },
      ]),
      reload: vi.fn(async () => 2),
    },
    ...overrides,
  };
}

describe('handleCommand (shared)', () => {
  let deps: ReturnType<typeof makeDeps>;

  beforeEach(() => {
    vi.clearAllMocks();
    deps = makeDeps();
  });

  // ── Non-command messages ──

  it('returns null for non-command messages', async () => {
    expect(await handleCommand('Hello', 's1', deps)).toBeNull();
    expect(await handleCommand('', 's1', deps)).toBeNull();
  });

  it('returns null for unknown slash commands', async () => {
    expect(await handleCommand('/bogus', 's1', deps)).toBeNull();
    expect(await handleCommand('/unknown', 's1', deps)).toBeNull();
  });

  it('no longer treats /bot as a command', async () => {
    // §18: one bot per channel, so there is nothing to switch. The message falls
    // through to the agent, whose worker tools handle stop/status/rerun.
    expect(await handleCommand('/bot list', 's1', deps)).toBeNull();
  });

  it('treats commands case-insensitively', async () => {
    const result = await handleCommand('/CLEAR', 's1', deps);
    expect(result).not.toBeNull();
    expect(result!.reply).toBe(i18n.t('commands:clear.cleared'));
  });

  it('strips the Telegram group mention from the command token', async () => {
    // Telegram delivers group commands as `/stop@my_bot`, mention included in the
    // token. Recognising it here means every command works in a group, not just
    // the ones with a channel-specific special case.
    const result = await handleCommand('/stop@my_agent_bot', 's1', deps);
    expect(result).not.toBeNull();
    expect(result!.reply).toBe(i18n.t('commands:stop.stopped'));
  });

  it('handles leading/trailing whitespace', async () => {
    const result = await handleCommand('  /stop  ', 's1', deps);
    expect(result).not.toBeNull();
    expect(result!.reply).toBe(i18n.t('commands:stop.stopped'));
  });

  // ── /stop ──

  it('/stop aborts and replies when running', async () => {
    const result = await handleCommand('/stop', 's1', deps);
    expect(deps.agentService.isRunning).toHaveBeenCalledWith('s1');
    expect(deps.agentService.abort).toHaveBeenCalledWith('s1');
    expect(result!.reply).toBe(i18n.t('commands:stop.stopped'));
  });

  it('/stop replies when not running', async () => {
    deps = makeDeps({
      agentService: { ...makeDeps().agentService, isRunning: vi.fn(() => false) },
    });
    const result = await handleCommand('/stop', 's1', deps);
    expect(deps.agentService.abort).not.toHaveBeenCalled();
    expect(result!.reply).toBe(i18n.t('commands:stop.noTask'));
  });

  it('/stop rejects pending approvals and reports count', async () => {
    deps = makeDeps({
      agentService: { ...makeDeps().agentService, rejectPendingApprovals: vi.fn(() => 3) },
    });
    const result = await handleCommand('/stop', 's1', deps);
    expect(deps.agentService.rejectPendingApprovals).toHaveBeenCalledWith('s1');
    expect(deps.agentService.abort).toHaveBeenCalledWith('s1');
    expect(result!.reply).toBe(i18n.t('commands:stop.stoppedWithApprovals', { count: 3 }));
  });

  it('/stop rejects approvals even when not streaming', async () => {
    deps = makeDeps({
      agentService: {
        ...makeDeps().agentService,
        isRunning: vi.fn(() => false),
        rejectPendingApprovals: vi.fn(() => 2),
      },
    });
    const result = await handleCommand('/stop', 's1', deps);
    expect(result!.reply).toBe(i18n.t('commands:stop.stoppedWithApprovals', { count: 2 }));
  });

  // ── /clear ──

  it('/clear resets and replies', async () => {
    const result = await handleCommand('/clear', 's1', deps);
    expect(deps.agentService.reset).toHaveBeenCalledWith('s1');
    expect(result!.reply).toBe(i18n.t('commands:clear.cleared'));
  });

  it('/clear aborts first if running, then resets', async () => {
    const result = await handleCommand('/clear', 's1', deps);
    expect(deps.agentService.abort).toHaveBeenCalledWith('s1');
    expect(deps.agentService.reset).toHaveBeenCalledWith('s1');
    expect(result!.reply).toBe(i18n.t('commands:clear.cleared'));
  });

  it('/clear reports when no active session', async () => {
    deps = makeDeps({ agentService: { ...makeDeps().agentService, reset: vi.fn(() => false) } });
    const result = await handleCommand('/clear', 's1', deps);
    expect(result!.reply).toBe(i18n.t('commands:clear.noSession'));
  });

  // ── /new ──

  it('/new destroys runtime and replies', async () => {
    const result = await handleCommand('/new', 's1', deps);
    expect(deps.agentService.destroyRuntime).toHaveBeenCalledWith('s1');
    expect(result!.reply).toBe(i18n.t('commands:new.created'));
  });

  it('/new aborts first if running, then destroys runtime', async () => {
    const result = await handleCommand('/new', 's1', deps);
    expect(deps.agentService.abort).toHaveBeenCalledWith('s1');
    expect(deps.agentService.destroyRuntime).toHaveBeenCalledWith('s1');
  });

  // ── /new <title> and /rename (conversation rotation) ──

  it('/new forwards the title to the conversation store and names it in the reply', async () => {
    const conversations = {
      start: vi.fn(() => ({ id: 's1~2', slot: 's1', generation: 2, title: '公众号文案' })),
      rename: vi.fn(() => null),
    };
    const result = await handleCommand(
      '/new 公众号文案',
      's1',
      { ...deps, conversations },
      undefined,
      'oc_chat',
    );
    // The chat handle travels with the call: the new transcript records it so the
    // inbox header can show the transport id instead of the session id.
    expect(conversations.start).toHaveBeenCalledWith('s1', {
      title: '公众号文案',
      externalChatId: 'oc_chat',
    });
    expect(result!.reply).toBe(i18n.t('commands:new.createdWithTitle', { title: '公众号文案' }));
  });

  it('/new without a title falls back to the plain reply', async () => {
    const conversations = {
      start: vi.fn(() => ({ id: 's1~2', slot: 's1', generation: 2, title: null })),
      rename: vi.fn(() => null),
    };
    const result = await handleCommand('/new', 's1', { ...deps, conversations });
    expect(result!.reply).toBe(i18n.t('commands:new.created'));
  });

  it('/new keeps the pre-split behaviour when no conversation store is wired', async () => {
    const result = await handleCommand('/new', 's1', deps);
    // Non-IM channels (WebUI) must not invent a session id nobody can open.
    expect(result!.reply).toBe(i18n.t('commands:new.created'));
    expect(deps.agentService.destroyRuntime).toHaveBeenCalledWith('s1');
  });

  it('/rename retitles the current conversation', async () => {
    const conversations = {
      start: vi.fn(),
      rename: vi.fn(() => '新标题'),
    };
    const result = await handleCommand('/rename 新标题', 's1', { ...deps, conversations });
    expect(conversations.rename).toHaveBeenCalledWith('s1', '新标题');
    expect(result!.reply).toBe(i18n.t('commands:rename.renamed', { title: '新标题' }));
  });

  it('/rename without a usable title prints the usage hint', async () => {
    const conversations = { start: vi.fn(), rename: vi.fn(() => null) };
    const result = await handleCommand('/rename', 's1', { ...deps, conversations });
    expect(result!.reply).toBe(i18n.t('commands:rename.usage'));
  });

  // ── /skill ──

  it('/skill without args lists available skills', async () => {
    const result = await handleCommand('/skill', 's1', deps);
    expect(result!.reply).toContain(i18n.t('commands:skill.list', { list: '' }));
    expect(result!.reply).toContain('$researcher');
    expect(result!.reply).toContain('$android-operator');
  });

  it('/skill with no loaded skills', async () => {
    deps = makeDeps({
      skillRegistry: { getSkills: vi.fn(() => []), reload: vi.fn(async () => 0) },
    });
    const result = await handleCommand('/skill', 's1', deps);
    expect(result!.reply).toBe(i18n.t('commands:skill.noSkills'));
  });

  it('/skill reports when registry is absent', async () => {
    deps = makeDeps({ skillRegistry: undefined });
    const result = await handleCommand('/skill', 's1', deps);
    expect(result!.reply).toBe(i18n.t('commands:skill.notEnabled'));
  });

  it('/skill with valid name shows usage', async () => {
    const result = await handleCommand('/skill researcher', 's1', deps);
    expect(result!.reply).toContain('$researcher');
    expect(result!.reply).toContain('Researcher');
  });

  it('/skills is an alias for /skill', async () => {
    const result = await handleCommand('/skills', 's1', deps);
    expect(result!.reply).toContain(i18n.t('commands:skill.list', { list: '' }));
    expect(result!.reply).toContain('$researcher');
  });

  it('/skill with invalid name shows error', async () => {
    const result = await handleCommand('/skill nonexistent', 's1', deps);
    expect(result!.reply).toContain(i18n.t('commands:skill.notFound', { name: 'nonexistent' }));
    expect(result!.reply).toContain('/skill');
  });

  it('/skills reload triggers reload and reports count', async () => {
    const result = await handleCommand('/skills reload', 's1', deps);
    expect(deps.skillRegistry!.reload).toHaveBeenCalledOnce();
    expect(result!.reply).toBe(i18n.t('commands:skill.reloaded', { count: 2 }));
  });

  it('/skills reload reports error on failure', async () => {
    deps = makeDeps({
      skillRegistry: {
        getSkills: vi.fn(() => []),
        reload: vi.fn(async () => {
          throw new Error('disk full');
        }),
      },
    });
    const result = await handleCommand('/skills reload', 's1', deps);
    expect(result!.reply).toBe(i18n.t('commands:skill.reloadFailed', { error: 'disk full' }));
  });

  it('/skills reload reports when registry is absent', async () => {
    deps = makeDeps({ skillRegistry: undefined });
    const result = await handleCommand('/skills reload', 's1', deps);
    expect(result!.reply).toBe(i18n.t('commands:skill.notEnabled'));
  });

  // ── /help removed ──

  it('/help is not a recognized command (passes through)', async () => {
    expect(await handleCommand('/help', 's1', deps)).toBeNull();
  });

  // ── /steer ──

  it('/steer without args returns empty result', async () => {
    const result = await handleCommand('/steer', 's1', deps);
    expect(result!.reply).toBeUndefined();
  });

  it('/steer queues steering message when agent is running', async () => {
    const result = await handleCommand('/steer use Docker instead', 's1', deps);
    expect(deps.agentService.isRunning).toHaveBeenCalledWith('s1');
    expect(deps.agentService.steer).toHaveBeenCalledWith('s1', 'use Docker instead');
    expect(result!.steered).toBe(true);
  });

  it('/steer falls through to agent execution when not running', async () => {
    deps = makeDeps({
      agentService: { ...makeDeps().agentService, isRunning: vi.fn(() => false) },
    });
    const result = await handleCommand('/steer use Docker', 's1', deps);
    expect(deps.agentService.steer).not.toHaveBeenCalled();
    expect(result!.forwardText).toBe('use Docker');
  });

  // ── /btw ──

  it('/btw without args returns empty result', async () => {
    const result = await handleCommand('/btw', 's1', deps);
    expect(result!.reply).toBeUndefined();
  });

  it('/btw queues followUp message', async () => {
    const result = await handleCommand('/btw what is the weather?', 's1', deps);
    expect(deps.agentService.followUp).toHaveBeenCalledWith(
      's1',
      'what is the weather?',
      undefined,
    );
    expect(result!.reply).toBeUndefined();
  });

  // ── /queue ──

  it('/queue without args returns empty result', async () => {
    const result = await handleCommand('/queue', 's1', deps);
    expect(result!.reply).toBeUndefined();
    expect(result!.forwardText).toBeUndefined();
  });

  it('/queue returns forwardText to start a new agent turn', async () => {
    const result = await handleCommand('/queue what is the weather?', 's1', deps);
    expect(result!.forwardText).toBe('what is the weather?');
    expect(result!.reply).toBeUndefined();
  });

  it('/queue bypasses steer even when agent is running', async () => {
    // /queue always forwards — it never steers
    const result = await handleCommand('/queue do this now', 's1', deps);
    expect(deps.agentService.steer).not.toHaveBeenCalled();
    expect(result!.forwardText).toBe('do this now');
  });

  // ── /permission admin gate ──

  it('/permission mode switch works for an admin operator', async () => {
    const adminDeps = makeDeps({
      configPath: '/tmp/oma-test-config.yaml',
      triggerConfigReload: vi.fn(),
      isAdmin: ({ senderId }) => senderId === 'ou_admin',
    });
    // Read-only display path is admin-gated too; exercise the switch.
    const result = await handleCommand('/permission bypass', 's1', adminDeps, undefined, 'oc_1', {
      senderId: 'ou_admin',
      chatType: 'p2p',
    });
    // Config file may or may not be writable in the test env — the gate
    // must have let the admin through either way (never an auth rejection).
    expect(result!.reply).toBeDefined();
    expect(result!.reply).not.toContain(i18n.t('commands:permission.notAuthorized'));
  });

  it('/permission is rejected for a non-admin operator', async () => {
    const adminDeps = makeDeps({
      configPath: '/tmp/oma-test-config.yaml',
      triggerConfigReload: vi.fn(),
      isAdmin: ({ senderId }) => senderId === 'ou_admin',
    });

    const result = await handleCommand('/permission bypass', 's1', adminDeps, undefined, 'oc_1', {
      senderId: 'ou_member',
      chatType: 'group',
    });

    expect(result!.reply).toContain(i18n.t('commands:permission.notAuthorized'));
  });

  it('/permission keeps legacy behavior when no operator context is provided', async () => {
    const adminDeps = makeDeps({
      configPath: '/tmp/oma-test-config.yaml',
      triggerConfigReload: vi.fn(),
      isAdmin: ({ senderId }) => senderId === 'ou_admin',
    });

    // WebUI-style call: no operator context — the gate does not apply.
    const result = await handleCommand('/permission bypass', 's1', adminDeps);
    expect(result!.reply).not.toContain(i18n.t('commands:permission.notAuthorized'));
  });

  it('/permission is rejected in groups when no admin whitelist is configured', async () => {
    // allowedUsers empty → admin determination falls back to p2p-only.
    const adminDeps = makeDeps({
      configPath: '/tmp/oma-test-config.yaml',
      triggerConfigReload: vi.fn(),
      isAdmin: ({ chatType }) => chatType === 'p2p',
    });

    const result = await handleCommand('/permission bypass', 's1', adminDeps, undefined, 'oc_1', {
      senderId: 'ou_member',
      chatType: 'group',
    });

    expect(result!.reply).toContain(i18n.t('commands:permission.notAuthorized'));
  });

  it('/permission works in p2p when no admin whitelist is configured', async () => {
    const adminDeps = makeDeps({
      configPath: '/tmp/oma-test-config.yaml',
      triggerConfigReload: vi.fn(),
      isAdmin: ({ chatType }) => chatType === 'p2p',
    });

    // Should NOT be gated (p2p single operator) — reply is a write error at most.
    const result = await handleCommand('/permission bypass', 's1', adminDeps, undefined, 'oc_1', {
      senderId: 'ou_owner',
      chatType: 'p2p',
    });

    expect(result!.reply).not.toContain(i18n.t('commands:permission.notAuthorized'));
  });
});

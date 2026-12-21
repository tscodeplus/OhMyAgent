import { describe, it, expect, vi } from 'vitest';
import { SSHComputerUseProvider } from '../../src/computer-use/providers/ssh-provider.js';
import {
  runSwiftAx,
  runSwiftAxOnce,
  SWIFT_AX_TOOL_SOURCE,
} from '../../src/computer-use/ssh-actions-darwin.js';
import type { ComputerUseSSHSettings } from '../../src/computer-use/settings.js';
import type { Ctx, Lease, UIElement } from '../../src/computer-use/types.js';

// ---------------------------------------------------------------------------
// Helpers (mirror of ssh-provider.test.ts)
// ---------------------------------------------------------------------------

const BASE_SSH: ComputerUseSSHSettings = {
  host: 'test-host',
  user: 'test-user',
  keyPath: '/tmp/test-key',
  port: 22,
  jumpHost: '',
  display: ':0',
  hostKeyChecking: 'accept-new',
  knownHostsPath: '',
};

const DEFAULT_CTX: Ctx = { sessionPath: '/test', agentId: 'test-agent' };

type MockExecResponse =
  | { stdout: string; stderr: string; exitCode: number }
  | ((cmd: string) => { stdout: string; stderr: string; exitCode: number });

/** Extract the helper op lines from a resident-helper request command. */
function axOpsFromCommand(cmd: string): string[] {
  const m = /printf '%s\\n' '(.*)' >> /.exec(cmd);
  if (!m) return [];
  try {
    const req = JSON.parse(m[1]) as { ops?: Array<{ line?: string }> };
    return (req.ops ?? []).map((op) => op.line ?? '');
  } catch {
    return [];
  }
}

/** Batch-shaped helper response for the given per-op results. */
function axBatch(results: Array<Record<string, unknown>>): string {
  return JSON.stringify({ id: 1, results });
}

function createMockSSHPool(responses: Record<string, MockExecResponse>) {
  const execFn = vi.fn().mockImplementation(async (cmd: string) => {
    // The resident helper's start command is not an action: answer with the
    // ready handshake unless a test overrides it explicitly.
    if (cmd.includes('--server')) return { stdout: '{"ready":true}', stderr: '', exitCode: 0 };
    for (const [pattern, response] of Object.entries(responses)) {
      if (cmd.includes(pattern)) {
        return typeof response === 'function' ? response(cmd) : response;
      }
    }
    return { stdout: '', stderr: '', exitCode: 0 };
  });

  return {
    exec: execFn,
    healthCheck: vi.fn().mockResolvedValue({
      reachable: true,
      deps: { xdotool: true, scrot: true },
    }),
    destroy: vi.fn(),
  };
}

function createProvider(options?: {
  responses?: Record<string, MockExecResponse>;
  ssh?: ComputerUseSSHSettings;
}) {
  const mockPool = createMockSSHPool(options?.responses ?? {});
  const provider = new SSHComputerUseProvider({
    sshPool: mockPool as any,
    ssh: options?.ssh ?? BASE_SSH,
  });

  return { provider, mockPool };
}

function makeLease(overrides?: Partial<Lease>): Lease {
  return {
    leaseId: 'test-lease-1',
    sessionPath: '/test',
    agentId: 'test-agent',
    providerId: 'ssh',
    appId: 'firefox',
    windowId: '0x12345678',
    createdAt: new Date().toISOString(),
    status: 'active',
    allowedActions: ['click_element', 'type_text', 'press_key', 'scroll', 'click_point', 'stop'],
    providerState: { pid: 12345, windowId: '0x12345678', display: ':0' },
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// macOS support
// ---------------------------------------------------------------------------

describe('SSHComputerUseProvider macOS support', () => {
  it('_detectRemoteOS returns darwin when uname -s outputs Darwin', async () => {
    const { provider, mockPool } = createProvider({
      responses: {
        'uname -s': { stdout: 'Darwin', stderr: '', exitCode: 0 },
      },
    });
    await provider.listApps(DEFAULT_CTX);
    const osascriptCalls = mockPool.exec.mock.calls.filter((call) => call[0].includes('osascript'));
    expect(osascriptCalls.length).toBeGreaterThan(0);
  });

  it('_detectRemoteOS returns linux when uname -s outputs Linux', async () => {
    const { provider, mockPool } = createProvider({
      responses: {
        'uname -s': { stdout: 'Linux', stderr: '', exitCode: 0 },
      },
    });
    await provider.listApps(DEFAULT_CTX);
    const osascriptCalls = mockPool.exec.mock.calls.filter((call) => call[0].includes('osascript'));
    expect(osascriptCalls).toHaveLength(0);
  });

  it('_detectRemoteOS returns linux when uname -s fails (error path)', async () => {
    const { provider, mockPool } = createProvider();
    mockPool.exec.mockRejectedValueOnce(new Error('SSH connection failed'));
    await provider.listApps(DEFAULT_CTX);
    const osascriptCalls = mockPool.exec.mock.calls.filter((call) => call[0].includes('osascript'));
    expect(osascriptCalls).toHaveLength(0);
  });

  it('performAction type_text on macOS neutralizes single-quote shell injection', async () => {
    // The degraded keystroke path first verifies/activates the leased app
    // (pid from the lease), then types. Sequence-aware frontmost: not
    // frontmost first, confirmed frontmost after the activation.
    let frontmostChecks = 0;
    const execFn = vi.fn().mockImplementation(async (cmd: string) => {
      if (cmd.includes('--server')) return { stdout: '{"ready":true}', stderr: '', exitCode: 0 };
      if (cmd.includes('uname -s')) return { stdout: 'Darwin', stderr: '', exitCode: 0 };
      if (cmd.includes('"frontmost"')) {
        frontmostChecks++;
        return {
          stdout: JSON.stringify({ pid: frontmostChecks >= 2 ? 12345 : 0 }),
          stderr: '',
          exitCode: 0,
        };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    });
    const provider = new SSHComputerUseProvider({
      sshPool: {
        exec: execFn,
        healthCheck: vi.fn().mockResolvedValue({
          reachable: true,
          deps: { xdotool: true, scrot: true },
        }),
        destroy: vi.fn(),
      } as any,
      ssh: BASE_SSH,
    });
    // Force remote OS detection to darwin.
    await provider.listApps(DEFAULT_CTX);
    const lease = makeLease();

    // Malicious text trying to break out of osascript -e '...' and run rm.
    const evil = `x'; rm -rf ~; echo '`;
    const result = await provider.performAction(DEFAULT_CTX, lease, {
      type: 'type_text',
      text: evil,
    });

    expect(result.ok).toBe(true);
    const calls = execFn.mock.calls.map((c) => c[0] as string);
    expect(
      calls.some((c) =>
        c.includes('set frontmost of (first process whose unix id is 12345) to true'),
      ),
    ).toBe(true);
    const cmd = calls[calls.length - 1];
    // The entire osascript script is wrapped in a single-quoted shell arg,
    // and every literal `'` in the user text is escaped as '\'' (close-quote,
    // escaped-quote, reopen-quote). The malicious `'` therefore cannot break
    // out of the quoting to start a new shell command.
    expect(cmd).toContain(
      `osascript -e 'tell application "System Events" to keystroke "x'\\''; rm -rf ~; echo '\\''"'`,
    );
    // Sanity: the dangerous quote was escaped, not left raw.
    expect(cmd).toContain(`'\\''`);
  });

  it('getAppState uses screencapture on macOS', async () => {
    const { provider, mockPool } = createProvider({
      responses: {
        'uname -s': { stdout: 'Darwin', stderr: '', exitCode: 0 },
        screencapture: { stdout: '', stderr: '', exitCode: 0 },
        'base64 -i': { stdout: 'iVBOR', stderr: '', exitCode: 0 },
        osascript: { stdout: 'Finder', stderr: '', exitCode: 0 },
      },
    });
    const lease = makeLease({ leaseId: 'test-lease-1' });
    await provider.getAppState(DEFAULT_CTX, lease);
    const screencaptureCall = mockPool.exec.mock.calls.find((call) =>
      call[0].includes('screencapture'),
    );
    expect(screencaptureCall).toBeDefined();
    expect(screencaptureCall![0]).toContain('screencapture -x -T0');
  });

  it('getAppState captures the leased app window via screencapture -l when the helper resolves a window id', async () => {
    const { provider, mockPool } = createProvider({
      responses: {
        'uname -s': { stdout: 'Darwin', stderr: '', exitCode: 0 },
        // The merged state request carries every op; answer the whole batch.
        '"frontmost"': {
          stdout: axBatch([
            { ok: true, pid: 12345, name: 'Finder' },
            { ok: true, elements: [] },
            { ok: true, width: 1440, height: 900, scale: 1 },
            { ok: true, name: 'Safari' },
            { ok: true, id: 42 },
          ]),
          stderr: '',
          exitCode: 0,
        },
        'screencapture -x -l': { stdout: 'iVBOR', stderr: '', exitCode: 0 },
      },
    });
    const lease = makeLease({ leaseId: 'test-lease-1' });
    const state = await provider.getAppState(DEFAULT_CTX, lease);
    const winCapture = mockPool.exec.mock.calls.find((call) =>
      call[0].includes('screencapture -x -l'),
    );
    expect(winCapture).toBeDefined();
    expect(winCapture![0]).toContain('screencapture -x -l 42');
    expect(state.screenshot).toBeDefined();
  });

  it('getAppState reports the real screen size and rescales Retina captures to points', async () => {
    const { provider, mockPool } = createProvider({
      responses: {
        'uname -s': { stdout: 'Darwin', stderr: '', exitCode: 0 },
        '"frontmost"': {
          stdout: axBatch([
            { ok: true, pid: 12345, name: 'Finder' },
            { ok: true, elements: [] },
            // Points, not pixels: screencapture on this display returns 2x.
            { ok: true, width: 1440, height: 900, scale: 2 },
            { ok: true, name: 'TextEdit' },
            { ok: true, id: 0 },
          ]),
          stderr: '',
          exitCode: 0,
        },
        screencapture: { stdout: 'iVBOR', stderr: '', exitCode: 0 },
      },
    });
    const lease = makeLease({ leaseId: 'test-lease-1' });
    const state = await provider.getAppState(DEFAULT_CTX, lease);
    expect(state.display).toMatchObject({ width: 1440, height: 900 });
    const capture = mockPool.exec.mock.calls.find((call) => call[0].includes('screencapture'));
    // sips -z takes height then width.
    expect(capture![0]).toContain('sips -z 900 1440');
  });

  it('getAppState flags the locked screen (frontmost = loginwindow) via notice', async () => {
    const { provider } = createProvider({
      responses: {
        'uname -s': { stdout: 'Darwin', stderr: '', exitCode: 0 },
        '"frontmost"': {
          stdout: axBatch([
            { ok: true, pid: 100, name: 'loginwindow' },
            { ok: true, elements: [] },
          ]),
          stderr: '',
          exitCode: 0,
        },
        screencapture: { stdout: 'iVBOR', stderr: '', exitCode: 0 },
      },
    });
    const lease = makeLease({ leaseId: 'test-lease-1', providerState: { display: ':0' } });
    const state = await provider.getAppState(DEFAULT_CTX, lease);
    expect(state.notice).toContain('loginwindow');
  });

  it("getAppState uses 'base64 -i' on macOS", async () => {
    const { provider, mockPool } = createProvider({
      responses: {
        'uname -s': { stdout: 'Darwin', stderr: '', exitCode: 0 },
        screencapture: { stdout: '', stderr: '', exitCode: 0 },
        'base64 -i': { stdout: 'iVBOR', stderr: '', exitCode: 0 },
        osascript: { stdout: 'Finder', stderr: '', exitCode: 0 },
      },
    });
    const lease = makeLease({ leaseId: 'test-lease-1' });
    await provider.getAppState(DEFAULT_CTX, lease);
    // The screenshot read-back uses `base64 -i` — the Swift tool's own
    // `base64 -d` writes must not be matched here.
    const base64Call = mockPool.exec.mock.calls.find((call) => call[0].includes('base64 -i'));
    expect(base64Call).toBeDefined();
    expect(base64Call![0]).toContain('base64 -i');
  });

  it('drag on macOS moves the real pointer through the helper after the foreground guard', async () => {
    const { provider, mockPool } = createProvider({
      responses: {
        'uname -s': { stdout: 'Darwin', stderr: '', exitCode: 0 },
        // The leased app is already frontmost and the user is idle.
        '"frontmost"': {
          stdout: axBatch([
            { ok: true, pid: 12345, name: 'TextEdit' },
            { ok: true, idleSeconds: 120 },
            { ok: true, elements: [] },
          ]),
          stderr: '',
          exitCode: 0,
        },
        '"drag"': { stdout: JSON.stringify({ ok: true }), stderr: '', exitCode: 0 },
      },
    });
    const lease = makeLease({ allowedActions: ['drag', 'stop'] });
    const result = await provider.performAction(DEFAULT_CTX, lease, {
      type: 'drag',
      fromX: 10,
      fromY: 20,
      x: 30,
      y: 40,
    });
    expect(result.ok).toBe(true);
    expect(result.mechanism).toBe('cgevent:drag');
    const dragCall = mockPool.exec.mock.calls.find((c) => String(c[0]).includes('"drag"'));
    expect(String(dragCall![0])).toContain('drag 10 20 30 40');
  });

  it('drag on macOS refuses while the user is actively using the computer', async () => {
    const { provider } = createProvider({
      responses: {
        'uname -s': { stdout: 'Darwin', stderr: '', exitCode: 0 },
        '"frontmost"': {
          stdout: axBatch([
            { ok: true, pid: 9999, name: 'Safari' },
            { ok: true, idleSeconds: 0.5 },
            { ok: true, elements: [] },
          ]),
          stderr: '',
          exitCode: 0,
        },
      },
    });
    const lease = makeLease({ allowedActions: ['drag', 'stop'] });
    const result = await provider.performAction(DEFAULT_CTX, lease, {
      type: 'drag',
      fromX: 10,
      fromY: 20,
      x: 30,
      y: 40,
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('actively using');
  });

  it('drag on macOS requires both endpoints', async () => {
    const { provider } = createProvider({
      responses: { 'uname -s': { stdout: 'Darwin', stderr: '', exitCode: 0 } },
    });
    const lease = makeLease({ allowedActions: ['drag', 'stop'] });
    const result = await provider.performAction(DEFAULT_CTX, lease, { type: 'drag', fromX: 1 });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('from_x/from_y');
  });

  it('performAction click_point on macOS generates osascript click at command', async () => {
    const { provider, mockPool } = createProvider({
      responses: {
        'uname -s': { stdout: 'Darwin', stderr: '', exitCode: 0 },
      },
    });
    const lease = makeLease();
    const result = await provider.performAction(DEFAULT_CTX, lease, {
      type: 'click_point',
      x: 500,
      y: 300,
    });
    expect(result.ok).toBe(true);
    const cmd = mockPool.exec.mock.lastCall?.[0];
    expect(cmd).toContain('osascript');
    expect(cmd).toContain('click at {500, 300}');
  });

  it('click_point with a lease pid hits-tests the AX tree instead of clicking (no cursor move)', async () => {
    const { provider, mockPool } = createProvider({
      responses: {
        'uname -s': { stdout: 'Darwin', stderr: '', exitCode: 0 },
        'hitpress ': { stdout: '{"ok":true}', stderr: '', exitCode: 0 },
      },
    });
    await provider.listApps(DEFAULT_CTX);
    const lease = makeLease();
    const result = await provider.performAction(DEFAULT_CTX, lease, {
      type: 'click_point',
      x: 500,
      y: 300,
    });
    expect(result.ok).toBe(true);
    const cmd = mockPool.exec.mock.lastCall?.[0] as string;
    expect(cmd).toContain('hitpress 12345 500 300');
    // The hit element must belong to the leased app (pid 12345) — never
    // press whatever the user has on top (enforced inside the Swift tool).
    expect(cmd).not.toContain('click at');
  });

  it('click_point maps hit-test API_DISABLED to a readable Accessibility error', async () => {
    const { provider, mockPool } = createProvider({
      responses: {
        'uname -s': { stdout: 'Darwin', stderr: '', exitCode: 0 },
        'hitpress ': {
          stdout: '{"ok":false,"error":"API_DISABLED"}',
          stderr: '',
          exitCode: 0,
        },
      },
    });
    await provider.listApps(DEFAULT_CTX);
    const lease = makeLease();
    const result = await provider.performAction(DEFAULT_CTX, lease, {
      type: 'click_point',
      x: 100,
      y: 100,
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('accessibility API is disabled');
    // Never degrade into a cursor-moving click when the API is disabled.
    expect(mockPool.exec.mock.calls.some((c) => (c[0] as string).includes('click at'))).toBe(false);
  });

  it('click_point degrades to the synthesized click when the hit element is foreign', async () => {
    const { provider, mockPool } = createProvider({
      responses: {
        'uname -s': { stdout: 'Darwin', stderr: '', exitCode: 0 },
        'hitpress ': {
          stdout: '{"ok":false,"error":"FOREIGN_ELEMENT"}',
          stderr: '',
          exitCode: 0,
        },
      },
    });
    await provider.listApps(DEFAULT_CTX);
    const lease = makeLease();
    const result = await provider.performAction(DEFAULT_CTX, lease, {
      type: 'click_point',
      x: 80,
      y: 90,
    });
    expect(result.ok).toBe(true);
    expect(mockPool.exec.mock.lastCall?.[0]).toContain('click at {80, 90}');
  });

  it('click_point coordinate fallback refuses while the user is active', async () => {
    const { provider, mockPool } = createProvider({
      responses: {
        'uname -s': { stdout: 'Darwin', stderr: '', exitCode: 0 },
        'hitpress ': {
          stdout: '{"ok":false,"error":"FOREIGN_ELEMENT"}',
          stderr: '',
          exitCode: 0,
        },
        '"frontmost"': {
          stdout: axBatch([
            { ok: true, pid: 7777, name: 'Safari' },
            { ok: true, idleSeconds: 0.5 },
          ]),
          stderr: '',
          exitCode: 0,
        },
      },
    });
    await provider.listApps(DEFAULT_CTX);
    const lease = makeLease();
    const result = await provider.performAction(DEFAULT_CTX, lease, {
      type: 'click_point',
      x: 80,
      y: 90,
      // Check once and refuse instead of waiting the default 2s out.
      userActiveWaitMs: 0,
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('actively using');
    expect(mockPool.exec.mock.calls.some((c) => String(c[0]).includes('click at'))).toBe(false);
  });

  it('click_point waits for the user to go idle and then clicks', async () => {
    let idleProbes = 0;
    const execFn = vi.fn().mockImplementation(async (cmd: string) => {
      if (cmd.includes('--server')) return { stdout: '{"ready":true}', stderr: '', exitCode: 0 };
      if (cmd.includes('uname -s')) return { stdout: 'Darwin', stderr: '', exitCode: 0 };
      if (cmd.includes('hitpress ')) {
        return { stdout: '{"ok":false,"error":"FOREIGN_ELEMENT"}', stderr: '', exitCode: 0 };
      }
      if (cmd.includes('"frontmost"')) {
        idleProbes++;
        // First probe: user active; after the bounded wait: idle.
        return {
          stdout: JSON.stringify({
            results: [{ pid: 7777 }, { idleSeconds: idleProbes === 1 ? 0.5 : 120 }],
          }),
          stderr: '',
          exitCode: 0,
        };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    });
    const provider = new SSHComputerUseProvider({
      sshPool: {
        exec: execFn,
        healthCheck: vi.fn().mockResolvedValue({
          reachable: true,
          deps: { xdotool: true, scrot: true },
        }),
        destroy: vi.fn(),
      } as any,
      ssh: BASE_SSH,
    });
    await provider.listApps(DEFAULT_CTX);
    const result = await provider.performAction(DEFAULT_CTX, makeLease(), {
      type: 'click_point',
      x: 80,
      y: 90,
      userActiveWaitMs: 600,
    });
    expect(result.ok).toBe(true);
    expect(idleProbes).toBe(2);
    expect(execFn.mock.calls.some((c) => String(c[0]).includes('click at {80, 90}'))).toBe(true);
  });

  it('force bypasses the click_point activity gate without probing idle', async () => {
    const { provider, mockPool } = createProvider({
      responses: {
        'uname -s': { stdout: 'Darwin', stderr: '', exitCode: 0 },
        'hitpress ': {
          stdout: '{"ok":false,"error":"FOREIGN_ELEMENT"}',
          stderr: '',
          exitCode: 0,
        },
        '"frontmost"': {
          stdout: axBatch([
            { ok: true, pid: 7777 },
            { ok: true, idleSeconds: 0.5 },
          ]),
          stderr: '',
          exitCode: 0,
        },
      },
    });
    await provider.listApps(DEFAULT_CTX);
    const result = await provider.performAction(DEFAULT_CTX, makeLease(), {
      type: 'click_point',
      x: 80,
      y: 90,
      force: true,
    });
    expect(result.ok).toBe(true);
    expect(mockPool.exec.mock.calls.some((c) => String(c[0]).includes('click at {80, 90}'))).toBe(
      true,
    );
    // force skips the wait, so the idle probe never runs.
    expect(mockPool.exec.mock.calls.some((c) => String(c[0]).includes('"frontmost"'))).toBe(false);
  });

  it('semantic click_element never probes user activity', async () => {
    const { provider, mockPool } = createProvider({
      responses: {
        'uname -s': { stdout: 'Darwin', stderr: '', exitCode: 0 },
        'press ': { stdout: '{"ok":true}', stderr: '', exitCode: 0 },
        '"frontmost"': {
          stdout: axBatch([
            { ok: true, pid: 7777 },
            { ok: true, idleSeconds: 0.5 },
          ]),
          stderr: '',
          exitCode: 0,
        },
      },
    });
    await provider.listApps(DEFAULT_CTX);
    const result = await provider.performAction(DEFAULT_CTX, makeLease(), {
      type: 'click_element',
      snapshotElement: {
        elementId: '/0/2',
        role: 'button',
        bounds: { x: 0, y: 0, width: 10, height: 10 },
        enabled: true,
      },
    });
    expect(result.ok).toBe(true);
    expect(mockPool.exec.mock.calls.some((c) => String(c[0]).includes('"frontmost"'))).toBe(false);
  });

  it('performAction type_text on macOS generates osascript keystroke command', async () => {
    const { provider, mockPool } = createProvider({
      responses: {
        'uname -s': { stdout: 'Darwin', stderr: '', exitCode: 0 },
        '"frontmost"': { stdout: JSON.stringify({ pid: 12345 }), stderr: '', exitCode: 0 },
      },
    });
    const lease = makeLease();
    const result = await provider.performAction(DEFAULT_CTX, lease, {
      type: 'type_text',
      text: 'hello world',
    });
    expect(result.ok).toBe(true);
    const cmd = mockPool.exec.mock.lastCall?.[0];
    expect(cmd).toContain('osascript');
    expect(cmd).toContain('keystroke "hello world"');
  });

  it("press_key Enter prefers the focused element's AXConfirm (Safari ignores background-posted Enter)", async () => {
    const { provider, mockPool } = createProvider({
      responses: {
        'uname -s': { stdout: 'Darwin', stderr: '', exitCode: 0 },
        'confirmfocused ': { stdout: '{"ok":true}', stderr: '', exitCode: 0 },
      },
    });
    await provider.listApps(DEFAULT_CTX);
    const lease = makeLease();
    const result = await provider.performAction(DEFAULT_CTX, lease, {
      type: 'press_key',
      key: 'Return',
    });
    expect(result.ok).toBe(true);
    const cmd = mockPool.exec.mock.lastCall?.[0] as string;
    expect(cmd).toContain('confirmfocused 12345'); // AXConfirm on the focused element
    // No CGEvent keyboard post, no foreground key-code path.
    expect(cmd).not.toContain('postkey 12345');
    expect(cmd).not.toContain('key code 36');
  });

  it('press_key Enter falls back to background CGEvent posting when no focused AXConfirm', async () => {
    const { provider, mockPool } = createProvider({
      responses: {
        'uname -s': { stdout: 'Darwin', stderr: '', exitCode: 0 },
        'confirmfocused ': { stdout: '{"ok":false,"error":"NO_CONFIRM"}', stderr: '', exitCode: 0 },
        'postkey ': { stdout: '{"ok":true}', stderr: '', exitCode: 0 },
      },
    });
    await provider.listApps(DEFAULT_CTX);
    const lease = makeLease();
    const result = await provider.performAction(DEFAULT_CTX, lease, {
      type: 'press_key',
      key: 'Return',
    });
    expect(result.ok).toBe(true);
    const cmd = mockPool.exec.mock.lastCall?.[0] as string;
    // AXConfirm was tried first, then the key posted into the leased app.
    expect(cmd).toContain('postkey 12345 36 0 1'); // targets the leased app
    // The foreground key-code path must not run.
    expect(cmd).not.toContain('key code 36');
  });

  it('press_key Enter confirms the last text target when the focused element offers no AXConfirm', async () => {
    // Background-launched apps keep the AXWindow as the focused element
    // (actions: AXRaise only), so confirmfocused fails with NO_CONFIRM even
    // though the address bar offers AXConfirm. The provider tracks the
    // element it last set text into and commits that element instead.
    const { provider, mockPool } = createProvider({
      responses: {
        'uname -s': { stdout: 'Darwin', stderr: '', exitCode: 0 },
        'confirmfocused ': { stdout: '{"ok":false,"error":"NO_CONFIRM"}', stderr: '', exitCode: 0 },
        'confirmpath ': { stdout: '{"ok":true}', stderr: '', exitCode: 0 },
      },
    });
    await provider.listApps(DEFAULT_CTX);
    const lease = makeLease({
      providerState: {
        pid: 12345,
        windowId: '0x12345678',
        display: ':0',
        lastTextTargetPath: '/0/2',
      },
    });
    const result = await provider.performAction(DEFAULT_CTX, lease, {
      type: 'press_key',
      key: 'Return',
    });
    expect(result.ok).toBe(true);
    const cmd = mockPool.exec.mock.lastCall?.[0] as string;
    expect(cmd).toContain('confirmpath 12345 /0/2'); // AXConfirm on the last text target
    // No CGEvent post, no foreground key-code path.
    expect(cmd).not.toContain('postkey 12345');
    expect(cmd).not.toContain('key code 36');
  });

  it('press_key Enter falls back to CGEvent posting when both confirm paths fail', async () => {
    const { provider, mockPool } = createProvider({
      responses: {
        'uname -s': { stdout: 'Darwin', stderr: '', exitCode: 0 },
        'confirmfocused ': { stdout: '{"ok":false,"error":"NO_CONFIRM"}', stderr: '', exitCode: 0 },
        'confirmpath ': { stdout: '{"ok":false,"error":"NO_CONFIRM"}', stderr: '', exitCode: 0 },
        'postkey ': { stdout: '{"ok":true}', stderr: '', exitCode: 0 },
      },
    });
    await provider.listApps(DEFAULT_CTX);
    const lease = makeLease({
      providerState: {
        pid: 12345,
        windowId: '0x12345678',
        display: ':0',
        lastTextTargetPath: '/0/2',
      },
    });
    const result = await provider.performAction(DEFAULT_CTX, lease, {
      type: 'press_key',
      key: 'Return',
    });
    expect(result.ok).toBe(true);
    const cmd = mockPool.exec.mock.lastCall?.[0] as string;
    expect(cmd).toContain('postkey 12345 36 0 1');
    expect(cmd).not.toContain('key code 36');
  });

  it('press_key without a lease pid degrades to synthesized key code', async () => {
    const { provider, mockPool } = createProvider({
      responses: {
        'uname -s': { stdout: 'Darwin', stderr: '', exitCode: 0 },
      },
    });
    await provider.listApps(DEFAULT_CTX);
    const lease = makeLease({ providerState: { windowId: '0x12345678', display: ':0' } });
    const result = await provider.performAction(DEFAULT_CTX, lease, {
      type: 'press_key',
      key: 'Return',
    });
    expect(result.ok).toBe(true);
    const cmd = mockPool.exec.mock.lastCall?.[0] as string;
    expect(cmd).toContain('key code 36');
    expect(cmd).not.toContain('CGEventPostToPid');
  });

  it('press_key uses the Shift flag for uppercase characters', async () => {
    const { provider, mockPool } = createProvider({
      responses: {
        'uname -s': { stdout: 'Darwin', stderr: '', exitCode: 0 },
        'postkey ': { stdout: '{"ok":true}', stderr: '', exitCode: 0 },
      },
    });
    await provider.listApps(DEFAULT_CTX);
    const lease = makeLease();
    const result = await provider.performAction(DEFAULT_CTX, lease, {
      type: 'press_key',
      key: 'A',
    });
    expect(result.ok).toBe(true);
    const cmd = mockPool.exec.mock.lastCall?.[0] as string;
    // 'a' = keycode 0; uppercase adds kCGEventFlagMaskShift (0x020000 = 131072).
    expect(cmd).toContain('postkey 12345 0 131072 1');
  });

  it('press_key resolves cross-platform combo keys ("Meta+L" -> Command key)', async () => {
    const { provider, mockPool } = createProvider({
      responses: {
        'uname -s': { stdout: 'Darwin', stderr: '', exitCode: 0 },
        'postkey ': { stdout: '{"ok":true}', stderr: '', exitCode: 0 },
      },
    });
    await provider.listApps(DEFAULT_CTX);
    const lease = makeLease();
    const result = await provider.performAction(DEFAULT_CTX, lease, {
      type: 'press_key',
      key: 'Meta+L',
    });
    expect(result.ok).toBe(true);
    const cmd = mockPool.exec.mock.lastCall?.[0] as string;
    // 'l' = keycode 37; Command = kCGEventFlagMaskCommand (0x001000 = 4096).
    // The base letter is matched lowercase — no spurious Shift flag.
    expect(cmd).toContain('postkey 12345 37 4096 1');
  });

  it('press_key combo degradation keeps the modifiers (key code ... using {command down})', async () => {
    const { provider, mockPool } = createProvider({
      responses: {
        'uname -s': { stdout: 'Darwin', stderr: '', exitCode: 0 },
        '"frontmost"': { stdout: JSON.stringify({ pid: 12345 }), stderr: '', exitCode: 0 },
        'postkey ': {
          stdout: '{"ok":false,"error":"PERFORM_FAILED"}',
          stderr: '',
          exitCode: 0,
        },
      },
    });
    await provider.listApps(DEFAULT_CTX);
    const lease = makeLease();
    const result = await provider.performAction(DEFAULT_CTX, lease, {
      type: 'press_key',
      key: 'Meta+A',
    });
    expect(result.ok).toBe(true);
    const cmd = mockPool.exec.mock.lastCall?.[0] as string;
    // 'a' = keycode 0; the System Events fallback must keep Command —
    // without it "Cmd+A" would arrive as a bare "a".
    expect(cmd).toContain('key code 0 using {command down}');
  });

  it('press_key falls back to synthesized key code when background posting fails', async () => {
    const { provider, mockPool } = createProvider({
      responses: {
        'uname -s': { stdout: 'Darwin', stderr: '', exitCode: 0 },
        '"frontmost"': { stdout: JSON.stringify({ pid: 12345 }), stderr: '', exitCode: 0 },
        'confirmfocused ': {
          stdout: '{"ok":false,"error":"NO_CONFIRM"}',
          stderr: '',
          exitCode: 0,
        },
        'postkey ': {
          stdout: '{"ok":false,"error":"PERFORM_FAILED"}',
          stderr: '',
          exitCode: 0,
        },
      },
    });
    await provider.listApps(DEFAULT_CTX);
    const lease = makeLease();
    const result = await provider.performAction(DEFAULT_CTX, lease, {
      type: 'press_key',
      key: 'Return',
    });
    expect(result.ok).toBe(true);
    const cmd = mockPool.exec.mock.lastCall?.[0] as string;
    expect(cmd).toContain('key code 36');
  });

  it('press_key degradation activates the leased app when not frontmost, then posts the key', async () => {
    // Same sequence-aware mock as the type_text degradation test: the key
    // code must only be posted once the leased app is confirmed frontmost.
    let frontmostChecks = 0;
    const execFn = vi.fn().mockImplementation(async (cmd: string) => {
      if (cmd.includes('--server')) return { stdout: '{"ready":true}', stderr: '', exitCode: 0 };
      if (cmd.includes('uname -s')) return { stdout: 'Darwin', stderr: '', exitCode: 0 };
      if (cmd.includes('postkey ')) {
        return { stdout: '{"ok":false,"error":"PERFORM_FAILED"}', stderr: '', exitCode: 0 };
      }
      if (cmd.includes('"frontmost"')) {
        frontmostChecks++;
        return {
          stdout: JSON.stringify({
            results: [
              { pid: frontmostChecks === 1 ? 7777 : frontmostChecks === 2 ? 4242 : 8888 },
              { idleSeconds: 99 },
            ],
          }),
          stderr: '',
          exitCode: 0,
        };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    });
    const provider = new SSHComputerUseProvider({
      sshPool: {
        exec: execFn,
        healthCheck: vi.fn().mockResolvedValue({
          reachable: true,
          deps: { xdotool: true, scrot: true },
        }),
        destroy: vi.fn(),
      } as any,
      ssh: BASE_SSH,
    });
    await provider.listApps(DEFAULT_CTX);
    const lease = makeLease({
      providerState: { pid: 4242, windowId: '0x12345678', display: ':0' },
    });
    const result = await provider.performAction(DEFAULT_CTX, lease, {
      type: 'press_key',
      key: 'Return',
    });
    expect(result.ok).toBe(true);
    const calls = execFn.mock.calls.map((c) => c[0] as string);
    const activation = calls.find((c) =>
      c.includes('set frontmost of (first process whose unix id is 4242) to true'),
    );
    expect(activation).toBeDefined();
    // Activation and its frontmost verification share one SSH round trip.
    expect(activation).toContain('"frontmost"');
    expect(calls.some((c) => c.includes('key code 36'))).toBe(true);
  });

  it('press_key degradation fails when the leased app cannot be brought frontmost', async () => {
    const { provider } = createProvider({
      responses: {
        'uname -s': { stdout: 'Darwin', stderr: '', exitCode: 0 },
        'postkey ': {
          stdout: '{"ok":false,"error":"PERFORM_FAILED"}',
          stderr: '',
          exitCode: 0,
        },
        '"frontmost"': { stdout: JSON.stringify({ pid: 0 }), stderr: '', exitCode: 0 },
      },
    });
    await provider.listApps(DEFAULT_CTX);
    const lease = makeLease({
      providerState: { pid: 4242, windowId: '0x12345678', display: ':0' },
    });
    const result = await provider.performAction(DEFAULT_CTX, lease, {
      type: 'press_key',
      key: 'Return',
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('Could not foreground target app');
  });

  it('press_key degradation refuses while the user is active (HIDIdleTime < 3s)', async () => {
    // The degraded path must not yank the user's foreground while they are
    // typing/mousing — mirrors the Windows USER_ACTIVE guard.
    const { provider, mockPool } = createProvider({
      responses: {
        'uname -s': { stdout: 'Darwin', stderr: '', exitCode: 0 },
        'postkey ': {
          stdout: '{"ok":false,"error":"PERFORM_FAILED"}',
          stderr: '',
          exitCode: 0,
        },
        '"frontmost"': {
          stdout: JSON.stringify({ results: [{ pid: 0 }, { idleSeconds: 1.2 }] }),
          stderr: '',
          exitCode: 0,
        },
      },
    });
    await provider.listApps(DEFAULT_CTX);
    const lease = makeLease({
      providerState: { pid: 4242, windowId: '0x12345678', display: ':0' },
    });
    const result = await provider.performAction(DEFAULT_CTX, lease, {
      type: 'press_key',
      key: 'Return',
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('User is actively using the computer; retry later');
    const calls = mockPool.exec.mock.calls.map((c) => c[0] as string);
    // The activation must never run once the guard refused.
    expect(
      calls.some((c) =>
        c.includes('set frontmost of (first process whose unix id is 4242) to true'),
      ),
    ).toBe(false);
  });

  it('press_key degradation hands the foreground back to the previous app once the key lands', async () => {
    // Sequence-aware mock: frontmost check flips to true after the
    // activation, the previous foreground is pid 7777, and the restore
    // happens only because the target still holds the foreground.
    let frontmostChecks = 0;
    let frontmostPidQueries = 0;
    const execFn = vi.fn().mockImplementation(async (cmd: string) => {
      if (cmd.includes('--server')) return { stdout: '{"ready":true}', stderr: '', exitCode: 0 };
      if (cmd.includes('uname -s')) return { stdout: 'Darwin', stderr: '', exitCode: 0 };
      if (cmd.includes('postkey ')) {
        return { stdout: '{"ok":false,"error":"PERFORM_FAILED"}', stderr: '', exitCode: 0 };
      }
      if (cmd.includes('postkey ')) {
        return { stdout: '{"ok":false,"error":"PERFORM_FAILED"}', stderr: '', exitCode: 0 };
      }
      if (cmd.includes('"frontmost"')) {
        frontmostChecks++;
        // 1: the user's app before the swap; 2: the leased app after the
        // activation; 3: the leased app still holds it, so the restore runs.
        const pid = frontmostChecks === 1 ? 7777 : 4242;
        return {
          stdout: JSON.stringify({ results: [{ pid }, { idleSeconds: 99 }] }),
          stderr: '',
          exitCode: 0,
        };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    });
    const provider = new SSHComputerUseProvider({
      sshPool: {
        exec: execFn,
        healthCheck: vi.fn().mockResolvedValue({
          reachable: true,
          deps: { xdotool: true, scrot: true },
        }),
        destroy: vi.fn(),
      } as any,
      ssh: BASE_SSH,
    });
    await provider.listApps(DEFAULT_CTX);
    const lease = makeLease({
      providerState: { pid: 4242, windowId: '0x12345678', display: ':0' },
    });
    const result = await provider.performAction(DEFAULT_CTX, lease, {
      type: 'press_key',
      key: 'Return',
    });
    expect(result.ok).toBe(true);
    const calls = execFn.mock.calls.map((c) => c[0] as string);
    // The key lands first, then the restore hands the user's app back.
    const keyIdx = calls.findIndex((c) => c.includes('key code 36'));
    const restoreIdx = calls.findIndex((c) => c.includes('unix id is 7777'));
    expect(keyIdx).toBeGreaterThan(-1);
    expect(restoreIdx).toBeGreaterThan(keyIdx);
    expect(calls[restoreIdx]).toContain(
      'set frontmost of (first process whose unix id is 7777) to true',
    );
  });

  it('press_key degradation never yanks the foreground when the user has switched apps', async () => {
    // The restore is guarded: if a third app holds the foreground when the
    // key lands, the swap is left alone (the user/OS switched away). The
    // frontmost check flips true only after the activation, and the
    // foreground pid query always reports a third app (8888), never the
    // leased app — so the restore must not fire.
    let frontmostChecks = 0;
    const execFn = vi.fn().mockImplementation(async (cmd: string) => {
      if (cmd.includes('--server')) return { stdout: '{"ready":true}', stderr: '', exitCode: 0 };
      if (cmd.includes('uname -s')) return { stdout: 'Darwin', stderr: '', exitCode: 0 };
      if (cmd.includes('postkey ')) {
        return { stdout: '{"ok":false,"error":"PERFORM_FAILED"}', stderr: '', exitCode: 0 };
      }
      if (cmd.includes('"frontmost"')) {
        frontmostChecks++;
        // The restore guard sees a third app (8888) holding the foreground
        // after the key landed, so no restore command may be issued.
        const pid = frontmostChecks === 1 ? 7777 : frontmostChecks === 2 ? 4242 : 8888;
        return {
          stdout: JSON.stringify({ results: [{ pid }, { idleSeconds: 99 }] }),
          stderr: '',
          exitCode: 0,
        };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    });
    const provider = new SSHComputerUseProvider({
      sshPool: {
        exec: execFn,
        healthCheck: vi.fn().mockResolvedValue({
          reachable: true,
          deps: { xdotool: true, scrot: true },
        }),
        destroy: vi.fn(),
      } as any,
      ssh: BASE_SSH,
    });
    await provider.listApps(DEFAULT_CTX);
    const lease = makeLease({
      providerState: { pid: 4242, windowId: '0x12345678', display: ':0' },
    });
    const result = await provider.performAction(DEFAULT_CTX, lease, {
      type: 'press_key',
      key: 'Return',
    });
    expect(result.ok).toBe(true);
    const calls = execFn.mock.calls.map((c) => c[0] as string);
    // The key was delivered, and the restore guard saw a third app (8888)
    // holding the foreground — so no restore command was issued.
    expect(calls.some((c) => c.includes('key code 36'))).toBe(true);
    expect(
      calls.some((c) =>
        c.includes('set frontmost of (first process whose unix id is 8888) to true'),
      ),
    ).toBe(false);
  });

  it('scroll degradation posts arrow keys in the background via CGEventPostToPid', async () => {
    const { provider, mockPool } = createProvider({
      responses: {
        'uname -s': { stdout: 'Darwin', stderr: '', exitCode: 0 },
        // Order matters: the background key-posting command matches
        // 'postkey ' first; the AX scroll tool then matches 'scroll ' and
        // fails, forcing degradation.
        'postkey ': { stdout: '{"ok":true}', stderr: '', exitCode: 0 },
        'scroll ': {
          stdout: '{"ok":false,"error":"NO_SCROLLABLE"}',
          stderr: '',
          exitCode: 0,
        },
      },
    });
    await provider.listApps(DEFAULT_CTX);
    const lease = makeLease();
    const result = await provider.performAction(DEFAULT_CTX, lease, {
      type: 'scroll',
      direction: 'down',
      amount: 2,
      snapshotElement: makeElement(),
    });
    expect(result.ok).toBe(true);
    const cmd = mockPool.exec.mock.lastCall?.[0] as string;
    expect(cmd).toContain('postkey 12345 125 0 2'); // repeat 2 in the background
    // The foreground arrow-key path must not run.
    expect(cmd).not.toContain('key code 125');
  });

  it('scroll falls back to foreground arrow keys when background posting fails', async () => {
    const { provider, mockPool } = createProvider({
      responses: {
        'uname -s': { stdout: 'Darwin', stderr: '', exitCode: 0 },
        '"frontmost"': { stdout: JSON.stringify({ pid: 12345 }), stderr: '', exitCode: 0 },
        'scroll ': {
          stdout: '{"ok":false,"error":"NO_SCROLLABLE"}',
          stderr: '',
          exitCode: 0,
        },
      },
    });
    await provider.listApps(DEFAULT_CTX);
    const lease = makeLease();
    const result = await provider.performAction(DEFAULT_CTX, lease, {
      type: 'scroll',
      direction: 'up',
      amount: 3,
      snapshotElement: makeElement(),
    });
    expect(result.ok).toBe(true);
    const cmd = mockPool.exec.mock.lastCall?.[0] as string;
    expect(cmd).toContain('key code 126');
    const matches = cmd!.match(/key code 126/g);
    expect(matches).toHaveLength(3);
  });

  it('listApps on macOS uses osascript process listing', async () => {
    const { provider } = createProvider({
      responses: {
        'uname -s': { stdout: 'Darwin', stderr: '', exitCode: 0 },
        osascript: { stdout: 'Finder, Safari, Terminal', stderr: '', exitCode: 0 },
      },
    });
    const apps = await provider.listApps(DEFAULT_CTX);
    expect(apps).toHaveLength(3);
    expect(apps[0].name).toBe('Finder');
    expect(apps[1].name).toBe('Safari');
    expect(apps[2].name).toBe('Terminal');
  });

  it('OS detection result is cached (uname -s called only once across multiple _detectRemoteOS calls)', async () => {
    const { provider, mockPool } = createProvider({
      responses: {
        'uname -s': { stdout: 'Darwin', stderr: '', exitCode: 0 },
        osascript: { stdout: 'Finder', stderr: '', exitCode: 0 },
      },
    });
    // First call triggers _detectRemoteOS
    await provider.listApps(DEFAULT_CTX);
    // Second call should use cached value
    await provider.listApps(DEFAULT_CTX);
    const unameCalls = mockPool.exec.mock.calls.filter((call) => call[0].includes('uname -s'));
    expect(unameCalls).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// macOS accessibility-first (AX via the Swift tool) support
// ---------------------------------------------------------------------------

function makeElement(overrides?: Partial<UIElement>): UIElement {
  return {
    elementId: '/0/2/5',
    role: 'button',
    label: 'OK',
    bounds: { x: 10, y: 20, width: 100, height: 30 },
    enabled: true,
    ...overrides,
  };
}

describe('SSHComputerUseProvider macOS AX (Swift tool, accessibility-first)', () => {
  it('Swift tool reads actions via AXUIElementCopyActionNames (macOS 15 AXActions attribute regression)', () => {
    // On macOS 15.x the "AXActions" ATTRIBUTE returns -25205 on every
    // element (observed on this project's target machines); the C function
    // still works. Reading the attribute silently empties the tree.
    expect(SWIFT_AX_TOOL_SOURCE).toContain('AXUIElementCopyActionNames');
    expect(SWIFT_AX_TOOL_SOURCE).not.toContain('"AXActions" as CFString');
  });

  it('Swift tool source survives the TS template into a compilable Swift file', () => {
    // A raw newline inside a Swift string literal (TS \n instead of \\n)
    // made swiftc fail with "unterminated string literal" and the AX helper
    // never started (empty tree, agent saw a bogus signing story).
    expect(SWIFT_AX_TOOL_SOURCE).toContain('firstIndex(of: "\\n")');
    expect(SWIFT_AX_TOOL_SOURCE).not.toMatch(/firstIndex\(of: "\n"\)/);
    // Swift 6/SDK 15 removed the C call and marked fork() unavailable.
    expect(SWIFT_AX_TOOL_SOURCE).toContain('keyboardSetUnicodeString(stringLength:');
    expect(SWIFT_AX_TOOL_SOURCE).toContain('@_silgen_name("fork")');
    // Diagnostics: the trusted op can trigger macOS's permission dialog.
    expect(SWIFT_AX_TOOL_SOURCE).toContain('case "trusted":');
    expect(SWIFT_AX_TOOL_SOURCE).toContain('AXIsProcessTrustedWithOptions');
    // A malformed element path must fail instead of silently retargeting.
    expect(SWIFT_AX_TOOL_SOURCE).toContain('func parsePath(_ s: String) -> [Int]?');
    expect(SWIFT_AX_TOOL_SOURCE).toContain('guard idx >= 0 && idx < kids.count');
    // The darwin focus guard honors the configured activity threshold.
    expect(SWIFT_AX_TOOL_SOURCE).not.toContain('probe.idleSeconds < 3');
    // Screen geometry for Retina capture scaling and lock detection that
    // survives an AX-less frontmost query (SSH).
    expect(SWIFT_AX_TOOL_SOURCE).toContain('case "screen":');
    expect(SWIFT_AX_TOOL_SOURCE).toContain('backingScaleFactor');
    expect(SWIFT_AX_TOOL_SOURCE).toContain('kCGWindowOwnerPID');
    expect(SWIFT_AX_TOOL_SOURCE).toContain('func lockScreenUp()');
    // Drag is a real-pointer CGEvent sequence (AX has no generic drag action).
    expect(SWIFT_AX_TOOL_SOURCE).toContain('case "drag":');
    expect(SWIFT_AX_TOOL_SOURCE).toContain('leftMouseDragged');
    // Lock detection reads the session dictionary, not just the window list.
    expect(SWIFT_AX_TOOL_SOURCE).toContain('CGSSessionScreenIsLocked');
    // Scroll falls back to a wheel event when the AX action is refused.
    expect(SWIFT_AX_TOOL_SOURCE).toContain('func wheelScroll(');
    expect(SWIFT_AX_TOOL_SOURCE).toContain('scrollWheelEvent2Source');
    // pid 0 means "the focused app" everywhere in the ops.
    expect(SWIFT_AX_TOOL_SOURCE).toContain('func resolvedPid(');
    // Focused-element text entry that bypasses the input method.
    expect(SWIFT_AX_TOOL_SOURCE).toContain('case "setfocused":');
    expect(SWIFT_AX_TOOL_SOURCE).toContain('AXFocusedUIElement');
  });

  it('Swift tool walks AXWindows when AXChildren is empty (Safari-style apps)', () => {
    // Safari keeps AXChildren empty at the app level and exposes windows
    // only via AXWindows — without the fallback its tree comes back empty.
    expect(SWIFT_AX_TOOL_SOURCE).toContain('rootChildren');
    expect(SWIFT_AX_TOOL_SOURCE).toContain('"AXWindows" as CFString');
  });

  it('Swift tool commits the focused element via AXConfirm (Safari smart-search Enter regression)', () => {
    // Background-posted Enter (CGEventPostToPid) does not commit Safari's
    // smart search field; the AX-native commit is the focused element's
    // AXConfirm action.
    expect(SWIFT_AX_TOOL_SOURCE).toContain('confirmfocused');
    expect(SWIFT_AX_TOOL_SOURCE).toContain('"AXFocusedUIElement" as CFString');
    expect(SWIFT_AX_TOOL_SOURCE).toContain('"AXConfirm" as CFString');
  });

  it('Swift tool confirms an explicit element path (confirmpath) for background-launched apps', () => {
    // AXFocusedUIElement stays the AXWindow while an app runs in the
    // background — the field is reachable only by tree path. confirmpath
    // resolves the path and performs AXConfirm on that element.
    expect(SWIFT_AX_TOOL_SOURCE).toContain('cmdConfirmPath');
    expect(SWIFT_AX_TOOL_SOURCE).toContain('case "confirmpath"');
    expect(SWIFT_AX_TOOL_SOURCE).toContain('elByPath(app, path)');
    expect(SWIFT_AX_TOOL_SOURCE).toContain('"AXConfirm" as CFString');
  });

  it('runSwiftAxOnce is the one-shot CLI diagnostic mode (no resident server)', async () => {
    const calls: string[] = [];
    const runner = {
      exec: vi.fn().mockImplementation(async (cmd: string) => {
        calls.push(cmd);
        return { stdout: '{"ok":true}', stderr: '', exitCode: 0 };
      }),
    };
    const res = await runSwiftAxOnce(runner as any, ['probe']);
    expect(res).toEqual({ ok: true });
    expect(calls[0]).toContain('oma-ax-');
    expect(calls[0]).toContain(' probe');
    expect(calls[0]).not.toContain('--server');
    expect(calls[0]).not.toContain('swiftc');
  });

  it('runSwiftAx caches the compiled tool by source hash under the app-support dir', async () => {
    // The old cache wrote to /tmp and compared mtimes, so ANY invocation
    // with a different embedded source silently recompiled — overwriting a
    // manually-patched binary and regressing the AX layer (happened twice
    // during the macOS 15 regression hunt). The hash-keyed binary is
    // immutable: no mtime dance, no /tmp, atomic mv on first compile.
    const calls: string[] = [];
    const runner = {
      exec: vi.fn().mockImplementation(async (cmd: string) => {
        calls.push(cmd);
        // The resident helper start answers with its ready handshake; the
        // probe request answers with the tool result.
        if (cmd.includes('--server')) return { stdout: '{"ready":true}', stderr: '', exitCode: 0 };
        return { stdout: '{"ok":true}', stderr: '', exitCode: 0 };
      }),
    };
    const res = await runSwiftAx(runner as any, ['probe']);
    expect(res).toEqual({ ok: true });
    const cmd = calls[0];
    expect(cmd).toContain('mkdir -p "$HOME/Library/Application Support/OhMyAgent"');
    expect(cmd).toContain('oma-ax-');
    expect(cmd).toContain('swiftc -O');
    expect(cmd).toContain('mv'); // atomic rename — concurrent first calls never interleave
    expect(cmd).not.toContain('-nt'); // the mtime-compare dance is gone
    expect(cmd).not.toContain('/tmp/oma-ax');
  });

  it('runSwiftAx surfaces COMPILE_FAILED instead of a silent null when swiftc fails', async () => {
    const runner = {
      exec: vi.fn().mockResolvedValue({
        stdout: '{"ok":false,"error":"COMPILE_FAILED"}',
        stderr: '',
        exitCode: 1,
      }),
    };
    const res = await runSwiftAx(runner as any, ['probe']);
    // A failed compile is an explicit error the caller can distinguish from
    // an empty AX tree — the old chain just broke silently.
    expect(res).toEqual({ ok: false, error: 'COMPILE_FAILED' });
  });

  it('press_key without a US keycode posts unicode text to the leased pid (no activation)', async () => {
    const { provider, mockPool } = createProvider({
      responses: {
        'uname -s': { stdout: 'Darwin', stderr: '', exitCode: 0 },
        postunicode: { stdout: '{"ok":true}', stderr: '', exitCode: 0 },
      },
    });
    await provider.listApps(DEFAULT_CTX);
    const result = await provider.performAction(DEFAULT_CTX, makeLease(), {
      type: 'press_key',
      key: '你',
    });
    expect(result.ok).toBe(true);
    expect(result.mechanism).toBe('cgevent:pid');
    const cmd = mockPool.exec.mock.lastCall?.[0] as string;
    // CGEventKeyboardSetUnicodeString + CGEventPostToPid inside the helper,
    // addressed to the leased app: no foreground activation, no global keys.
    expect(cmd).toContain('postunicode 12345');
    expect(cmd).toContain(Buffer.from('你', 'utf8').toString('base64'));
    expect(cmd).not.toContain('keystroke');
    expect(cmd).not.toContain('key code');
    expect(cmd).not.toContain('set frontmost');
  });

  it('unicode key falls back to synthesized keystroke (focus steal declared) when background delivery fails', async () => {
    let frontmostChecks = 0;
    const { provider, mockPool } = createProvider({
      responses: {
        'uname -s': { stdout: 'Darwin', stderr: '', exitCode: 0 },
        '"frontmost"': () => {
          frontmostChecks++;
          // 1: the user's app before the swap; 2: the leased app after the
          // activation; 3: still the leased app, so the restore proceeds.
          const pid = frontmostChecks === 1 ? 7777 : 12345;
          return {
            stdout: JSON.stringify({ results: [{ pid }, { idleSeconds: 99 }] }),
            stderr: '',
            exitCode: 0,
          };
        },
        postunicode: {
          stdout: '{"ok":false,"error":"EVENT_CREATE_FAILED"}',
          stderr: '',
          exitCode: 0,
        },
      },
    });
    await provider.listApps(DEFAULT_CTX);
    const result = await provider.performAction(DEFAULT_CTX, makeLease(), {
      type: 'press_key',
      key: '你',
    });
    expect(result.ok).toBe(true);
    // The degraded route is a real focus/physical-input fallback.
    expect(result.mechanism).toBe('osascript:physical');
    expect(result.focusStolen).toBe(true);
    // A recorded swap always reports the hand-back outcome.
    expect(result.foregroundRestored).toBe(true);
    const calls = mockPool.exec.mock.calls.map((c) => c[0] as string);
    expect(calls.some((c) => c.includes('keystroke "你"'))).toBe(true);
    expect(calls[calls.length - 1]).toContain('unix id is 7777');
  });

  it('named keys without a keycode and non-ASCII combos are rejected, never typed as text', async () => {
    const { provider, mockPool } = createProvider({
      responses: {
        'uname -s': { stdout: 'Darwin', stderr: '', exitCode: 0 },
      },
    });
    await provider.listApps(DEFAULT_CTX);
    for (const key of ['PageDown', 'Cmd+你']) {
      const result = await provider.performAction(DEFAULT_CTX, makeLease(), {
        type: 'press_key',
        key,
      });
      expect(result.ok).toBe(false);
      expect(result.error).toContain('Unsupported macOS key');
    }
    const calls = mockPool.exec.mock.calls.map((c) => c[0] as string);
    expect(calls.some((c) => c.includes('postunicode'))).toBe(false);
    expect(calls.some((c) => c.includes('keystroke'))).toBe(false);
    expect(calls.some((c) => c.includes('set frontmost'))).toBe(false);
  });

  it('type_text setvalue passes the AX value readback through', async () => {
    const { provider } = createProvider({
      responses: {
        'uname -s': { stdout: 'Darwin', stderr: '', exitCode: 0 },
        'setvalue ': {
          stdout: '{"ok":true,"verified":true,"observedChanges":{"value":"updated"}}',
          stderr: '',
          exitCode: 0,
        },
      },
    });
    await provider.listApps(DEFAULT_CTX);
    const result = await provider.performAction(DEFAULT_CTX, makeLease(), {
      type: 'type_text',
      text: 'hello',
      snapshotElement: makeElement({ role: 'textbox' }),
    });
    expect(result.ok).toBe(true);
    expect(result.verified).toBe(true);
    expect(result.observedChanges).toEqual({ value: 'updated' });
  });

  it('Swift tool serves a resident server and reads foreground/idle natively', () => {
    // One long-lived helper (request/response files) instead of a process per
    // action; frontmost pid and HID idle time are read through AX/IOKit, not
    // by spawning osascript/ioreg.
    expect(SWIFT_AX_TOOL_SOURCE).toContain('--server');
    expect(SWIFT_AX_TOOL_SOURCE).toContain('func runServer');
    expect(SWIFT_AX_TOOL_SOURCE).toContain('case "frontmost"');
    expect(SWIFT_AX_TOOL_SOURCE).toContain('case "idle"');
    expect(SWIFT_AX_TOOL_SOURCE).toContain('HIDIdleTime');
    expect(SWIFT_AX_TOOL_SOURCE).not.toContain('ioreg -c IOHIDSystem');
  });

  it('Swift tool posts unicode text to the leased pid (no keycode needed)', () => {
    expect(SWIFT_AX_TOOL_SOURCE).toContain('CGEventKeyboardSetUnicodeString');
    expect(SWIFT_AX_TOOL_SOURCE).toContain('cmdPostUnicode');
    expect(SWIFT_AX_TOOL_SOURCE).toContain('case "postunicode"');
  });

  it('click_element with snapshotElement issues a JXA AXPress command (never "click at")', async () => {
    const { provider, mockPool } = createProvider({
      responses: {
        'uname -s': { stdout: 'Darwin', stderr: '', exitCode: 0 },
        'press ': { stdout: '{"ok":true}', stderr: '', exitCode: 0 },
      },
    });
    await provider.listApps(DEFAULT_CTX);
    const lease = makeLease();
    const result = await provider.performAction(DEFAULT_CTX, lease, {
      type: 'click_element',
      snapshotElement: makeElement(),
    });
    expect(result.ok).toBe(true);
    const cmd = mockPool.exec.mock.lastCall?.[0] as string;
    expect(cmd).toContain('press 12345 /0/2/5');
    expect(cmd).toContain('/0/2/5');
    expect(cmd).not.toContain('click at');
  });

  it('click_element targets the leased app pid (never the focused app)', async () => {
    const { provider, mockPool } = createProvider({
      responses: {
        'uname -s': { stdout: 'Darwin', stderr: '', exitCode: 0 },
        'press ': { stdout: '{"ok":true}', stderr: '', exitCode: 0 },
      },
    });
    await provider.listApps(DEFAULT_CTX);
    // Lease pid 12345 (makeLease default) must be embedded in the JXA script.
    const lease = makeLease({
      providerState: { pid: 12345, windowId: '0x12345678', display: ':0' },
    });
    const result = await provider.performAction(DEFAULT_CTX, lease, {
      type: 'click_element',
      snapshotElement: makeElement(),
    });
    expect(result.ok).toBe(true);
    const cmd = mockPool.exec.mock.lastCall?.[0] as string;
    // The leased pid (12345) is passed to the Swift tool — the focused-app
    // fallback never runs.
    expect(cmd).toContain('press 12345 /0/2/5');
  });

  it('click_element without a lease pid falls back to the focused application', async () => {
    const { provider, mockPool } = createProvider({
      responses: {
        'uname -s': { stdout: 'Darwin', stderr: '', exitCode: 0 },
        'press ': { stdout: '{"ok":true}', stderr: '', exitCode: 0 },
      },
    });
    await provider.listApps(DEFAULT_CTX);
    const lease = makeLease({ providerState: { windowId: '0x12345678', display: ':0' } });
    const result = await provider.performAction(DEFAULT_CTX, lease, {
      type: 'click_element',
      snapshotElement: makeElement(),
    });
    expect(result.ok).toBe(true);
    const cmd = mockPool.exec.mock.lastCall?.[0] as string;
    expect(cmd).toContain('press 0 /0/2/5');
  });

  it('click_element without snapshotElement still returns an error (no coordinate fallback for element clicks)', async () => {
    const { provider } = createProvider({
      responses: {
        'uname -s': { stdout: 'Darwin', stderr: '', exitCode: 0 },
      },
    });
    await provider.listApps(DEFAULT_CTX);
    const lease = makeLease();
    const result = await provider.performAction(DEFAULT_CTX, lease, {
      type: 'click_element',
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('No snapshotElement');
  });

  it('click_element maps JXA API_DISABLED to a readable Accessibility permission error', async () => {
    const { provider, mockPool } = createProvider({
      responses: {
        'uname -s': { stdout: 'Darwin', stderr: '', exitCode: 0 },
        'press ': {
          stdout: '{"ok":false,"error":"API_DISABLED"}',
          stderr: '',
          exitCode: 0,
        },
      },
    });
    await provider.listApps(DEFAULT_CTX);
    const lease = makeLease();
    const result = await provider.performAction(DEFAULT_CTX, lease, {
      type: 'click_element',
      snapshotElement: makeElement(),
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('Accessibility');
    const cmd = mockPool.exec.mock.lastCall?.[0] as string;
    expect(cmd).not.toContain('click at');
  });

  it('click_element maps JXA NO_ACTION to a failure result', async () => {
    const { provider } = createProvider({
      responses: {
        'uname -s': { stdout: 'Darwin', stderr: '', exitCode: 0 },
        'press ': {
          stdout: '{"ok":false,"error":"NO_ACTION"}',
          stderr: '',
          exitCode: 0,
        },
      },
    });
    await provider.listApps(DEFAULT_CTX);
    const lease = makeLease();
    const result = await provider.performAction(DEFAULT_CTX, lease, {
      type: 'click_element',
      snapshotElement: makeElement(),
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('NO_ACTION');
  });

  it('click_element AXPress success reports ax:action and passes through script meta', async () => {
    const { provider } = createProvider({
      responses: {
        'uname -s': { stdout: 'Darwin', stderr: '', exitCode: 0 },
        'press ': {
          stdout: '{"ok":true,"verified":true,"observedChanges":{"pressed":true}}',
          stderr: '',
          exitCode: 0,
        },
      },
    });
    await provider.listApps(DEFAULT_CTX);
    const lease = makeLease();
    const result = await provider.performAction(DEFAULT_CTX, lease, {
      type: 'click_element',
      snapshotElement: makeElement(),
    });
    expect(result.ok).toBe(true);
    expect(result.mechanism).toBe('ax:action');
    expect(result.verified).toBe(true);
    expect(result.observedChanges).toEqual({ pressed: true });
  });

  it('type_text with a textbox snapshotElement sets kAXValueAttribute (no keystroke)', async () => {
    const { provider, mockPool } = createProvider({
      responses: {
        'uname -s': { stdout: 'Darwin', stderr: '', exitCode: 0 },
        'setvalue ': { stdout: '{"ok":true}', stderr: '', exitCode: 0 },
      },
    });
    await provider.listApps(DEFAULT_CTX);
    const lease = makeLease();
    const result = await provider.performAction(DEFAULT_CTX, lease, {
      type: 'type_text',
      text: 'hello world',
      snapshotElement: makeElement({ role: 'textbox' }),
    });
    expect(result.ok).toBe(true);
    const cmd = mockPool.exec.mock.lastCall?.[0] as string;
    expect(cmd).toContain('setvalue 12345 /0/2/5'); // targets the leased app
    expect(cmd).not.toContain('keystroke');
  });

  it('type_text with a non-text element degrades to keystroke', async () => {
    const { provider, mockPool } = createProvider({
      responses: {
        'uname -s': { stdout: 'Darwin', stderr: '', exitCode: 0 },
        '"frontmost"': { stdout: JSON.stringify({ pid: 12345 }), stderr: '', exitCode: 0 },
      },
    });
    await provider.listApps(DEFAULT_CTX);
    const lease = makeLease();
    const result = await provider.performAction(DEFAULT_CTX, lease, {
      type: 'type_text',
      text: 'hello',
      snapshotElement: makeElement({ role: 'button' }),
    });
    expect(result.ok).toBe(true);
    const cmd = mockPool.exec.mock.lastCall?.[0] as string;
    expect(cmd).toContain('keystroke "hello"');
  });

  it('type_text degradation activates the leased app and verifies frontmost before keystroke', async () => {
    // Frontmost check reports false first, true after the activation — the
    // degraded keystroke must only run once the leased app is confirmed
    // frontmost (else the text would land in the user's app).
    let frontmostChecks = 0;
    const execFn = vi.fn().mockImplementation(async (cmd: string) => {
      if (cmd.includes('--server')) return { stdout: '{"ready":true}', stderr: '', exitCode: 0 };
      if (cmd.includes('uname -s')) return { stdout: 'Darwin', stderr: '', exitCode: 0 };
      if (cmd.includes('"frontmost"')) {
        frontmostChecks++;
        return {
          stdout: JSON.stringify({
            results: [
              { pid: frontmostChecks === 1 ? 7777 : frontmostChecks === 2 ? 4242 : 8888 },
              { idleSeconds: 99 },
            ],
          }),
          stderr: '',
          exitCode: 0,
        };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    });
    const provider = new SSHComputerUseProvider({
      sshPool: {
        exec: execFn,
        healthCheck: vi.fn().mockResolvedValue({
          reachable: true,
          deps: { xdotool: true, scrot: true },
        }),
        destroy: vi.fn(),
      } as any,
      ssh: BASE_SSH,
    });
    await provider.listApps(DEFAULT_CTX);
    const lease = makeLease({
      providerState: { pid: 4242, windowId: '0x12345678', display: ':0' },
    });
    const result = await provider.performAction(DEFAULT_CTX, lease, {
      type: 'type_text',
      text: 'abc',
      snapshotElement: makeElement({ role: 'button' }),
    });
    expect(result.ok).toBe(true);
    // Degraded keystroke is a physical/focus fallback route: it must flag the
    // route so the tool layer can advise re-observation. A swap was recorded,
    // so the hand-back outcome is always reported (false: a third app took the
    // foreground, so it was not yanked back).
    expect(result.mechanism).toBe('osascript:physical');
    expect(result.focusStolen).toBe(true);
    expect(result.foregroundRestored).toBe(false);
    const calls = execFn.mock.calls.map((c) => c[0] as string);
    expect(
      calls.some((c) =>
        c.includes('set frontmost of (first process whose unix id is 4242) to true'),
      ),
    ).toBe(true);
    expect(calls.some((c) => c.includes('keystroke "abc"'))).toBe(true);
  });

  it('type_text degradation fails when the leased app cannot be brought frontmost', async () => {
    const { provider } = createProvider({
      responses: {
        'uname -s': { stdout: 'Darwin', stderr: '', exitCode: 0 },
        '"frontmost"': { stdout: JSON.stringify({ pid: 0 }), stderr: '', exitCode: 0 },
      },
    });
    await provider.listApps(DEFAULT_CTX);
    const lease = makeLease({
      providerState: { pid: 4242, windowId: '0x12345678', display: ':0' },
    });
    const result = await provider.performAction(DEFAULT_CTX, lease, {
      type: 'type_text',
      text: 'abc',
      snapshotElement: makeElement({ role: 'button' }),
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('Could not foreground target app');
  });

  it('type_text truncates oversized payloads (64KB cap)', async () => {
    const { provider, mockPool } = createProvider({
      responses: {
        'uname -s': { stdout: 'Darwin', stderr: '', exitCode: 0 },
        '"frontmost"': { stdout: JSON.stringify({ pid: 12345 }), stderr: '', exitCode: 0 },
      },
    });
    await provider.listApps(DEFAULT_CTX);
    const lease = makeLease();
    const huge = 'a'.repeat(80 * 1024);
    const result = await provider.performAction(DEFAULT_CTX, lease, {
      type: 'type_text',
      text: huge,
      snapshotElement: makeElement({ role: 'button' }),
    });
    expect(result.ok).toBe(true);
    const cmd = mockPool.exec.mock.lastCall?.[0] as string;
    // Keystroke command must not carry the full 80KB payload.
    expect(cmd.length).toBeLessThan(70_000);
  });

  it('createLease on macOS extracts the pid via pgrep (no wmctrl/xdotool)', async () => {
    const { provider, mockPool } = createProvider({
      responses: {
        'uname -s': { stdout: 'Darwin', stderr: '', exitCode: 0 },
        "command -v -- 'firefox'": {
          stdout: '/Applications/Firefox.app/Contents/MacOS/firefox',
          stderr: '',
          exitCode: 0,
        },
        "nohup 'firefox'": { stdout: '', stderr: '', exitCode: 0 },
        'pgrep -f -i': { stdout: '12345', stderr: '', exitCode: 0 },
      },
    });

    const lease = await provider.createLease(DEFAULT_CTX, { appName: 'firefox' });

    expect(lease.providerState).toEqual({
      pid: 12345,
      windowId: undefined,
      display: ':0',
    });
    // macOS must not run Linux-only window tooling.
    const allCmds = mockPool.exec.mock.calls.map((call) => call[0]).join('\n');
    expect(allCmds).not.toContain('wmctrl');
    expect(allCmds).not.toContain('xdotool');
    expect(allCmds).toContain('pgrep -f -i');
  });

  it('scroll with snapshotElement prefers AX scroll action; falls back to arrow keys on JXA failure', async () => {
    const { provider, mockPool } = createProvider({
      responses: {
        'uname -s': { stdout: 'Darwin', stderr: '', exitCode: 0 },
        // JXA scroll fails -> degraded arrow keys
        '"frontmost"': { stdout: JSON.stringify({ pid: 12345 }), stderr: '', exitCode: 0 },
        'scroll ': {
          stdout: '{"ok":false,"error":"NO_SCROLLABLE"}',
          stderr: '',
          exitCode: 0,
        },
      },
    });
    await provider.listApps(DEFAULT_CTX);
    const lease = makeLease();
    const result = await provider.performAction(DEFAULT_CTX, lease, {
      type: 'scroll',
      direction: 'down',
      amount: 2,
      snapshotElement: makeElement(),
    });
    expect(result.ok).toBe(true);
    const cmd = mockPool.exec.mock.lastCall?.[0] as string;
    expect(cmd).toContain('key code 125');
    const matches = cmd!.match(/key code 125/g);
    expect(matches).toHaveLength(2);
  });

  it('getAppState tolerates non-JSON osascript output (AX tree unavailable) and returns empty elements', async () => {
    const { provider } = createProvider({
      responses: {
        'uname -s': { stdout: 'Darwin', stderr: '', exitCode: 0 },
        screencapture: { stdout: '', stderr: '', exitCode: 0 },
        'base64 -i': { stdout: 'iVBOR', stderr: '', exitCode: 0 },
        // JXA tree probe returns a non-JSON string like the title probe.
        'tree ': { stdout: 'Finder', stderr: '', exitCode: 0 },
        osascript: { stdout: 'Finder', stderr: '', exitCode: 0 },
      },
    });
    const lease = makeLease({ leaseId: 'test-lease-1' });
    const state = await provider.getAppState(DEFAULT_CTX, lease);
    expect(state.elements).toEqual([]);
  });

  it('getAppState parses AX elements from Swift tool JSON output (role mapping + elementId as path)', async () => {
    const treePayload = {
      ok: true,
      elements: [
        {
          path: '/0',
          role: 'AXButton',
          label: 'OK',
          description: '',
          actions: ['AXPress'],
          enabled: true,
          bounds: { x: 10, y: 20, width: 100, height: 30 },
        },
        {
          path: '/0/1',
          role: 'AXTextField',
          label: '',
          description: '',
          actions: ['AXPress', 'AXSetValue'],
          enabled: true,
          bounds: { x: 10, y: 60, width: 200, height: 22 },
        },
      ],
      truncated: false,
    };
    const { provider } = createProvider({
      responses: {
        'uname -s': { stdout: 'Darwin', stderr: '', exitCode: 0 },
        screencapture: { stdout: 'iVBOR', stderr: '', exitCode: 0 },
        // One merged state request: frontmost, tree, name, windowid.
        '"frontmost"': (cmd: string) => ({
          stdout: axBatch(
            axOpsFromCommand(cmd).map((op) => {
              if (op.startsWith('tree')) return treePayload;
              if (op.startsWith('windowid')) return { id: 0 };
              if (op.startsWith('name')) return { ok: true, name: 'Safari' };
              return { ok: true, pid: 12345, name: 'Finder' };
            }),
          ),
          stderr: '',
          exitCode: 0,
        }),
      },
    });
    const lease = makeLease({ leaseId: 'test-lease-1' });
    const state = await provider.getAppState(DEFAULT_CTX, lease);
    expect(state.elements).toHaveLength(2);
    expect(state.elements[0].elementId).toBe('/0');
    expect(state.elements[0].role).toBe('button');
    expect(state.elements[0].actions).toEqual(['AXPress']);
    expect(state.elements[0].bounds).toEqual({ x: 10, y: 20, width: 100, height: 30 });
    expect(state.elements[1].elementId).toBe('/0/1');
    expect(state.elements[1].role).toBe('textbox');
  });
});

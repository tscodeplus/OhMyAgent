/**
 * Desktop bridge registry — the gateway half of the protocol.
 *
 * Three behaviours are pinned here, each one a bug that used to be invisible:
 *   - `/stop` sends a `cancel` frame and settles the call immediately, so the
 *     command on the user's machine does not outlive the turn that started it;
 *   - a dropped connection fails *its* calls only (the old code rejected every
 *     pending call whenever any desktop disconnected);
 *   - a late `tool_result` cannot resolve an already-settled call twice.
 */

import { describe, it, expect, vi } from 'vitest';
import { DesktopBridgeRegistry } from '../../src/agent/desktop-bridge-registry.js';

/** Minimal stand-in for a `ws` socket: we only need send + event hooks. */
function fakeSocket() {
  const handlers = new Map<string, Array<(...args: unknown[]) => void>>();
  const sent: Array<Record<string, unknown>> = [];
  const ws = {
    readyState: 1,
    send: vi.fn((raw: string) => {
      sent.push(JSON.parse(raw) as Record<string, unknown>);
    }),
    on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    }),
  };
  const emit = (event: string, ...args: unknown[]) => {
    for (const handler of handlers.get(event) ?? []) handler(...args);
  };
  return { ws, sent, emit };
}

function connect(registry: DesktopBridgeRegistry, sessionId: string) {
  const socket = fakeSocket();
  const connectionId = registry.register(socket.ws as never);
  registry.bindSession(connectionId, sessionId);
  return { ...socket, connectionId };
}

const callIdOf = (desktop: ReturnType<typeof fakeSocket>) =>
  desktop.sent.find((msg) => msg.type === 'tool_call')?.id as string;

describe('DesktopBridgeRegistry.callTool', () => {
  it('sends a cancel frame and settles as soon as the turn is stopped', async () => {
    const registry = new DesktopBridgeRegistry();
    const desktop = connect(registry, 'sess-1');
    const controller = new AbortController();

    const call = registry.callTool(
      'sess-1',
      'shell',
      { command: 'sleep 600' },
      60_000,
      controller.signal,
    );
    controller.abort();

    await expect(call).rejects.toMatchObject({ name: 'BridgeCallCancelledError' });
    // The frame is what actually kills the process on the desktop; without it
    // the gateway merely stops waiting.
    const cancel = desktop.sent.find((msg) => msg.type === 'cancel');
    expect(cancel).toBeTruthy();
    expect(cancel!.id).toBe(callIdOf(desktop));
  });

  it('drops a late result instead of settling a cancelled call twice', async () => {
    const registry = new DesktopBridgeRegistry();
    const desktop = connect(registry, 'sess-1');
    const controller = new AbortController();

    const call = registry.callTool('sess-1', 'shell', { command: 'x' }, 60_000, controller.signal);
    controller.abort();
    await expect(call).rejects.toMatchObject({ name: 'BridgeCallCancelledError' });

    // The desktop answers after the abort: nothing is pending any more.
    expect(() =>
      desktop.emit(
        'message',
        JSON.stringify({ type: 'tool_result', id: callIdOf(desktop), ok: true, data: {} }),
      ),
    ).not.toThrow();
  });

  it('does not fail another desktop’s calls when one connection drops', async () => {
    const registry = new DesktopBridgeRegistry();
    const first = connect(registry, 'sess-1');
    const second = connect(registry, 'sess-2');

    const firstCall = registry.callTool('sess-1', 'shell', { command: 'a' }, 60_000);
    const secondCall = registry.callTool('sess-2', 'shell', { command: 'b' }, 60_000);

    // Only the dropped desktop's call may fail.
    second.emit('close');
    await expect(secondCall).rejects.toThrow(/disconnected/);

    // The first desktop is still connected, so its call is still pending and
    // can be answered normally.
    first.emit(
      'message',
      JSON.stringify({
        type: 'tool_result',
        id: callIdOf(first),
        ok: true,
        data: { content: 'ok' },
      }),
    );
    await expect(firstCall).resolves.toMatchObject({ ok: true });
  });

  it('does not send a cancel frame when the signal never aborts', async () => {
    const registry = new DesktopBridgeRegistry();
    const desktop = connect(registry, 'sess-1');
    const controller = new AbortController();

    const call = registry.callTool('sess-1', 'shell', { command: 'x' }, 5_000, controller.signal);
    desktop.emit(
      'message',
      JSON.stringify({
        type: 'tool_result',
        id: callIdOf(desktop),
        ok: true,
        data: { content: 'ok' },
      }),
    );

    await expect(call).resolves.toMatchObject({ ok: true });
    expect(desktop.sent.some((msg) => msg.type === 'cancel')).toBe(false);
  });
});

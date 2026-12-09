import { describe, it, expect, vi } from 'vitest';
import { createCommandDeps } from '../../src/app/composers/feishu-services.js';
import type { AppConfig } from '../../src/app/types.js';
import type { NotesService } from '../../src/notes/service-contract.js';

/**
 * `/note` reaches IM channels through `commandDeps`, which is built once by
 * `createCommandDeps` and shared by every channel extension (Feishu, Telegram,
 * WeChat, QQ read it out of `servicesMap`). It used to live inside
 * `createFeishuServices`, which tied the other channels' slash commands to the
 * Feishu composer running at all.
 *
 * The wiring is a single line, and a single line that can be missing:
 * `handleCommand` treats an absent `notes` dep as "the layer is switched off",
 * so forgetting to pass it does not crash or log — `/note` in a real chat just
 * answers "notes are off" forever while the WebUI works fine. This is the test
 * that fails in that case.
 */

function makeConfig(): AppConfig {
  return {
    feishu: {
      enabled: true,
      appId: 'app',
      appSecret: 'secret',
      allowedUsers: [],
      botName: 'bot',
    },
    tools: { fileRead: { allowedRoots: [], deniedPatterns: [] } },
  } as unknown as AppConfig;
}

function makeServices(notesService?: NotesService) {
  const servicesMap = new Map<string, unknown>();
  const commandDeps = createCommandDeps({
    config: makeConfig(),
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never,
    agentService: {} as never,
    skillRegistry: { getSkills: () => [], load: vi.fn(async () => {}) } as never,
    cronService: {} as never,
    feishuClient: undefined,
    agentManager: { list: () => [], get: () => undefined } as never,
    extensionManager: {} as never,
    servicesMap,
    notesService,
  });
  servicesMap.set('commandDeps', commandDeps);
  return { commandDeps, servicesMap };
}

describe('/note IM wiring', () => {
  it('shares the notes service through commandDeps', () => {
    const notesService = { capture: vi.fn() } as unknown as NotesService;
    const { commandDeps } = makeServices(notesService);

    expect(commandDeps.notes).toBe(notesService);
  });

  it('hands the same object to every IM channel through servicesMap', () => {
    const notesService = { capture: vi.fn() } as unknown as NotesService;
    const { commandDeps, servicesMap } = makeServices(notesService);

    // Telegram, WeChat and QQ do not build their own deps: each extension reads
    // `commandDeps` out of servicesMap (telegram/index.ts:55, wechat/index.ts:48,
    // qq/index.ts:73), so this one entry is what makes `/note` work in all four
    // channels rather than only in Feishu.
    expect(servicesMap.get('commandDeps')).toBe(commandDeps);
    expect((servicesMap.get('commandDeps') as typeof commandDeps).notes).toBe(notesService);
  });

  it('leaves the dep absent when the layer is switched off', () => {
    const { commandDeps } = makeServices(undefined);

    // Absent, not a stub: this is what makes `/note` say "notes are off"
    // instead of forwarding the text to the agent as a question.
    expect(commandDeps.notes).toBeUndefined();
  });
});

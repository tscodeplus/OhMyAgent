// ---------------------------------------------------------------------------
// Bridge tools tests
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { Type } from 'typebox';
import {
  createBridgeTools,
  TOOL_SEARCH_NAME,
  TOOL_DESCRIBE_NAME,
  TOOL_CALL_NAME,
} from '../../../src/tools/tool-search/bridge-tools.js';
import type { AgentTool } from '../../../src/pi-mono/agent/types.js';
import type { ToolSearchConfig } from '../../../src/tools/tool-search/config.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function defaultConfig(overrides: Partial<ToolSearchConfig> = {}): ToolSearchConfig {
  return {
    enabled: 'on',
    thresholdPct: 10,
    searchDefaultLimit: 5,
    maxSearchLimit: 20,
    preselect: 'off',
    ...overrides,
  };
}

function realTool(
  name: string,
  description: string = '',
  resultText: string = `result from ${name}`,
): AgentTool {
  return {
    name,
    label: name,
    description: description || `Tool: ${name}`,
    parameters: Type.Object({ repo: Type.String() }),
    execute: async () => ({ content: [{ type: 'text', text: resultText }], details: {} }),
  };
}

function makeBridgeTools(
  deferredTools: AgentTool[] = [],
  allTools: AgentTool[] = [],
  activated: boolean = true,
) {
  const deferredCatalog = new Map<string, AgentTool>();
  for (const t of deferredTools) {
    deferredCatalog.set(t.name, t);
  }
  return createBridgeTools({
    deferredCatalog,
    allTools: allTools.length > 0 ? allTools : deferredTools,
    config: defaultConfig(),
    activated,
  });
}

// ---------------------------------------------------------------------------
// Structure
// ---------------------------------------------------------------------------

describe('bridge tools structure', () => {
  it('creates exactly 3 bridge tools', () => {
    const tools = makeBridgeTools();
    expect(tools).toHaveLength(3);
  });

  it('bridge tools have the correct names', () => {
    const tools = makeBridgeTools();
    const names = tools.map((t) => t.name);
    expect(names).toContain(TOOL_SEARCH_NAME);
    expect(names).toContain(TOOL_DESCRIBE_NAME);
    expect(names).toContain(TOOL_CALL_NAME);
  });

  it('all bridge tools have execute defined', () => {
    const tools = makeBridgeTools();
    for (const t of tools) {
      expect(typeof t.execute).toBe('function');
      expect(t.parameters).toBeDefined();
      expect(t.description).toBeTruthy();
    }
  });
});

// ---------------------------------------------------------------------------
// tool_search
// ---------------------------------------------------------------------------

describe('tool_search', () => {
  function findSearch(tools: AgentTool[]): AgentTool {
    return tools.find((t) => t.name === TOOL_SEARCH_NAME)!;
  }

  it('returns results for a matching query', async () => {
    const deferred = [
      realTool('github_create_issue', 'Open a new issue in a GitHub repository'),
      realTool('slack_send_message', 'Post a message into a Slack channel'),
    ];
    const bridge = makeBridgeTools(deferred, deferred, true);
    const tool = findSearch(bridge);

    const result = await tool.execute('call1', { query: 'github issue' });
    const text = (result.content[0]! as { type: 'text'; text: string }).text;
    const parsed = JSON.parse(text);
    expect(parsed.matches.length).toBeGreaterThan(0);
    expect(parsed.matches[0].name).toBe('github_create_issue');
  });

  it('returns error when query is empty (matches Hermes behavior)', async () => {
    const deferred = [realTool('tool_a'), realTool('tool_b')];
    const bridge = makeBridgeTools(deferred, deferred, true);
    const tool = findSearch(bridge);

    const result = await tool.execute('call1', { query: '' } as any);
    const text = (result.content[0]! as { type: 'text'; text: string }).text;
    expect(text).toContain('query is required');
  });

  it('returns empty matches for irrelevant query', async () => {
    const deferred = [realTool('tool_a')];
    const bridge = makeBridgeTools(deferred, deferred, true);
    const tool = findSearch(bridge);

    const result = await tool.execute('call1', { query: 'xyzzy_nonexistent' });
    const text = (result.content[0]! as { type: 'text'; text: string }).text;
    const parsed = JSON.parse(text);
    expect(parsed.matches).toEqual([]);
  });

  it('respects limit parameter', async () => {
    const deferred = Array.from({ length: 10 }, (_, i) =>
      realTool(`search_tool_${i}`, `search result tool number ${i}`),
    );
    const bridge = makeBridgeTools(deferred, deferred, true);
    const tool = findSearch(bridge);

    const result = await tool.execute('call1', { query: 'search tool', limit: 3 });
    const text = (result.content[0]! as { type: 'text'; text: string }).text;
    const parsed = JSON.parse(text);
    expect(parsed.matches.length).toBeLessThanOrEqual(3);
  });
});

// ---------------------------------------------------------------------------
// tool_describe
// ---------------------------------------------------------------------------

describe('tool_describe', () => {
  function findDescribe(tools: AgentTool[]): AgentTool {
    return tools.find((t) => t.name === TOOL_DESCRIBE_NAME)!;
  }

  it('returns full schema for a deferrable tool', async () => {
    const deferred = [realTool('cron_create', 'Create a cron job')];
    const bridge = makeBridgeTools(deferred, deferred, true);
    const tool = findDescribe(bridge);

    const result = await tool.execute('call1', { name: 'cron_create' });
    const text = (result.content[0]! as { type: 'text'; text: string }).text;
    const parsed = JSON.parse(text);
    expect(parsed.name).toBe('cron_create');
    expect(parsed.description).toBe('Create a cron job');
    expect(parsed.parameters).toBeDefined();
  });

  it('returns error for a core tool name', async () => {
    const bridge = makeBridgeTools([], [realTool('file_read', 'Read a file')], true);
    const tool = findDescribe(bridge);

    const result = await tool.execute('call1', { name: 'file_read' });
    const text = (result.content[0]! as { type: 'text'; text: string }).text;
    expect(text).toContain('not a deferrable tool');
  });

  it('returns error for non-existent tool', async () => {
    const bridge = makeBridgeTools([], [], true);
    const tool = findDescribe(bridge);

    const result = await tool.execute('call1', { name: 'nonexistent' });
    const text = (result.content[0]! as { type: 'text'; text: string }).text;
    expect(text).toContain('not currently available');
  });

  it('returns error for empty name', async () => {
    const bridge = makeBridgeTools([], [], true);
    const tool = findDescribe(bridge);

    const result = await tool.execute('call1', { name: '' });
    const text = (result.content[0]! as { type: 'text'; text: string }).text;
    expect(text).toContain('name is required');
  });
});

// ---------------------------------------------------------------------------
// tool_call
// ---------------------------------------------------------------------------

describe('tool_call', () => {
  function findCall(tools: AgentTool[]): AgentTool {
    return tools.find((t) => t.name === TOOL_CALL_NAME)!;
  }

  it('delegates to the real tool and returns its result', async () => {
    const deferred = [realTool('cron_create', 'Create cron', 'cron created ok')];
    const bridge = makeBridgeTools(deferred, deferred, true);
    const tool = findCall(bridge);

    const result = await tool.execute('call1', {
      name: 'cron_create',
      arguments: { repo: 'a/b' },
    });
    const text = (result.content[0]! as { type: 'text'; text: string }).text;
    expect(text).toBe('cron created ok');
  });

  it('returns error for core tool name', async () => {
    const bridge = makeBridgeTools([], [realTool('file_read')], true);
    const tool = findCall(bridge);

    const result = await tool.execute('call1', {
      name: 'file_read',
      arguments: {},
    });
    const text = (result.content[0]! as { type: 'text'; text: string }).text;
    expect(text).toContain('not a deferrable tool');
  });

  it('returns error when tool_call tries to invoke itself', async () => {
    const bridge = makeBridgeTools([], [], true);
    const tool = findCall(bridge);

    const result = await tool.execute('call1', {
      name: TOOL_CALL_NAME,
      arguments: {},
    });
    const text = (result.content[0]! as { type: 'text'; text: string }).text;
    expect(text).toContain('cannot invoke itself');
  });

  it('returns error for tool not in deferred catalog', async () => {
    const deferred = [realTool('mcp_github_tool')];
    const bridge = makeBridgeTools(deferred, deferred, true);
    const tool = findCall(bridge);

    const result = await tool.execute('call1', {
      name: 'mcp_nonexistent',
      arguments: {},
    });
    const text = (result.content[0]! as { type: 'text'; text: string }).text;
    expect(text).toContain('not available');
  });

  it('returns error for empty name', async () => {
    const bridge = makeBridgeTools([], [], true);
    const tool = findCall(bridge);

    const result = await tool.execute('call1', {
      name: '',
      arguments: {},
    });
    const text = (result.content[0]! as { type: 'text'; text: string }).text;
    expect(text).toContain('requires a "name"');
  });
});

// ---------------------------------------------------------------------------
// Dynamic description (unlocked tools) — 方案B
// ---------------------------------------------------------------------------

describe('tool_search declaration stability', () => {
  function findSearch(bridge: AgentTool[]): AgentTool {
    return bridge.find((t) => t.name === TOOL_SEARCH_NAME)!;
  }

  function findCall(bridge: AgentTool[]): AgentTool {
    return bridge.find((t) => t.name === TOOL_CALL_NAME)!;
  }

  function resultText(result: { content: unknown[] }): string {
    return (result.content[0]! as { type: 'text'; text: string }).text;
  }

  // Tool declarations are part of the provider prefix cache: one changed byte
  // there was measured to drop a request from 7936 cached tokens to 0. The
  // declaration therefore never renders per-turn state (unlocked list, remaining
  // catalog, judge shortlist) — that state reaches the model through the
  // transcript system message and through tool_search's own results.
  it('never renders the catalog, unlock state or shortlist into the declaration', async () => {
    const bridge = makeBridgeTools([realTool('computer_use'), realTool('memory_rebuild_persona')]);
    const search = findSearch(bridge);
    const before = search.description;

    expect(before).not.toContain('computer_use');
    expect(before).not.toContain('Unlocked');
    expect(before).not.toContain('on-demand tools available');

    await search.execute!(
      '1',
      { query: 'computer use', invoke: true, arguments: { repo: 'x' } },
      undefined,
      undefined,
    );
    expect(search.description).toBe(before);
  });

  it('reports the unlock through the result instead of the declaration', async () => {
    const bridge = makeBridgeTools([realTool('computer_use')]);
    const search = findSearch(bridge);
    const before = search.description;
    const result = await search.execute!(
      '1',
      { query: 'computer use', invoke: true, arguments: { repo: 'x' } },
      undefined,
      undefined,
    );
    expect(resultText(result)).toContain('[invoked computer_use]');
    // The agent loop turns this into the `toolsAdded` transcript message that
    // re-declares the tool.
    expect(result.addedToolNames).toEqual(['computer_use']);
    expect(search.description).toBe(before);
  });

  it('keeps the declaration identical when several tools are unlocked in turn', async () => {
    const bridge = makeBridgeTools([realTool('computer_use'), realTool('memory_rebuild_persona')]);
    const search = findSearch(bridge);
    const before = search.description;
    await search.execute!(
      '1',
      { query: 'computer use', invoke: true, arguments: { repo: 'x' } },
      undefined,
      undefined,
    );
    await search.execute!(
      '2',
      { query: 'memory rebuild persona', invoke: true, arguments: { repo: 'x' } },
      undefined,
      undefined,
    );
    expect(search.description).toBe(before);
    // A later search still excludes the unlocked tool from the candidates.
    const after = await search.execute!('3', { query: 'memory rebuild persona' });
    expect(resultText(after)).toContain('UNLOCKED');
  });

  it('keeps the declaration identical when nothing is left to unlock', async () => {
    const bridge = makeBridgeTools([realTool('only_tool')]);
    const search = findSearch(bridge);
    const before = search.description;
    await search.execute!(
      '1',
      { query: 'only_tool', invoke: true, arguments: { repo: 'x' } },
      undefined,
      undefined,
    );
    expect(search.description).toBe(before);
  });

  it('uses the same declaration whether tool search is activated or not', () => {
    const activated = findSearch(makeBridgeTools([realTool('a')]));
    const plain = findSearch(makeBridgeTools([realTool('a')], [], false));
    expect(plain.description).toBe(activated.description);
    expect(plain.description).toContain('Search available tools by name');
  });

  it('tool_call also registers the unlock without touching the declaration', async () => {
    const bridge = makeBridgeTools([realTool('cron_create')]);
    const search = findSearch(bridge);
    const call = findCall(bridge);
    const before = search.description;
    const result = await call.execute('call1', {
      name: 'cron_create',
      arguments: { repo: 'a/b' },
    });
    expect(result.addedToolNames).toEqual(['cron_create']);
    expect(search.description).toBe(before);
  });

  it('rejects re-invoking an already-unlocked tool via tool_search', async () => {
    const bridge = makeBridgeTools([realTool('computer_use')]);
    const search = findSearch(bridge);
    // 第一次 invoke 解锁并执行
    const first = await search.execute!(
      '1',
      { query: 'computer use', invoke: true, arguments: { repo: 'x' } },
      undefined,
      undefined,
    );
    expect((first.content[0]! as { type: 'text'; text: string }).text).toContain(
      '[invoked computer_use]',
    );
    // 第二次 invoke 同一工具 → 拒绝执行,返回行为矫正错误
    const second = await search.execute!(
      '2',
      { query: 'computer use', invoke: true, arguments: { repo: 'x' } },
      undefined,
      undefined,
    );
    const text = (second.content[0]! as { type: 'text'; text: string }).text;
    expect(text).toContain('[ERROR]');
    expect(text).toContain('UNLOCKED');
    expect(text).toContain('Call');
    expect(text).not.toContain('[invoked');
  });

  it('tool_describe notes when a tool is already unlocked', async () => {
    const bridge = makeBridgeTools([realTool('cron_create')]);
    const search = findSearch(bridge);
    const describe = bridge.find((t) => t.name === TOOL_DESCRIBE_NAME)!;
    await search.execute!(
      '1',
      { query: 'cron', invoke: true, arguments: { repo: 'x' } },
      undefined,
      undefined,
    );
    const result = await describe.execute('d1', { name: 'cron_create' });
    const text = (result.content[0]! as { type: 'text'; text: string }).text;
    expect(text).toContain('UNLOCKED');
    expect(text).toContain('Call it directly');
  });
});

// ---------------------------------------------------------------------------
// Candidate filling + unlocked short-circuit (action #1)
// ---------------------------------------------------------------------------

describe('tool_search candidate filling and unlocked short-circuit', () => {
  function findSearch(bridge: AgentTool[]): AgentTool {
    return bridge.find((t) => t.name === TOOL_SEARCH_NAME)!;
  }

  function findCall(bridge: AgentTool[]): AgentTool {
    return bridge.find((t) => t.name === TOOL_CALL_NAME)!;
  }

  function resultText(result: { content: unknown[] }): string {
    return (result.content[0]! as { type: 'text'; text: string }).text;
  }

  /** Unlock a tool the same way the model does: call it through tool_call. */
  async function unlock(bridge: AgentTool[], name: string): Promise<void> {
    await findCall(bridge).execute('unlock', { name, arguments: { repo: 'a/b' } });
  }

  it('returns the next-best scored candidates after an exact name hit', async () => {
    // 修复前:精确命中只回 1 条;修复后:limit=5 时描述侧次优候选一起返回。
    const deferred = [
      realTool('excel_write_cell', 'Write a value into an Excel cell'),
      realTool('excel_read_range', 'Read a cell range from an Excel sheet'),
      realTool('shell', 'Run a shell command'),
    ];
    const search = findSearch(makeBridgeTools(deferred, deferred, true));

    const parsed = JSON.parse(resultText(await search.execute('1', { query: 'excel_write_cell' })));
    expect(parsed.matches.length).toBe(2);
    expect(parsed.matches.map((m: { name: string }) => m.name)).toEqual([
      'excel_write_cell',
      'excel_read_range',
    ]);
  });

  it('keeps the zero-hit result shape and the concrete hint', async () => {
    const deferred = [realTool('tool_a')];
    const search = findSearch(makeBridgeTools(deferred, deferred, true));

    const text = resultText(await search.execute('1', { query: 'xyzzy_nonexistent' }));
    const parsed = JSON.parse(text);
    expect(parsed.matches).toEqual([]);
    expect(parsed.query).toBe('xyzzy_nonexistent');
    expect(parsed.total_available).toBe(1);
    // hint 必须给出可执行的 JSON 参数示例,不再出现 `arguments={...}` 占位符
    expect(parsed.hint).toContain('tool_describe');
    expect(parsed.hint).toContain('"repo": "owner/name"');
    expect(parsed.hint).not.toContain('arguments={...}');
  });

  it('answers "already callable" for an unlocked tool instead of re-serving it', async () => {
    const deferred = [
      realTool('cron_create', 'Create a cron job'),
      realTool('cron_list', 'List cron jobs'),
    ];
    const bridge = makeBridgeTools(deferred, deferred, true);
    const search = findSearch(bridge);
    await unlock(bridge, 'cron_create');

    const text = resultText(await search.execute('2', { query: 'cron_create' }));
    expect(text).not.toContain('[ERROR]');
    const parsed = JSON.parse(text);
    expect(parsed.unlocked).toBe('cron_create');
    expect(parsed.note).toContain('UNLOCKED');
    expect(parsed.note).toContain("Call 'cron_create' directly");
    // 不再作为候选重新发放,但仍给出其余未解锁候选
    expect(parsed.matches.map((m: { name: string }) => m.name)).toEqual(['cron_list']);
  });

  it('keeps other deferred tools searchable after the short-circuit', async () => {
    const deferred = [
      realTool('cron_create', 'Create a cron job'),
      realTool('cron_list', 'List cron jobs'),
    ];
    const bridge = makeBridgeTools(deferred, deferred, true);
    const search = findSearch(bridge);
    await unlock(bridge, 'cron_create');
    await search.execute('2', { query: 'cron_create' });

    const parsed = JSON.parse(resultText(await search.execute('3', { query: 'cron_list' })));
    expect(parsed.unlocked).toBeUndefined();
    expect(parsed.matches[0].name).toBe('cron_list');
  });

  it('keeps the deterministic ERROR for invoke=true on an unlocked tool', async () => {
    const bridge = makeBridgeTools([realTool('cron_create', 'Create a cron job')]);
    const search = findSearch(bridge);
    await unlock(bridge, 'cron_create');

    const text = resultText(
      await search.execute('2', { query: 'cron_create', invoke: true, arguments: { repo: 'x' } }),
    );
    expect(text).toContain('[ERROR]');
    expect(text).toContain('UNLOCKED');
    expect(text).not.toContain('[invoked');
  });
});

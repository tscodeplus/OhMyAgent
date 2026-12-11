/**
 * The four harness adapters (MyDocs/BOT_FEATURE_PLAN.md §7.3, §7.4).
 *
 * Two properties are worth more than the happy path:
 *
 *  - `buildArgv` matches the flags verified against each CLI's `--help`, because
 *    those flags are the difference between a job and a hang;
 *  - `parseLine` returns `null` for anything it does not recognise. Version skew
 *    between the four CLIs and this repo is normal, and one unknown JSON line may
 *    not kill a 20-minute job.
 */

import { describe, expect, it } from 'vitest';
import {
  getHarnessAdapter,
  isWorkerHarnessId,
  listHarnessAdapters,
} from '../../src/bots/adapter-registry';
import { parseCodexLine } from '../../src/bots/adapters/codex';
import { parseClaudeLine } from '../../src/bots/adapters/claude';
import { parsePiLine } from '../../src/bots/adapters/pi';
import { parseDshLine } from '../../src/bots/adapters/dsh';
import {
  findSessionRef,
  parseGenericEventLine,
  summarizeTail,
} from '../../src/bots/adapters/shared';

/** Fixtures are single lines exactly as the CLI writes them (one JSON per line). */
const CODEX_LINES = {
  message: '{"id":"0","msg":{"type":"agent_message","message":"fixed the type error"}}',
  reasoning: '{"id":"1","msg":{"type":"agent_reasoning","text":"reading src/checkout.ts"}}',
  started: '{"id":"2","msg":{"type":"task_started"}}',
  complete: '{"id":"3","msg":{"type":"task_complete"}}',
  session: '{"id":"4","msg":{"type":"session_configured","session_id":"019a-codex"}}',
  itemForm: '{"type":"item.completed","item":{"type":"agent_message","text":"done"}}',
};

const CLAUDE_LINES = {
  init: '{"type":"system","subtype":"init","session_id":"9f2c-uuid","tools":["Bash"]}',
  assistant:
    '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"running tests"},{"type":"text","text":"3/7"}]}}',
  toolResult:
    '{"type":"user","message":{"role":"user","content":[{"type":"tool_result","content":"ok"}]}}',
  result:
    '{"type":"result","subtype":"success","is_error":false,"result":"all green","session_id":"9f2c-uuid"}',
};

describe('harness adapter registry', () => {
  it('lists the harnesses the plan supports, in a stable order', () => {
    // `exec` is not an agent CLI: it runs one PowerShell script. It is in the same
    // table because the plane, the runner flags and the WebUI's harness list all
    // read one list, and a second vocabulary would drift.
    expect(listHarnessAdapters().map((adapter) => adapter.id)).toEqual([
      'codex',
      'claude',
      'pi',
      'dsh',
      'exec',
    ]);
  });

  it('rejects ids it does not implement, without walking the prototype chain', () => {
    expect(isWorkerHarnessId('codex')).toBe(true);
    expect(isWorkerHarnessId('workbuddy')).toBe(false);
    expect(isWorkerHarnessId('toString')).toBe(false);
    expect(getHarnessAdapter('toString')).toBeUndefined();
  });

  it('every adapter implements the whole contract', () => {
    for (const adapter of listHarnessAdapters()) {
      expect(typeof adapter.buildArgv).toBe('function');
      expect(typeof adapter.parseLine).toBe('function');
      expect(typeof adapter.extractSessionId).toBe('function');
      expect(typeof adapter.summarize).toBe('function');
    }
  });
});

describe('codex adapter', () => {
  const adapter = getHarnessAdapter('codex')!;

  it('builds `exec --json -C <cwd> -` with the prompt on stdin', () => {
    expect(adapter.buildArgv({ cwd: 'E:/Code/shop' })).toEqual([
      'exec',
      '--json',
      '-C',
      'E:/Code/shop',
      '-',
    ]);
  });

  it('resumes through the `exec resume <id>` subcommand', () => {
    const argv = adapter.buildArgv({ cwd: 'E:/Code/shop', resume: '019a-codex' });
    expect(argv.slice(0, 3)).toEqual(['exec', 'resume', '019a-codex']);
    expect(argv).not.toContain('-C');
  });

  it('maps agent messages to output and reasoning to progress', () => {
    expect(parseCodexLine(CODEX_LINES.message)).toEqual({
      type: 'output',
      text: 'fixed the type error',
    });
    expect(parseCodexLine(CODEX_LINES.reasoning)).toEqual({
      type: 'progress',
      text: 'reading src/checkout.ts',
    });
    expect(parseCodexLine(CODEX_LINES.started)?.type).toBe('progress');
    expect(parseCodexLine(CODEX_LINES.complete)?.type).toBe('final');
  });

  it('reads the newer `item.completed` envelope too', () => {
    expect(parseCodexLine(CODEX_LINES.itemForm)).toEqual({ type: 'output', text: 'done' });
  });

  /**
   * Codex reports its shell steps as `item.started` / `item.completed` and says
   * nothing else while it runs them in parallel — the shape that made a 7-minute
   * sweep look like a dead job.
   */
  it('turns a command_execution item into a progress line', () => {
    // Built with JSON.stringify, not a literal: the command carries both quote
    // kinds, and an escaped one inside a JS string is not JSON any more.
    const started = JSON.stringify({
      type: 'item.started',
      item: {
        id: 'item_1',
        type: 'command_execution',
        command: `"pwsh.exe" -Command 'npm  ls -g --depth=0'`,
        status: 'in_progress',
      },
    });
    expect(parseCodexLine(started)).toEqual({
      type: 'progress',
      text: `codex: "pwsh.exe" -Command 'npm ls -g --depth=0'`,
    });

    const completed = JSON.stringify({
      type: 'item.completed',
      item: { type: 'command_execution', command: 'npm ls -g', exit_code: 0 },
    });
    expect(parseCodexLine(completed)).toEqual({
      type: 'progress',
      text: 'codex: npm ls -g → exit 0',
    });
  });

  it('keeps a long command line to one short progress row', () => {
    const command = `"pwsh.exe" -Command '${'Get-ItemProperty '.repeat(20)}'`;
    const event = parseCodexLine(
      JSON.stringify({ type: 'item.started', item: { type: 'command_execution', command } }),
    );

    expect(event?.type).toBe('progress');
    expect(event?.text?.length).toBeLessThanOrEqual('codex: '.length + 120);
  });

  it('extracts the session id from the config event', () => {
    expect(parseCodexLine(CODEX_LINES.session)).toEqual({
      type: 'session',
      sessionRef: '019a-codex',
    });
  });

  it('returns null for prose and for unknown JSON instead of throwing', () => {
    expect(parseCodexLine('codex-cli 0.9.0 starting')).toBeNull();
    expect(parseCodexLine('{"id":"9","msg":{"type":"brand_new_event"}}')).toBeNull();
    expect(parseCodexLine('{"truncated"')).toBeNull();
  });
});

describe('claude adapter', () => {
  const adapter = getHarnessAdapter('claude')!;

  it('builds `-p --output-format stream-json --verbose`', () => {
    expect(adapter.buildArgv({ cwd: '/tmp/x' })).toEqual([
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
    ]);
    expect(adapter.buildArgv({ cwd: '/tmp/x', resume: '9f2c-uuid' })).toContain('--resume');
  });

  it('takes the session uuid from system/init', () => {
    expect(parseClaudeLine(CLAUDE_LINES.init)).toEqual({
      type: 'session',
      sessionRef: '9f2c-uuid',
    });
  });

  it('joins the assistant content blocks into one output event', () => {
    expect(parseClaudeLine(CLAUDE_LINES.assistant)).toEqual({
      type: 'output',
      text: 'running tests\n3/7',
    });
  });

  it('treats a tool result as noise and the result line as final', () => {
    expect(parseClaudeLine(CLAUDE_LINES.toolResult)).toBeNull();
    const final = parseClaudeLine(CLAUDE_LINES.result);
    expect(final?.type).toBe('final');
    expect(final?.text).toBe('all green');
  });

  it('returns null for unknown types', () => {
    expect(parseClaudeLine('{"type":"rate_limit_event"}')).toBeNull();
    expect(parseClaudeLine('warning: proxy env ignored')).toBeNull();
  });
});

describe('pi and dsh adapters', () => {
  it('build their verified argv shapes', () => {
    expect(getHarnessAdapter('pi')!.buildArgv({ cwd: '/w' })).toEqual(['-p', '--mode', 'json']);
    expect(getHarnessAdapter('pi')!.buildArgv({ cwd: '/w', resume: 's-1' })).toEqual([
      '-p',
      '--mode',
      'json',
      '--session-id',
      's-1',
    ]);
    expect(getHarnessAdapter('dsh')!.buildArgv({ cwd: '/w' })).toEqual([
      '--profile',
      'headless',
      '--json',
    ]);
    expect(getHarnessAdapter('dsh')!.buildArgv({ cwd: '/w', resume: 's-2' })).toContain(
      '--session-id',
    );
  });

  it('map the generic event vocabulary onto the four kinds', () => {
    expect(parsePiLine('{"type":"session_started","session_id":"p-1"}')).toEqual({
      type: 'session',
      sessionRef: 'p-1',
    });
    expect(parsePiLine('{"type":"tool_call","text":"grep -r foo"}')?.type).toBe('progress');
    expect(parsePiLine('{"type":"message","text":"reading files"}')).toEqual({
      type: 'output',
      text: 'reading files',
    });
    expect(parsePiLine('{"type":"result","text":"ok"}')?.type).toBe('final');
    expect(parseDshLine('{"type":"done"}')?.type).toBe('final');
  });

  it('drop lines they cannot read', () => {
    expect(parsePiLine('not json at all')).toBeNull();
    expect(parsePiLine('{"type":"telemetry","n":3}')).toBeNull();
    expect(parseDshLine('{"session_id":')).toBeNull();
    expect(parseDshLine('[1,2,3]')).toBeNull();
  });
});

describe('shared adapter helpers', () => {
  it('finds a session id nested in a wrapper object', () => {
    expect(findSessionRef({ data: { meta: { conversation_id: 'c-9' } } })).toBe('c-9');
    expect(findSessionRef({ nothing: 'here' })).toBeUndefined();
  });

  it('falls back to a session event when the line only carries the id', () => {
    expect(parseGenericEventLine('{"payload":{"sessionId":"x-1"}}')).toEqual({
      type: 'session',
      sessionRef: 'x-1',
    });
  });

  it('summarizes to the last five non-empty lines, capped', () => {
    const tail = ['a', '', 'b', 'c', 'd', 'e', 'f'].join('\n');
    expect(summarizeTail(tail)).toBe('b\nc\nd\ne\nf');
    expect(summarizeTail('   \n\n  ')).toBe('');
    expect(summarizeTail('x'.repeat(2_000)).length).toBe(600);
  });
});

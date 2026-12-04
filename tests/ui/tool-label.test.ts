import { describe, it, expect } from 'vitest';
import { describeToolCall, formatToolDuration } from '../../ui/src/utils/toolLabel';

/**
 * The activity strip and the history tool rows are one line each, so the digest
 * is what makes them readable: "read chat-stream-hub.ts", not a JSON blob. The
 * contract is deliberately loose (any tool, including unknown MCP ones, must
 * produce something sane) — these cases pin the parts that used to be wrong.
 */
describe('describeToolCall', () => {
  it('names the subject of a call, not its whole argument object', () => {
    expect(describeToolCall('bash', { command: 'pnpm test --filter x', timeout: 30000 })).toBe(
      'pnpm test --filter x',
    );
    expect(describeToolCall('file_read', { path: '/e/Code/proj/src/app.ts' })).toBe(
      '/e/Code/proj/src/app.ts',
    );
    expect(describeToolCall('web_search', { query: 'sqlite vec' })).toBe('sqlite vec');
  });

  it('accepts snake_case and camelCase file arguments', () => {
    expect(describeToolCall('read', { file_path: 'a/b.ts' })).toBe('a/b.ts');
    expect(describeToolCall('edit', { filePath: '/x/y.ts', oldText: 'old' })).toBe('/x/y.ts');
  });

  it('falls back to the first string argument for an unknown tool', () => {
    // MCP tools have arbitrary schemas; a blank row is worse than a first guess.
    expect(describeToolCall('mcp__github__create_issue', { repo: 'acme/web', body: 'boom' })).toBe(
      'acme/web',
    );
  });

  it('collapses whitespace and clips a long subject', () => {
    const label = describeToolCall('bash', { command: 'echo\n\n  "a"\t"b"' });
    expect(label).toBe('echo "a" "b"');

    const long = describeToolCall('bash', { command: 'x'.repeat(200) });
    expect(long.length).toBeLessThanOrEqual(80);
    expect(long.endsWith('…')).toBe(true);
  });

  it('returns an empty label rather than junk when there is nothing to say', () => {
    expect(describeToolCall('noop', {})).toBe('');
    expect(describeToolCall('noop', null)).toBe('');
    expect(describeToolCall('noop', { n: 42 })).toBe('');
  });
});

describe('formatToolDuration', () => {
  it('scales from milliseconds to minutes', () => {
    expect(formatToolDuration(0)).toBe('0ms');
    expect(formatToolDuration(420)).toBe('420ms');
    expect(formatToolDuration(12_400)).toBe('12.4s');
    expect(formatToolDuration(130_000)).toBe('2m10s');
  });

  it('never renders a negative or non-finite duration', () => {
    expect(formatToolDuration(-1)).toBe('');
    expect(formatToolDuration(Number.NaN)).toBe('');
  });
});

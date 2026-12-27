import { describe, expect, it } from 'vitest';
import {
  buildTaskDigest,
  extractTaskFacts,
  validateSpokenFacts,
} from '../../src/voice/dialogue/facts.js';

describe('extractTaskFacts', () => {
  it('extracts repo-relative, Windows, and bare filename paths plus numeric tokens in order', () => {
    const finalText = [
      'Updated src/pay/retry.ts and config.yaml; mirrored to C:\\Users\\me\\app.db.',
      'Retry limit changed from 3 to 1 (100% pass, 3.5% error).',
      'Checked src/pay/retry.ts and 3 again.',
    ].join('\n');

    const facts = extractTaskFacts(finalText);
    expect(facts.files).toEqual(['src/pay/retry.ts', 'config.yaml', 'C:\\Users\\me\\app.db']);
    expect(facts.numbers).toEqual(['3', '1', '100%', '3.5%']);
  });

  it('extracts facts from tool trace summaries and ignores digits inside paths', () => {
    const facts = extractTaskFacts('Inspected src/v2/retry3.ts and retried 2 times.', [
      { argsSummary: 'path=src/lib/retry.ts lines=12' },
      { resultSummary: 'config.yaml updated; 4 tests passed' },
    ]);

    expect(facts.files).toEqual(['src/v2/retry3.ts', 'src/lib/retry.ts', 'config.yaml']);
    expect(facts.numbers).toEqual(['2', '12', '4']);
  });

  it('handles empty input and deduplicates repeated tokens', () => {
    expect(extractTaskFacts('')).toEqual({ files: [], numbers: [] });
    expect(extractTaskFacts('src/a.ts config.json src/a.ts 7 7 src/a.ts')).toEqual({
      files: ['src/a.ts', 'config.json'],
      numbers: ['7'],
    });
  });
});

describe('validateSpokenFacts', () => {
  it('accepts spoken text whose paths and numbers are backed by facts', () => {
    const facts = { files: ['src/pay/retry.ts'], numbers: ['3', '1'] };
    const result = validateSpokenFacts('我把 src/pay/retry.ts 的重试上限从 3 次改成 1 次。', facts);
    expect(result).toEqual({ ok: true, violations: [] });
  });

  it('rejects unbacked paths and numbers', () => {
    const facts = { files: ['src/pay/retry.ts'], numbers: ['3', '1'] };
    const result = validateSpokenFacts('我把 src/pay/other.ts 改成了 5 次。', facts);
    expect(result.ok).toBe(false);
    expect(result.violations).toHaveLength(2);
    expect(result.violations.some((item) => item.includes('src/pay/other.ts'))).toBe(true);
    expect(result.violations.some((item) => item.includes('5'))).toBe(true);
  });

  it('allows tokens that appear verbatim in screen text', () => {
    const facts = { files: [], numbers: [] };
    const screenText = 'Wrote build/output.json with 99 lines.';
    const result = validateSpokenFacts(
      '结果写到了 build/output.json，共 99 行。',
      facts,
      screenText,
    );
    expect(result.ok).toBe(true);
    expect(result.violations).toEqual([]);
  });

  it('does not treat digits inside an approved path as separate unbacked numbers', () => {
    const facts = { files: ['src/v2/retry3.ts'], numbers: [] };
    expect(validateSpokenFacts('见 src/v2/retry3.ts。', facts)).toEqual({
      ok: true,
      violations: [],
    });
  });
});

describe('buildTaskDigest', () => {
  it('builds a success digest with facts, tool traces, and screen metadata', () => {
    const digest = buildTaskDigest({
      turnId: 'turn-1',
      status: 'success',
      finalText: 'Changed src/pay/retry.ts from 3 to 1.',
      toolTraces: [
        {
          toolName: 'file_write',
          argsSummary: 'src/pay/retry.ts',
          resultSummary: 'wrote 1 file',
          isError: false,
        },
      ],
      messageId: 'msg-1',
      hasDetails: true,
    });

    expect(digest).toEqual({
      turnId: 'turn-1',
      status: 'success',
      facts: { files: ['src/pay/retry.ts'], numbers: ['3', '1'] },
      screen: { messageId: 'msg-1', hasDetails: true },
    });
  });

  it('defaults hasDetails from non-empty final text and omits messageId when absent', () => {
    const empty = buildTaskDigest({
      turnId: 'turn-2',
      status: 'error',
      finalText: '',
    });
    expect(empty.facts).toEqual({ files: [], numbers: [] });
    expect(empty.screen).toEqual({ hasDetails: false });
    expect(empty.screen.messageId).toBeUndefined();

    const withText = buildTaskDigest({
      turnId: 'turn-3',
      status: 'aborted',
      finalText: 'Aborted config.yaml update.',
    });
    expect(withText.screen).toEqual({ hasDetails: true });
    expect(withText.facts.files).toEqual(['config.yaml']);
  });
});

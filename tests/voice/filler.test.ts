import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  classifyToolFiller,
  FillerScheduler,
  FILLER_CATALOG,
  resolveFillerLanguage,
  selectFiller,
  type FillerKey,
  type FillerReason,
} from '../../src/voice/filler.js';

describe('filler catalog', () => {
  it('has zh-CN and en catalogs with distinct phrases', () => {
    expect(resolveFillerLanguage('zh-CN')).toBe('zh-CN');
    expect(resolveFillerLanguage('en-US')).toBe('en');
    expect(FILLER_CATALOG['zh-CN'].thinking.length).toBeGreaterThan(1);
    expect(FILLER_CATALOG.en.thinking.length).toBeGreaterThan(1);
    expect(FILLER_CATALOG['zh-CN'].thinking[0]).not.toBe(FILLER_CATALOG.en.thinking[0]);
    for (const key of Object.keys(FILLER_CATALOG['zh-CN']) as FillerKey[]) {
      const zh = FILLER_CATALOG['zh-CN'][key];
      const en = FILLER_CATALOG.en[key];
      expect(zh.length).toBeGreaterThanOrEqual(4);
      expect(en.length).toBeGreaterThanOrEqual(3);
      expect(new Set(zh).size).toBe(zh.length);
      expect(new Set(en).size).toBe(en.length);
    }
  });

  it('classifies tool categories without leaking tool names', () => {
    expect(classifyToolFiller('web_search')).toBe('tool_search');
    expect(classifyToolFiller('bash')).toBe('tool_shell');
    expect(classifyToolFiller('computer_use')).toBe('tool_screen');
    expect(classifyToolFiller('read_file')).toBe('tool_file');
    expect(classifyToolFiller('memory_search')).toBe('tool_memory');
    expect(classifyToolFiller('image_ocr')).toBe('tool_media');
    expect(classifyToolFiller('mystery_tool')).toBe('tool_generic');
    for (const key of Object.keys(FILLER_CATALOG['zh-CN']) as FillerKey[]) {
      for (const phrase of FILLER_CATALOG['zh-CN'][key]) {
        expect(phrase).not.toContain('web_search');
        expect(phrase).not.toContain('computer_use');
        expect(phrase).not.toContain('memory_search');
      }
    }
  });

  it('uses the conversational first phrase for tool_search', () => {
    expect(FILLER_CATALOG['zh-CN'].tool_search[0]).toBe('我搜索一下');
  });

  it('dedupes selected phrases', () => {
    const used = new Set<string>();
    const first = selectFiller('zh-CN', 'tool_search', used)!;
    used.add(first);
    const second = selectFiller('zh-CN', 'tool_search', used)!;
    expect(second).not.toBe(first);
  });
});

describe('FillerScheduler', () => {
  let emitted: Array<{ text: string; key: FillerKey; reason: FillerReason }>;
  let scheduler: FillerScheduler;

  const makeScheduler = (
    overrides: Partial<ConstructorParameters<typeof FillerScheduler>[0]> = {},
  ) =>
    new FillerScheduler({
      enabled: true,
      firstDelayMs: 900,
      progressIntervalMs: 12000,
      maxPerTurn: 3,
      language: 'zh-CN',
      onFiller: (text, key, reason) => emitted.push({ text, key, reason }),
      ...overrides,
    });

  beforeEach(() => {
    vi.useFakeTimers();
    emitted = [];
    scheduler = makeScheduler();
  });

  afterEach(() => {
    scheduler.dispose();
    vi.useRealTimers();
  });

  it('emits the first filler after firstDelayMs', () => {
    scheduler.startTurn();
    vi.advanceTimersByTime(899);
    expect(emitted).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(emitted).toHaveLength(1);
    expect(emitted[0].reason).toBe('thinking');
    expect(emitted[0].text).toBe(FILLER_CATALOG['zh-CN'].thinking[0]);
  });

  it('rotates across turns and honors a per-call seed', () => {
    scheduler.startTurn();
    vi.advanceTimersByTime(900);
    expect(emitted[0].text).toBe(FILLER_CATALOG['zh-CN'].thinking[0]);
    scheduler.onTurnEnd();
    scheduler.startTurn();
    vi.advanceTimersByTime(900);
    expect(emitted[1].text).toBe(FILLER_CATALOG['zh-CN'].thinking[1]);
    scheduler.dispose();

    emitted = [];
    const seeded = makeScheduler({ rotationSeed: 2 });
    scheduler = seeded;
    seeded.startTurn();
    vi.advanceTimersByTime(900);
    expect(emitted[0].text).toBe(FILLER_CATALOG['zh-CN'].thinking[2]);
  });

  it('cancels the first filler when speakable answer text arrives first', () => {
    scheduler.startTurn();
    vi.advanceTimersByTime(300);
    scheduler.onSpeakableText();
    vi.advanceTimersByTime(5000);
    expect(emitted).toHaveLength(0);
  });

  it('uses the tool category for the first filler', () => {
    scheduler.startTurn();
    scheduler.onToolStart('bash');
    vi.advanceTimersByTime(900);
    expect(emitted).toHaveLength(1);
    expect(emitted[0].key).toBe('tool_shell');
    expect(emitted[0].text).toBe(FILLER_CATALOG['zh-CN'].tool_shell[0]);
  });

  it('emits periodic progress fillers and respects maxPerTurn', () => {
    scheduler.startTurn();
    vi.advanceTimersByTime(900); // first filler = 1
    scheduler.onToolStart('bash');
    vi.advanceTimersByTime(12000); // progress = 2
    vi.advanceTimersByTime(12000); // progress = 3
    vi.advanceTimersByTime(12000); // capped
    expect(emitted).toHaveLength(3);
    expect(new Set(emitted.map((e) => e.text)).size).toBe(3);
    expect(emitted.slice(1).every((e) => e.reason === 'progress')).toBe(true);
  });

  it('delays a retry filler, cancels it on answer text, and speaks once', () => {
    scheduler.dispose();
    scheduler = makeScheduler({ kinds: { thinking: false } });
    scheduler.startTurn();
    scheduler.onRetry({ scope: 'retry', attempt: 1, delayMs: 2000, reason: 'transient' });
    vi.advanceTimersByTime(1499);
    expect(emitted.filter((e) => e.reason === 'retry')).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(emitted.filter((e) => e.reason === 'retry')).toHaveLength(1);
    expect(emitted[0].text).toBe(FILLER_CATALOG['zh-CN'].retry[0]);
    scheduler.onRetry({ scope: 'retry', attempt: 2, delayMs: 4000, reason: 'rate_limit' });
    vi.advanceTimersByTime(5000);
    expect(emitted.filter((e) => e.reason === 'retry')).toHaveLength(1);
  });

  it('suppresses the retry filler for a fast first-attempt 429', () => {
    scheduler.dispose();
    scheduler = makeScheduler({ kinds: { thinking: false } });
    scheduler.startTurn();
    scheduler.onRetry({ scope: 'retry', attempt: 1, delayMs: 2000, reason: 'rate_limit' });
    vi.advanceTimersByTime(10_000);
    expect(emitted.filter((e) => e.reason === 'retry')).toHaveLength(0);
    // A second retry of the same turn does deserve a delayed announcement.
    scheduler.onRetry({ scope: 'retry', attempt: 2, delayMs: 4000, reason: 'rate_limit' });
    vi.advanceTimersByTime(1500);
    expect(emitted.filter((e) => e.reason === 'retry')).toHaveLength(1);
  });

  it('announces a long first-attempt rate-limit backoff instead of hard-silencing it', () => {
    scheduler.dispose();
    scheduler = makeScheduler({ kinds: { thinking: false } });
    scheduler.startTurn();
    // First attempt, but the planned backoff is long (real dead-air): the
    // fast-blip silence must not apply; the grace timer still delays speech.
    scheduler.onRetry({ scope: 'retry', attempt: 1, delayMs: 8000, reason: 'rate_limit' });
    vi.advanceTimersByTime(1499);
    expect(emitted.filter((e) => e.reason === 'retry')).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(emitted.filter((e) => e.reason === 'retry')).toHaveLength(1);
  });

  it('announces timeout and fallback retries immediately', () => {
    scheduler.dispose();
    scheduler = makeScheduler({ kinds: { thinking: false } });
    scheduler.startTurn();
    scheduler.onRetry({ scope: 'retry', attempt: 1, delayMs: 2000, reason: 'timeout' });
    expect(emitted.filter((e) => e.reason === 'retry')).toHaveLength(1);

    const beforeFallback = emitted.filter((e) => e.reason === 'retry').length;
    scheduler.dispose();
    scheduler = makeScheduler({ kinds: { thinking: false } });
    scheduler.startTurn();
    scheduler.onRetry({ scope: 'fallback', attempt: 2, delayMs: 0, reason: 'rate_limit' });
    expect(emitted.filter((e) => e.reason === 'retry')).toHaveLength(beforeFallback + 1);
  });

  it('cancels a delayed retry filler when answer text or turn end arrives', () => {
    scheduler.dispose();
    scheduler = makeScheduler({ kinds: { thinking: false } });
    scheduler.startTurn();
    scheduler.onRetry({ scope: 'retry', attempt: 2, delayMs: 4000, reason: 'rate_limit' });
    vi.advanceTimersByTime(500);
    scheduler.onSpeakableText();
    vi.advanceTimersByTime(5000);
    expect(emitted.filter((e) => e.reason === 'retry')).toHaveLength(0);

    scheduler.dispose();
    scheduler = makeScheduler({ kinds: { thinking: false } });
    scheduler.startTurn();
    scheduler.onRetry({ scope: 'retry', attempt: 2, delayMs: 4000, reason: 'rate_limit' });
    vi.advanceTimersByTime(500);
    scheduler.onTurnEnd();
    vi.advanceTimersByTime(5000);
    expect(emitted.filter((e) => e.reason === 'retry')).toHaveLength(0);
  });

  it('suppresses filler while paused in waiting_user and resumes', () => {
    scheduler.startTurn();
    scheduler.setPaused(true);
    vi.advanceTimersByTime(2000);
    expect(emitted).toHaveLength(0);
    scheduler.setPaused(false);
    vi.advanceTimersByTime(900);
    expect(emitted).toHaveLength(1);
  });

  it('resets count/dedupe/timers on barge-in but leaves already emitted output', () => {
    scheduler.startTurn();
    vi.advanceTimersByTime(900);
    expect(emitted).toHaveLength(1);
    const firstText = emitted[0].text;
    scheduler.onBargeIn();
    scheduler.onPhase('reasoning');
    vi.advanceTimersByTime(900);
    expect(emitted).toHaveLength(2);
    expect(emitted[1].text).toBe(firstText);
  });

  it('disables only the configured filler kinds', () => {
    scheduler.dispose();
    scheduler = makeScheduler({ kinds: { thinking: false } });

    scheduler.startTurn();
    vi.advanceTimersByTime(900);
    expect(emitted).toHaveLength(0);

    scheduler.onToolStart('bash');
    vi.advanceTimersByTime(900);
    expect(emitted).toHaveLength(1);
    expect(emitted[0].key).toBe('tool_shell');
    expect(emitted[0].reason).toBe('tool');

    vi.advanceTimersByTime(12000);
    expect(emitted).toHaveLength(2);
    expect(emitted[1].reason).toBe('progress');
  });

  it('can disable tool and progress independently while keeping thinking', () => {
    scheduler.dispose();
    scheduler = makeScheduler({ kinds: { tool: false, progress: false } });

    scheduler.startTurn();
    scheduler.onToolStart('bash');
    vi.advanceTimersByTime(900);
    expect(emitted).toHaveLength(1);
    // Thinking was already pending and enabled, so it still wins.
    expect(emitted[0].reason).toBe('thinking');
    vi.advanceTimersByTime(24000);
    expect(emitted).toHaveLength(1);
  });

  it('suppresses the retry filler when retry is disabled', () => {
    scheduler.dispose();
    scheduler = makeScheduler({ kinds: { retry: false } });
    scheduler.startTurn();
    scheduler.onRetry();
    scheduler.onRetry();
    vi.advanceTimersByTime(5000);
    expect(emitted.filter((e) => e.reason === 'retry')).toHaveLength(0);
  });

  it('clears timers on turn end and dispose', () => {
    scheduler.startTurn();
    scheduler.onTurnEnd();
    vi.advanceTimersByTime(5000);
    expect(emitted).toHaveLength(0);
  });

  it('suppresses tool, progress and retry fillers once answer text has started', () => {
    scheduler.startTurn();
    vi.advanceTimersByTime(900); // first thinking filler = 1
    expect(emitted).toHaveLength(1);
    scheduler.onSpeakableText();
    scheduler.onPhase('tool', 'bash');
    scheduler.onToolStart('web_search');
    scheduler.onRetry();
    vi.advanceTimersByTime(30_000);
    expect(emitted).toHaveLength(1);
  });

  it('does not start a new progress timer after an answer interrupted tool progress', () => {
    scheduler.startTurn();
    vi.advanceTimersByTime(900); // first filler = 1
    scheduler.onToolStart('bash');
    vi.advanceTimersByTime(12_000); // progress = 2
    expect(emitted).toHaveLength(2);
    scheduler.onSpeakableText();
    scheduler.onToolStart('bash');
    vi.advanceTimersByTime(24_000);
    expect(emitted).toHaveLength(2);
  });

  it('suppresses an already pending first filler and retry after answer starts', () => {
    scheduler.startTurn();
    scheduler.onToolStart('bash');
    vi.advanceTimersByTime(300);
    scheduler.onSpeakableText();
    scheduler.onRetry();
    vi.advanceTimersByTime(30_000);
    expect(emitted).toHaveLength(0);
  });
});

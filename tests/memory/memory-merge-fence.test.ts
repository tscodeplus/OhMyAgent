/**
 * `parseMergedContent` — fenced JSON output must be unwrapped, not stored.
 *
 * The Termux corpus contained a memory row whose content was the raw
 * ```` ```json {"mergedContent": …} ```` ```` fence: the old parser fed the
 * fenced text to JSON.parse, failed, and returned the whole thing as the
 * "merged text".
 */

import { describe, it, expect } from 'vitest';
import { parseMergedContent } from '../../src/memory/memory-merge';

describe('parseMergedContent', () => {
  it('unwraps a ```json fence and returns the mergedContent field', () => {
    const response = '```json\n{"mergedContent":"用户希望使用免费 TTS API 服务"}\n```';
    expect(parseMergedContent(response)).toBe('用户希望使用免费 TTS API 服务');
  });

  it('unwraps a bare ``` fence', () => {
    const response = '```\n{"mergedContent":"merged text"}\n```';
    expect(parseMergedContent(response)).toBe('merged text');
  });

  it('parses plain JSON without a fence', () => {
    expect(parseMergedContent('{"mergedContent":"plain"}')).toBe('plain');
  });

  it('returns non-JSON plain text unchanged (legacy merge output)', () => {
    expect(parseMergedContent('直接合并后的文本')).toBe('直接合并后的文本');
  });

  it('returns the unwrapped body when a fence wraps non-JSON text', () => {
    expect(parseMergedContent('```json\n不是 JSON\n```')).toBe('不是 JSON');
  });
});

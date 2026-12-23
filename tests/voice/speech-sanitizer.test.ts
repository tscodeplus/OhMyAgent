import { describe, it, expect } from 'vitest';
import { sanitizeForSpeech, SpeechSanitizer } from '../../src/voice/speech-sanitizer.js';

describe('speech-sanitizer', () => {
  it('strips Markdown headings, emphasis and list markers', () => {
    const result = sanitizeForSpeech('## 标题\n**你好** *世界*\n- 第一项\n1. 第二项');
    expect(result.text).toContain('标题');
    expect(result.text).toContain('你好');
    expect(result.text).toContain('世界');
    expect(result.text).toContain('第一项');
    expect(result.text).toContain('第二项');
    expect(result.text).not.toMatch(/[#*]/);
    expect(result.text).not.toContain('- 第一项');
    expect(result.text).not.toContain('1. 第二项');
  });

  it('drops Markdown tables', () => {
    const result = sanitizeForSpeech('| a | b |\n|---|---|\n| 1 | 2 |\n正文内容');
    expect(result.text.trim()).toBe('正文内容');
  });

  it('strips URLs and keeps Markdown link labels', () => {
    const result = sanitizeForSpeech('看这里 https://example.com/a?b=1 就好');
    expect(result.text).toContain('看这里');
    expect(result.text).toContain('就好');
    expect(result.text).not.toContain('http');

    const link = sanitizeForSpeech('[文档](https://example.com/path)');
    expect(link.text.trim()).toBe('文档');
  });

  it('strips emoji', () => {
    const result = sanitizeForSpeech('你好😀世界🎉👍');
    expect(result.text).toBe('你好世界');
  });

  it('strips residual think/plan blocks and DSML tags', () => {
    const result = sanitizeForSpeech('前<think>秘密</think>后<plan>计划</plan>完', {
      language: 'zh-CN',
    });
    expect(result.text).toBe('前后完');
    // Nothing from the hidden blocks reaches spoken text.
    expect(result.text).not.toContain('秘密');
    expect(result.text).not.toContain('计划');

    const dsml = sanitizeForSpeech(
      'a<|tool_call|>b<｜tool▁calls▁begin｜>{"x":1}<｜tool▁calls▁end｜>done',
    );
    expect(dsml.text).toBe('abdone');
  });

  it('replaces code blocks with one notice and never reads code', () => {
    const result = sanitizeForSpeech(
      '前面\n```js\nconsole.log("secret")\n```\n后面\n```ts\nconst x = 1\n```',
    );
    expect(result.text).toContain('前面');
    expect(result.text).toContain('后面');
    expect(result.text).not.toContain('console');
    expect(result.text).not.toContain('const');
    expect(result.notices).toEqual([{ reason: 'code', text: '代码我放到屏幕上了' }]);
    expect(result.codeBlockNoticeEmitted).toBe(true);
  });

  it('truncates long replies with a single notice', () => {
    const result = sanitizeForSpeech('一二三四五六七八九十', { maxSpeakChars: 5 });
    expect(result.text).toBe('一二三四五');
    expect(result.truncated).toBe(true);
    expect(result.notices).toEqual([{ reason: 'truncated', text: '内容比较长，我放到屏幕上了' }]);
  });

  it('prefers a clean sentence end when truncating', () => {
    const result = sanitizeForSpeech('第一句。第二句还没说完就要被截断', { maxSpeakChars: 8 });
    expect(result.text).toBe('第一句。');
    expect(result.truncated).toBe(true);

    const quoted = sanitizeForSpeech('他说“好。”后面的内容很长', { maxSpeakChars: 8 });
    expect(quoted.text).toBe('他说“好。”');
  });

  it('uses English notices when language is en', () => {
    const result = sanitizeForSpeech('```\ncode\n```', { language: 'en' });
    expect(result.text.trim()).toBe('');
    expect(result.notices[0]?.text).toContain('code on the screen');
  });

  describe('streaming', () => {
    it('holds partial think tags across deltas', () => {
      const sanitizer = new SpeechSanitizer();
      const parts = [
        ...sanitizer.push('前<thi'),
        ...sanitizer.push('nk>秘密</thi'),
        ...sanitizer.push('nk>后'),
        ...sanitizer.flush(),
      ];
      const text = parts
        .filter((p) => p.type === 'text')
        .map((p) => p.text)
        .join('');
      expect(text).toBe('前后');
    });

    it('handles a code fence split across deltas', () => {
      const sanitizer = new SpeechSanitizer();
      const parts = [
        ...sanitizer.push('前\n``'),
        ...sanitizer.push('`js\nsecretCode()\n``'),
        ...sanitizer.push('`\n后'),
        ...sanitizer.flush(),
      ];
      const text = parts
        .filter((p) => p.type === 'text')
        .map((p) => p.text)
        .join('');
      expect(text).toContain('前');
      expect(text).toContain('后');
      expect(text).not.toContain('secretCode');
      expect(parts.filter((p) => p.type === 'notice' && p.reason === 'code')).toHaveLength(1);
    });

    it('truncates across deltas and emits one notice', () => {
      const sanitizer = new SpeechSanitizer({ maxSpeakChars: 5 });
      const parts = [
        ...sanitizer.push('一二三'),
        ...sanitizer.push('四五六'),
        ...sanitizer.push('七八九'),
        ...sanitizer.flush(),
      ];
      const text = parts
        .filter((p) => p.type === 'text')
        .map((p) => p.text)
        .join('');
      expect(text).toBe('一二三四五');
      expect(parts.filter((p) => p.type === 'notice' && p.reason === 'truncated')).toHaveLength(1);
    });

    it('emits the code notice for an unclosed code block on flush', () => {
      const sanitizer = new SpeechSanitizer();
      const parts = [...sanitizer.push('前\n```\n仍不读'), ...sanitizer.flush()];
      const text = parts
        .filter((p) => p.type === 'text')
        .map((p) => p.text)
        .join('');
      expect(text).not.toContain('仍不读');
      expect(parts.some((p) => p.type === 'notice' && p.reason === 'code')).toBe(true);
    });

    it('resets between turns', () => {
      const sanitizer = new SpeechSanitizer({ maxSpeakChars: 5 });
      sanitizer.push('一二三四五六');
      sanitizer.push('七八');
      sanitizer.flush();
      sanitizer.reset();
      const parts = [...sanitizer.push('新的开始'), ...sanitizer.flush()];
      expect(
        parts
          .filter((p) => p.type === 'text')
          .map((p) => p.text)
          .join(''),
      ).toBe('新的开始');
    });
  });
});

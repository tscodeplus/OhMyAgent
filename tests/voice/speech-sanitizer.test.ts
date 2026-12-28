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

  it('preserves ordinary characters that resemble Markdown markers', () => {
    const result = sanitizeForSpeech(
      '我用 C# 写了 3*4 和 snake_case，还有 #1 与 a > b，数组[0] 和 a | b 也一样',
    );
    expect(result.text).toContain('C#');
    expect(result.text).toContain('3*4');
    expect(result.text).toContain('snake_case');
    expect(result.text).toContain('#1');
    expect(result.text).toContain('a > b');
    expect(result.text).toContain('数组[0]');
    expect(result.text).toContain('a | b');
  });

  it('strips paired emphasis with non-alphanumeric boundaries only', () => {
    const result = sanitizeForSpeech('**加粗**和 _斜体_，单星*号与 3*4、snake_case');
    expect(result.text).toContain('加粗和');
    expect(result.text).toContain('斜体');
    expect(result.text).not.toContain('**');
    expect(result.text).toContain('单星*号');
    expect(result.text).toContain('3*4');
    expect(result.text).toContain('snake_case');
  });

  it('cleans real Markdown links while keeping literal brackets', () => {
    const result = sanitizeForSpeech('看 [文档](https://example.com/path) 和 数组[0]');
    expect(result.text).toContain('看 文档 和 数组[0]');
    expect(result.text).not.toContain('http');
    expect(result.text).not.toContain('](http');
  });

  it('ends a URL at CJK text and keeps the text after it', () => {
    const result = sanitizeForSpeech('访问https://a.com获取数据');
    expect(result.text).toBe('访问获取数据');
  });

  it('keeps the remainder after an unmatched inline backtick', () => {
    const result = sanitizeForSpeech('前半`后半内容');
    expect(result.text).toBe('前半后半内容');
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
    expect(result.notices).toEqual([{ reason: 'truncated', text: '内容比较多，我放到屏幕上了' }]);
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
      expect(text).toContain('前');
      expect(text).toContain('仍不读');
      expect(parts.filter((p) => p.type === 'notice' && p.reason === 'code')).toHaveLength(1);
    });

    it('emits one code notice when an unclosed fence follows a closed one', () => {
      const sanitizer = new SpeechSanitizer();
      const parts = [
        ...sanitizer.push('前\n```js\nsecret()\n```\n中\n```\n尾部'),
        ...sanitizer.flush(),
      ];
      const text = parts
        .filter((p) => p.type === 'text')
        .map((p) => p.text)
        .join('');
      expect(text).toContain('前');
      expect(text).toContain('中');
      expect(text).toContain('尾部');
      expect(text).not.toContain('secret');
      expect(parts.filter((p) => p.type === 'notice' && p.reason === 'code')).toHaveLength(1);
    });

    it('drops an unmatched inline backtick on flush without dropping the rest', () => {
      const sanitizer = new SpeechSanitizer();
      const parts = [...sanitizer.push('前半`后半'), ...sanitizer.flush()];
      const text = parts
        .filter((p) => p.type === 'text')
        .map((p) => p.text)
        .join('');
      expect(text).toBe('前半后半');
    });

    it('holds a delta-ending URL letter for at most one delta', () => {
      const sanitizer = new SpeechSanitizer();
      const first = sanitizer.push('搜索h');
      expect(
        first
          .filter((p) => p.type === 'text')
          .map((p) => p.text)
          .join(''),
      ).toBe('搜索');
      const second = sanitizer.push('t');
      expect(
        second
          .filter((p) => p.type === 'text')
          .map((p) => p.text)
          .join(''),
      ).toBe('ht');
      const rest = sanitizer.flush();
      expect(
        rest
          .filter((p) => p.type === 'text')
          .map((p) => p.text)
          .join(''),
      ).toBe('');

      const w = new SpeechSanitizer();
      expect(w.push('w').filter((p) => p.type === 'text')).toEqual([]);
      expect(
        w
          .push('w')
          .filter((p) => p.type === 'text')
          .map((p) => p.text)
          .join(''),
      ).toBe('w');
      expect(
        w
          .flush()
          .filter((p) => p.type === 'text')
          .map((p) => p.text)
          .join(''),
      ).toBe('w');
    });

    it('still strips a URL split across more than two deltas', () => {
      const sanitizer = new SpeechSanitizer();
      const parts = [
        ...sanitizer.push('看 https'),
        ...sanitizer.push(':'),
        ...sanitizer.push('/'),
        ...sanitizer.push('/'),
        ...sanitizer.push('example.com 完'),
        ...sanitizer.flush(),
      ];
      const text = parts
        .filter((p) => p.type === 'text')
        .map((p) => p.text)
        .join('');
      expect(text).toContain('看');
      expect(text).toContain('完');
      expect(text).not.toContain('example');
      expect(text).not.toContain('https');

      const http = new SpeechSanitizer();
      const httpParts = [
        ...http.push('打开 http'),
        ...http.push('s'),
        ...http.push('://a.test/x 好'),
        ...http.flush(),
      ];
      const httpText = httpParts
        .filter((p) => p.type === 'text')
        .map((p) => p.text)
        .join('');
      expect(httpText).toContain('打开');
      expect(httpText).toContain('好');
      expect(httpText).not.toContain('a.test');
    });

    it('still strips a URL split across deltas', () => {
      const sanitizer = new SpeechSanitizer();
      const parts = [
        ...sanitizer.push('看 https'),
        ...sanitizer.push('://example.com 完'),
        ...sanitizer.flush(),
      ];
      const text = parts
        .filter((p) => p.type === 'text')
        .map((p) => p.text)
        .join('');
      expect(text).toContain('看');
      expect(text).toContain('完');
      expect(text).not.toContain('example');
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

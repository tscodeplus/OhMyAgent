import { describe, it, expect } from 'vitest';
import { StreamingMarkdownFilter } from '../../extensions/channel-wechat/markdown-filter.js';
import { fixCjkEmphasis } from '../../src/shared/markdown-cjk.js';

/** Feed a whole message the way send-message.ts / the dispatcher do. */
function run(text: string, chunkSize = 1): string {
  const filter = new StreamingMarkdownFilter();
  let out = '';
  for (let i = 0; i < text.length; i += chunkSize) {
    out += filter.feed(text.slice(i, i + chunkSize));
  }
  return out + filter.flush();
}

const ZWSP = '\u200B';

describe('StreamingMarkdownFilter', () => {
  // WeChat renders markdown, so inline markers must reach the renderer
  // untouched. Stripping them (the old behaviour for CJK content) made the
  // emphasis disappear, and `**` was never stripped at all.
  describe('inline markers pass through untouched', () => {
    const corpus = [
      '是**粗体**文字',
      '是*斜体*文字',
      '是***粗斜体***文字',
      '是__下划粗体__文字',
      '是_下划斜体_文字',
      '是~~删除线~~文字',
      '2*3=6 和 5*（4+1）',
      '- 项目一\n- 项目二',
      '1. 第一步\n2. 第二步',
      '| a | b |\n|---|---|\n| 1 | 2 |',
      '> 引用一句',
    ];

    for (const markdown of corpus) {
      it(`keeps ${JSON.stringify(markdown)}`, () => {
        expect(run(markdown)).toBe(markdown);
      });
    }
  });

  it('never emits ZWSPs of its own', () => {
    expect(run('**粗体**')).not.toContain(ZWSP);
  });

  describe('structural filtering', () => {
    it('passes fenced code blocks through verbatim', () => {
      const text = '看代码\n```ts\nconst a = **b**;\n```\n结束';
      expect(run(text)).toBe(text);
    });

    it('drops the # from H5/H6 but keeps H1–H4', () => {
      expect(run('## 二级\n#### 四级\n##### 五级\n###### 六级')).toBe(
        '## 二级\n#### 四级\n五级\n六级',
      );
    });

    it('passes horizontal rules through', () => {
      expect(run('上\n---\n下')).toBe('上\n---\n下');
      expect(run('上\n***\n下')).toBe('上\n***\n下');
    });

    it('removes markdown images — media goes out as native messages', () => {
      expect(run('看图 ![图](https://example.com/a.png) 好')).toBe('看图  好');
    });

    it('keeps a `![` that is not an image after all', () => {
      expect(run('看 ![这是文字] 好')).toBe('看 ![这是文字] 好');
    });

    it('keeps leading indentation (indented code blocks need it)', () => {
      expect(run('  缩进一行\n\t制表符一行')).toBe('  缩进一行\n\t制表符一行');
    });
  });

  describe('streaming', () => {
    it('produces the same output however the message is chunked', () => {
      const text =
        '你的账户是**“一般账户”还是“临时账户”**吗\n\n```ts\nconst a = 1;\n```\n![图](https://x/y.png) 完';
      const whole = run(text, text.length);
      for (const size of [1, 2, 3, 7, 64]) {
        expect(run(text, size)).toBe(whole);
      }
    });

    it('restores an image span that never closes instead of swallowing it', () => {
      // A complete `![alt](url)` is dropped; a truncated one is not an image at
      // all, so its text must come back rather than vanish from the reply.
      expect(run('看图 ![图](https://example.com/a.png')).toBe(
        '看图 ![图](https://example.com/a.png',
      );
      expect(run('看图 ![图')).toBe('看图 ![图');
      expect(run('看图 ![图]')).toBe('看图 ![图]');
    });
  });

  it('renders CJK-quoted emphasis once the shared rescue has run', () => {
    const raw = '你的账户是**“一般账户”还是“临时账户”**吗';
    const out = run(fixCjkEmphasis(raw));
    expect(out).toBe(`你的账户是**${ZWSP}“一般账户”还是“临时账户”${ZWSP}**吗`);
  });
});

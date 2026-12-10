import { describe, it, expect } from 'vitest';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { fixCjkEmphasis } from '../../src/shared/markdown-cjk.js';

const ZWSP = '\u200B';

/** Minimal mdast shape — enough to look for formatting nodes. */
interface MdNode {
  type: string;
  children?: MdNode[];
}

/**
 * Parse with the same pipeline react-markdown uses (`remark-parse` +
 * `remark-gfm`), so these assertions describe what the WebUI actually renders
 * and not just what the string looks like.
 */
function parse(markdown: string): MdNode {
  const processor = unified().use(remarkParse).use(remarkGfm);
  return processor.parse(markdown) as unknown as MdNode;
}

function formattingTypes(markdown: string): string[] {
  const found: string[] = [];
  const walk = (node: MdNode): void => {
    if (node.type === 'strong' || node.type === 'emphasis' || node.type === 'delete') {
      found.push(node.type);
    }
    for (const child of node.children ?? []) walk(child);
  };
  walk(parse(markdown));
  return found;
}

describe('fixCjkEmphasis', () => {
  // The reported snippet sat inside a sentence: both markers are wedged
  // between a CJK letter and punctuation.
  const quoted = '你的账户是**“一般账户”还是“临时账户”**吗';

  it('is needed at all: CommonMark drops the emphasis without the fix', () => {
    // Guards the premise of the whole module — if a parser upgrade ever makes
    // this parse on its own, the ZWSP pass can be retired.
    expect(formattingTypes(quoted)).toEqual([]);
    expect(formattingTypes(fixCjkEmphasis(quoted))).toEqual(['strong']);
  });

  it('inserts zero-width spaces inside both delimiters', () => {
    expect(fixCjkEmphasis(quoted)).toBe(`你的账户是**${ZWSP}“一般账户”还是“临时账户”${ZWSP}**吗`);
  });

  it('only rescues the delimiter that needs it', () => {
    // At the end of the text (or before punctuation) the closing marker is a
    // valid closer on its own, so it is left alone.
    const endOfText = '你的账户是**“一般账户”还是“临时账户”**';
    expect(fixCjkEmphasis(endOfText)).toBe(`你的账户是**${ZWSP}“一般账户”还是“临时账户”**`);
    expect(formattingTypes(fixCjkEmphasis(endOfText))).toEqual(['strong']);
  });

  it('rewrites emphasis wedged between a letter and ASCII punctuation', () => {
    const fixed = fixCjkEmphasis('你的账户是**"甲"还是"乙"**还');
    expect(fixed).toBe(`你的账户是**${ZWSP}"甲"还是"乙"${ZWSP}**还`);
    expect(formattingTypes(fixed)).toEqual(['strong']);
  });

  it('fixes italic and bold-italic too', () => {
    const italic = fixCjkEmphasis('请选择*“是”*还是“否”');
    expect(formattingTypes(italic)).toEqual(['emphasis']);
    const both = fixCjkEmphasis('他用***“强调”***语气说');
    expect(formattingTypes(both)).toEqual(['emphasis', 'strong']);
  });

  it('fixes GFM strikethrough', () => {
    const fixed = fixCjkEmphasis('是~~“删除”~~还');
    expect(fixed).toBe(`是~~${ZWSP}“删除”${ZWSP}~~还`);
    expect(formattingTypes(fixed)).toEqual(['delete']);
  });

  it('leaves markdown that already parses untouched', () => {
    const untouched = [
      '**“一般账户”**', // delimiter at a string boundary needs nothing
      '这是**加粗**文字',
      '普通 **bold** 文本',
      '2*3=6',
      '价格区间 10~20 个',
    ];
    for (const markdown of untouched) {
      expect(fixCjkEmphasis(markdown)).toBe(markdown);
    }
  });

  it('never changes how already-parsing markdown renders', () => {
    // `**a**“b”**c**还` needs nothing, and gets two harmless ZWSPs between the
    // spans because each marker is judged on its neighbours alone. What must
    // hold is the rendered structure, not byte identity.
    const adjacent = '**a**“b”**c**还';
    expect(formattingTypes(fixCjkEmphasis(adjacent))).toEqual(formattingTypes(adjacent));
  });

  it('does not touch code fences, code spans or link destinations', () => {
    const corpus = [
      '```\n**“代码块”**还\n```',
      '行内 `**“code”**还` 结束',
      '[说明](https://例子.com/a*（b）*c)',
    ];
    for (const markdown of corpus) {
      expect(fixCjkEmphasis(markdown)).toBe(markdown);
    }
  });

  it('does not touch escaped markers', () => {
    const escaped = '是\\*“注”\\*还';
    expect(fixCjkEmphasis(escaped)).toBe(escaped);
  });

  it('repairs a closer that the pairing must not hand to the next block', () => {
    // Regression: the closing `**` of `**“尚未评分”**` is also a *valid opener*
    // (`”` before, `。` after), so the miniature pairing used to give it away to
    // the `**` of the next paragraph's `**每秒超过…**` — a blank line and a
    // heading later, where the real parser had already reset its delimiter
    // stack. Both halves then looked like halves of *different* pairs, the
    // repair bailed out, and the WebUI rendered the literal `**`.
    const report = [
      '它的 Intelligence index 和 Terminal-Bench 4.1 都还是**“尚未评分”**。',
      '',
      '### 口碑',
      '- 有帖子提到它**每秒超过 2000 tokens** 的吞吐。',
      '',
      '### 判断',
      '**结论**：能用。',
    ].join('\n');
    expect(formattingTypes(report)).toHaveLength(2);
    const fixed = fixCjkEmphasis(report);
    expect(fixed).toBe(report.replace('都还是**', `都还是**${ZWSP}`));
    expect(formattingTypes(fixed)).toHaveLength(3);
  });

  it('is idempotent — every streaming delta re-runs it', () => {
    const fixed = fixCjkEmphasis(quoted);
    expect(fixCjkEmphasis(fixed)).toBe(fixed);
  });

  it('returns the input instance when there is nothing to scan', () => {
    const plain = '没有标记的一段话';
    expect(fixCjkEmphasis(plain)).toBe(plain);
    expect(fixCjkEmphasis('')).toBe('');
  });

  it('waits for the closer instead of repairing half a span mid-stream', () => {
    // A lone opening marker has no partner, so nothing is rewritten: an
    // unclosed `**` cannot render as bold anyway, and re-texting the buffer on
    // every streaming delta would only shift it around.
    const partial = '你的账户是**“一般账户';
    expect(fixCjkEmphasis(partial)).toBe(partial);
    // Once the closer arrives the pair exists and the repair lands in one step.
    const completed = `${partial}”**吗`;
    expect(fixCjkEmphasis(completed)).toBe(`你的账户是**${ZWSP}“一般账户”${ZWSP}**吗`);
    expect(formattingTypes(fixCjkEmphasis(completed))).toEqual(['strong']);
  });
});

describe('fixCjkEmphasis — never disturbs markdown the renderer already formats', () => {
  /**
   * A real answer that an earlier, context-free version of this module broke:
   * `℃**，` looks like an opener glued to punctuation but is a *valid closer*,
   * so rewriting it shuffled the delimiter matching of the whole message —
   * `**3~6℃**` stopped being bold and a stray `~~` pair appeared.
   */
  const WEATHER = [
    '**北京和天津本周末天气**',
    '',
    '🏙️ **北京**',
    '- **周六（12/5）**：小雨，**3~6℃**，东北风1级',
    '- **周日（12/6）**：阴天，**0~3℃**；**傍晚可能转小雪**',
    '',
    '🌊 **天津**',
    '- **周六（12/5）**：阴天，**2~5℃**，东北风2级',
    '',
    '⚠️ 提示：',
    '1. 体感温度比实际低3~5℃，需要羽绒服；',
  ].join('\n');

  it('returns a message whose emphasis already parses byte-identical', () => {
    expect(formattingTypes(WEATHER)).toHaveLength(10);
    expect(fixCjkEmphasis(WEATHER)).toBe(WEATHER);
  });

  it('only ever adds formatting, never removes or reshapes it', () => {
    // Differential check against the real parser over generated markup soup:
    // whatever rendered before the fix must still render the same way after it.
    const tokens = [
      '**',
      '*',
      '***',
      '~~',
      '~',
      'a',
      '中文',
      '，',
      '“',
      '”',
      '℃',
      '3',
      ' ',
      '\n',
      '（',
      '）',
      '：',
      '`x`',
      '[a](b)',
      '\\*',
      '是',
      '还',
    ];
    let seed = 0x2f6e2b1;
    const rand = (n: number): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    for (let caseIndex = 0; caseIndex < 400; caseIndex++) {
      const length = 1 + rand(10);
      let doc = '';
      for (let i = 0; i < length; i++) doc += tokens[rand(tokens.length)]!;
      const before = formattingTypes(doc);
      if (before.length === 0) continue;
      const after = formattingTypes(fixCjkEmphasis(doc));
      expect(after, `doc=${JSON.stringify(doc)}`).toEqual(expect.arrayContaining(before));
    }
  });
});

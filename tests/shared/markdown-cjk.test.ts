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

  it('is idempotent — every streaming delta re-runs it', () => {
    const fixed = fixCjkEmphasis(quoted);
    expect(fixCjkEmphasis(fixed)).toBe(fixed);
  });

  it('returns the input instance when there is nothing to scan', () => {
    const plain = '没有标记的一段话';
    expect(fixCjkEmphasis(plain)).toBe(plain);
    expect(fixCjkEmphasis('')).toBe('');
  });

  it('fixes a still-streaming partial answer the same way', () => {
    // Opening delimiter arrived with its quoted content but no closer yet: the
    // ZWSP is already in place, so the completed answer renders bold without a
    // second, different rewrite.
    const partial = '你的账户是**“一般账户';
    expect(fixCjkEmphasis(partial)).toBe(`你的账户是**${ZWSP}“一般账户`);
    // Once the closer arrives the right-hand side needs nothing: `”` before it
    // and `？` after it already make it a valid closer.
    const completed = `${partial}”**？`;
    expect(fixCjkEmphasis(completed)).toBe(`你的账户是**${ZWSP}“一般账户”**？`);
    expect(formattingTypes(fixCjkEmphasis(completed))).toEqual(['strong']);
  });
});

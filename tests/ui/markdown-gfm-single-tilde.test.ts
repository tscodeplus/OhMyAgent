import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { REMARK_PLUGINS } from '../../ui/src/components/ui/markdownPlugins.js';
import { fixCjkEmphasis } from '../../ui/src/utils/markdownCjk.js';

/**
 * GFM strikethrough vs. the Chinese range tilde.
 *
 * `remark-gfm` defaults to `singleTilde: true`, so a *single* `~` is a
 * strikethrough delimiter. Everyday Chinese prose writes ranges with a lone
 * tilde (`7~9 km/h`, `2.6~5.5℃`, `13~15 点`), so two unrelated tildes in one
 * sentence pair up as an opener and a closer and the text between them renders
 * struck through — reported from a weather answer where
 * `风:上午偏北 7~9 km/h(阵风近 20),午后转小 4~6 km/h` struck out
 * `9 km/h(阵风近 20),午后转小 4`.
 *
 * The fix is the parser option `singleTilde: false`, which only holds if every
 * `ReactMarkdown` call site passes it — hence both halves of this test: the
 * behaviour, and the fact that no call site hand-rolls its own plugin array.
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const UI_SRC = path.join(REPO_ROOT, 'ui', 'src');

interface MdNode {
  type: string;
  value?: string;
  children?: MdNode[];
}

/** Parse with the same pipeline react-markdown runs, using the shared plugin list. */
function parse(markdown: string): MdNode {
  const processor = unified()
    .use(remarkParse)
    .use(REMARK_PLUGINS ?? []);
  return processor.parse(markdown) as unknown as MdNode;
}

function nodeTypes(root: MdNode, wanted: readonly string[]): string[] {
  const found: string[] = [];
  const walk = (node: MdNode): void => {
    if (wanted.includes(node.type)) found.push(node.type);
    for (const child of node.children ?? []) walk(child);
  };
  walk(root);
  return found;
}

function plainText(root: MdNode): string {
  if (root.value !== undefined) return root.value;
  return (root.children ?? []).map(plainText).join('');
}

describe('remark plugin list (ui/src/components/ui/markdownPlugins.ts)', () => {
  it('turns a single tilde off as a strikethrough delimiter', () => {
    expect(REMARK_PLUGINS).toHaveLength(1);
    expect(REMARK_PLUGINS?.[0]).toEqual([expect.any(Function), { singleTilde: false }]);
  });
});

describe('strikethrough parsing of CJK range tildes', () => {
  // The sentence from the report: the `~` in `7~9` opened and the one in `4~6`
  // closed, striking out everything in between.
  const reported = '风:上午偏北 7~9 km/h(阵风近 20),午后转小 4~6 km/h';

  const rangedProse = [
    reported,
    '气温:2.6~5.5℃,午后 13–16 点体感 1.3~2.0℃',
    '范围 13~15 点、湿度 40~50%,风 2~5 km/h',
    'PM2.5 80→312 μg/m³,US AQI 174~218',
    '单测:只有 1 个波浪号 ~ 在这里',
    '~5% 的下降(波浪号在开头)',
    '以波浪号结尾 5~',
  ];

  it('leaves an unpaired range tilde as literal text', () => {
    for (const markdown of rangedProse) {
      const tree = parse(markdown);
      expect(nodeTypes(tree, ['delete']), markdown).toEqual([]);
      expect(plainText(tree), markdown).toBe(markdown);
    }
  });

  it('still renders the explicit double-tilde form as strikethrough', () => {
    expect(nodeTypes(parse('原价 ~~199~~ 现价 99'), ['delete'])).toEqual(['delete']);
    // Wedged between a letter and punctuation the run is not flanking, so the
    // text-level CJK pass repairs it first — the ordering the call sites use
    // (fixCjkEmphasis() on the children, these plugins on the pipeline).
    expect(nodeTypes(parse(fixCjkEmphasis('是~~“删除”~~还')), ['delete'])).toEqual(['delete']);
  });

  it('does not strike across a range tilde and a real double tilde', () => {
    // `7~9` and `~~重点~~` in one line: the lone tilde must not pair with half
    // of the double one (which is what a single-tilde parser does).
    const tree = parse('风 7~9 km/h,~~注意保暖~~');
    expect(nodeTypes(tree, ['delete'])).toEqual(['delete']);
    expect(plainText(tree)).toBe('风 7~9 km/h,注意保暖');
  });
});

describe('every ReactMarkdown call site uses the shared plugin list', () => {
  function tsxFiles(dir: string, out: string[] = []): string[] {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) tsxFiles(full, out);
      else if (entry.name.endsWith('.tsx')) out.push(full);
    }
    return out;
  }

  it('passes REMARK_PLUGINS instead of a local [remarkGfm] array', () => {
    const offenders: string[] = [];
    let callSites = 0;
    for (const file of tsxFiles(UI_SRC)) {
      const source = readFileSync(file, 'utf8');
      // Each opening tag, e.g. `<ReactMarkdown remarkPlugins={...} components={...}>`.
      for (const tag of source.match(/<ReactMarkdown\b[^>]*>/g) ?? []) {
        callSites++;
        if (!tag.includes('remarkPlugins={REMARK_PLUGINS}')) {
          offenders.push(`${path.relative(REPO_ROOT, file)}: ${tag.replace(/\s+/g, ' ')}`);
        }
      }
    }
    // A zero here means the scan itself broke (files moved, tags reformatted),
    // which would otherwise let the assertion below pass while checking nothing.
    expect(callSites).toBeGreaterThanOrEqual(5);
    expect(offenders).toEqual([]);
  });
});

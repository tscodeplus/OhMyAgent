import { describe, it, expect } from 'vitest';
import { ClauseSplitter } from '../../src/voice/clause-splitter.js';

describe('clause-splitter', () => {
  it('splits at clause punctuation and keeps the punctuation', () => {
    const splitter = new ClauseSplitter();
    expect(splitter.push('你好，世界。')).toEqual(['你好，', '世界。']);
    expect(splitter.push('继续！真的吗？')).toEqual(['继续！', '真的吗？']);
  });

  it('forces a cut at maxChars when unpunctuated', () => {
    const splitter = new ClauseSplitter({ maxChars: 10 });
    expect(splitter.push('abcdefghijklmnopqrstuvwxyz')).toEqual(['abcdefghij', 'klmnopqrst']);
    expect(splitter.flush()).toEqual(['uvwxyz']);
  });

  it('clamps maxChars within the 8–16 range', () => {
    const low = new ClauseSplitter({ maxChars: 2 });
    expect(low.push('abcdefghijklmnopqrstuvwxyz')).toEqual(['abcdefgh', 'ijklmnop', 'qrstuvwx']);
    expect(low.flush()).toEqual(['yz']);
    const high = new ClauseSplitter({ maxChars: 99 });
    expect(high.push('a'.repeat(20))).toEqual(['a'.repeat(16)]);
    expect(high.flush()).toEqual(['aaaa']);
  });

  it('holds partial tag prefixes across pushes', () => {
    const splitter = new ClauseSplitter({ maxChars: 16 });
    expect(splitter.push('hello </pl')).toEqual([]);
    const clauses = splitter.push('an>, 世界');
    expect(clauses).toEqual(['hello </plan>,']);
    // The tag was not cut into "</pl" + "an>".
    expect(clauses[0]).not.toContain('</pl ');
    expect(splitter.flush()).toEqual(['世界']);
  });

  it('holds partial code-fence prefixes across pushes', () => {
    const splitter = new ClauseSplitter({ maxChars: 16 });
    expect(splitter.push('前``')).toEqual([]);
    expect(splitter.push('` 后。')).toEqual(['前``` 后。']);
  });

  it('flushes remaining text and resets buffer', () => {
    const splitter = new ClauseSplitter();
    expect(splitter.push('没有标点的尾巴')).toEqual([]);
    expect(splitter.flush()).toEqual(['没有标点的尾巴']);
    expect(splitter.flush()).toEqual([]);
    splitter.push('待丢弃');
    splitter.reset();
    expect(splitter.flush()).toEqual([]);
  });

  it('does not split a partial token held at the end on flush', () => {
    const splitter = new ClauseSplitter();
    expect(splitter.push('文本<thi')).toEqual([]);
    expect(splitter.flush()).toEqual(['文本']);
  });

  it('cuts the first forced clause shorter but later clauses keep maxChars', () => {
    const splitter = new ClauseSplitter({ maxChars: 14, firstMaxChars: 6 });
    const clauses = splitter.push('今天天气非常好我们出去走走吧反正也没什么事做');
    expect(clauses[0]).toBe('今天天气非常');
    expect(clauses[1]).toHaveLength(14);
    // Once a clause was emitted the shorter limit no longer applies.
    const more = splitter.flush();
    for (const clause of more) expect(clause.length).toBeLessThanOrEqual(14);
  });

  it('firstMaxChars defaults to maxChars and is clamped to that maximum', () => {
    const plain = new ClauseSplitter({ maxChars: 8 });
    expect(plain.push('一二三四五六七八九十')).toEqual(['一二三四五六七八']);
    expect(plain.flush()).toEqual(['九十']);
    const clamped = new ClauseSplitter({ maxChars: 8, firstMaxChars: 99 });
    expect(clamped.push('一二三四五六七八九十')).toEqual(['一二三四五六七八']);
    expect(clamped.flush()).toEqual(['九十']);
  });

  it('never emits punctuation-only clauses', () => {
    const splitter = new ClauseSplitter({ maxChars: 8 });
    expect(splitter.push('一二三四五六七八')).toEqual(['一二三四五六七八']);
    // The comma arrives after the forced cut; merge it into the next clause
    // instead of emitting a lone "，" segment.
    const clauses = [...splitter.push('，世界。'), ...splitter.flush()];
    expect(clauses).toEqual(['，世界。']);
    for (const clause of clauses) {
      expect(clause).not.toMatch(/^[，。！？；,.!?;\n]+$/);
    }

    const trailing = new ClauseSplitter({ maxChars: 8 });
    expect(trailing.push('，')).toEqual([]);
    expect(trailing.flush()).toEqual([]);

    const consecutive = new ClauseSplitter({ maxChars: 16 });
    expect(consecutive.push('你好！？')).toEqual(['你好！？']);
  });

  it('requires boundary context for ASCII periods and commas', () => {
    for (const token of ['Node.js', 'v1.2', '3.14', 'e.g.', '1,000', 'a,b']) {
      const splitter = new ClauseSplitter({ maxChars: 16 });
      expect(splitter.push(token)).toEqual([]);
      expect(splitter.flush()).toEqual([token]);
    }

    const number = new ClauseSplitter({ maxChars: 16 });
    expect(number.push('圆周率是 3.14 左右')).toEqual([]);
    expect(number.flush()).toEqual(['圆周率是 3.14 左右']);

    // A comma followed by whitespace is a real clause boundary.
    const spaced = new ClauseSplitter({ maxChars: 16 });
    expect(spaced.push('hello, world')).toEqual(['hello,']);
    expect(spaced.flush()).toEqual(['world']);
  });
});

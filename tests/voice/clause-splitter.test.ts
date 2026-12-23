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
});

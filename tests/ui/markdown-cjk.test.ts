import { describe, it, expect } from 'vitest';
import { fixCjkEmphasis as serverFix } from '../../src/shared/markdown-cjk.js';
import { fixCjkEmphasis as uiFix } from '../../ui/src/utils/markdownCjk.js';

/**
 * `ui/src/utils/markdownCjk.ts` is a copy of `src/shared/markdown-cjk.ts` —
 * `ui/` is a separate package and the WebUI cannot import server sources.
 * This pins the two copies together: a change to one without the other fails
 * here instead of silently diverging the WebUI from the IM channels.
 */
describe('ui markdown-cjk mirror', () => {
  const corpus = [
    '你的账户是**“一般账户”还是“临时账户”**吗',
    '你的账户是**“一般账户”还是“临时账户”**',
    '你的账户是**“一般账户”还是“临时账户”**？',
    '这是**加粗**文字',
    '这是**“加粗”**文字',
    '**“一般账户”**',
    '请选择*“是”*还是“否”',
    '他用***“强调”***语气说',
    '是~~“删除”~~还',
    '普通 **bold** 文本',
    '**a**“b”**c**还',
    '2*3=6 和 5*（4+1）',
    '价格区间 10~20 个',
    '```\n**“代码块”**还\n```',
    '行内 `**“code”**还` 结束',
    '[说明](https://例子.com/a*（b）*c)',
    '是\\*“注”\\*还',
    '你的账户是**“一般账户',
    '',
    '没有标记的一段话',
  ];

  it('produces byte-identical output for both copies', () => {
    for (const input of corpus) {
      expect(uiFix(input)).toBe(serverFix(input));
    }
  });

  it('keeps the fixed output stable when fed back in', () => {
    for (const input of corpus) {
      const once = uiFix(input);
      expect(uiFix(once)).toBe(once);
    }
  });
});

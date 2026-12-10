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
    // Regression corpus: a message an earlier version of the transform broke.
    '**北京和天津本周末天气**\n\n🏙️ **北京**\n- **周六（12/5）**：小雨，**3~6℃**，东北风1级\n- **周日（12/6）**：阴天，**0~3℃**；**傍晚可能转小雪**\n\n🌊 **天津**\n- **周六（12/5）**：阴天，**2~5℃**，东北风2级\n\n⚠️ 提示：\n1. 体感温度比实际低3~5℃，需要羽绒服；',
    '价格区间 10~20 个',
    '```\n**“代码块”**还\n```',
    '行内 `**“code”**还` 结束',
    '[说明](https://例子.com/a*（b）*c)',
    '是\\*“注”\\*还',
    '你的账户是**“一般账户',
    '',
    '没有标记的一段话',
    // A closer that is also a valid opener must not be handed to the next block.
    '都还是**“尚未评分”**。\n\n### 口碑\n- 有帖子提到它**每秒超过 2000 tokens** 的吞吐。',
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

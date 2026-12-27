import { describe, expect, it } from 'vitest';
import { classifyDialogueIntent } from '../../src/voice/dialogue/intent.js';

describe('classifyDialogueIntent', () => {
  it('classifies whole-utterance stop commands as abort in both zh-CN and English', () => {
    const zhAbort = [
      '停',
      '别弄了',
      '别做了',
      '先别',
      '取消',
      '算了',
      '取消掉吧',
      '停下来',
      '先别弄了',
      '请停一下',
    ];
    for (const text of zhAbort) {
      const result = classifyDialogueIntent(text);
      expect(result.intent, text).toBe('abort');
      expect(result.confidence, text).toBe('high');
    }

    const enAbort = [
      'stop',
      'stop it',
      'cancel',
      'abort',
      'never mind',
      'nevermind',
      'please stop',
      'stop it now',
      'forget it',
    ];
    for (const text of enAbort) {
      const result = classifyDialogueIntent(text);
      expect(result.intent, text).toBe('abort');
      expect(result.confidence, text).toBe('high');
    }
  });

  it('does not classify substantive requests containing stop words as abort', () => {
    for (const text of ['取消订单', 'stop the music', '取消这个']) {
      const result = classifyDialogueIntent(text);
      expect(result.intent, text).toBe('steer');
    }
  });

  it('classifies status queries in both zh-CN and English', () => {
    const zhQueries = [
      '怎么样了',
      '怎么样了？',
      '还要多久',
      '好了吗',
      '到哪了',
      '进度',
      '什么情况',
      '现在进度怎么样',
      '还要多久能好',
      '做完了吗',
      '你在做什么',
      '到哪一步了',
      '请问进度如何',
      '还要等多久',
      '现在什么情况',
    ];
    for (const text of zhQueries) {
      const result = classifyDialogueIntent(text);
      expect(result.intent, text).toBe('queryStatus');
      expect(result.confidence, text).toBe('high');
    }

    const enQueries = [
      "what's the status",
      "how's it going",
      'how long',
      'are you done',
      'done yet',
      'progress',
      'what are you doing',
      'what is the status',
      'status update',
      'how much longer',
    ];
    for (const text of enQueries) {
      const result = classifyDialogueIntent(text);
      expect(result.intent, text).toBe('queryStatus');
      expect(result.confidence, text).toBe('high');
    }
  });

  it('classifies backchannels via isBackchannel plus continue phrases', () => {
    const backchannels = [
      '嗯',
      '对',
      '好的',
      'ok',
      'got it',
      '继续',
      '继续吧',
      '然后呢',
      '嗯，继续',
      'go on',
      'continue',
      'keep going',
    ];
    for (const text of backchannels) {
      const result = classifyDialogueIntent(text);
      expect(result.intent, text).toBe('backchannel');
      expect(result.confidence, text).toBe('high');
    }
  });

  it('keeps substantive corrections out of backchannel and routes them to steer', () => {
    const corrections = ['不是，是昨天的', '不对，应该改这里', '不是那个', '继续改这里'];
    for (const text of corrections) {
      const result = classifyDialogueIntent(text);
      expect(result.intent, text).toBe('steer');
      expect(result.confidence, text).toBe('high');
    }
  });

  it('marks ambiguous single words as low-confidence steer', () => {
    for (const text of ['那个', '啥', 'what']) {
      const result = classifyDialogueIntent(text);
      expect(result.intent, text).toBe('steer');
      expect(result.confidence, text).toBe('low');
    }
    expect(classifyDialogueIntent('   ').confidence).toBe('low');
  });

  it('uses active-turn and pending flags only to soften confidence, not override intent', () => {
    const idleQuery = classifyDialogueIntent('怎么样了', { activeTurn: false });
    expect(idleQuery.intent).toBe('queryStatus');
    expect(idleQuery.confidence).toBe('low');

    const pendingAck = classifyDialogueIntent('好的', { pendingApproval: true });
    expect(pendingAck.intent).toBe('backchannel');
    expect(pendingAck.confidence).toBe('low');

    const pendingAbort = classifyDialogueIntent('取消', { pendingApproval: true });
    expect(pendingAbort.intent).toBe('abort');
    expect(pendingAbort.confidence).toBe('high');
  });
});

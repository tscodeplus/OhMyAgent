import { describe, expect, it } from 'vitest';
import { classifyVoiceControlIntent } from '../../src/voice/control-commands.js';

describe('classifyVoiceControlIntent', () => {
  it('matches whole-utterance mute, unmute and exit commands in Chinese and English', () => {
    for (const text of [
      '静音',
      '静音一下',
      '请把麦克风静音',
      '关闭麦克风',
      '把麦克风关掉',
      '麦克风静音',
      'mute',
      'mute yourself',
      'Mute microphone, please.',
    ]) {
      expect(classifyVoiceControlIntent(text), text).toBe('mute');
    }
    for (const text of [
      '取消静音',
      '解除静音',
      '打开麦克风',
      '恢复麦克风',
      'unmute',
      'turn on the microphone',
    ]) {
      expect(classifyVoiceControlIntent(text), text).toBe('unmute');
    }
    for (const text of [
      '退出',
      '退出通话',
      '退出语音',
      '挂断',
      '结束通话',
      '关闭语音',
      '退下',
      '退下吧',
      '退一下吧',
      '退一下',
      '好，退下吧',
      '好的退下吧',
      '嗯，退下吧',
      '那就退下吧',
      '好嘞，退下吧',
      '退下吧，谢谢',
      '你可以退下了',
      '先退下吧',
      '你先退下吧',
      'hang up',
      'end call',
      'exit voice call',
      'disconnect',
    ]) {
      expect(classifyVoiceControlIntent(text), text).toBe('exit');
    }
  });

  it('does not match normal speech containing control words', () => {
    for (const text of [
      '停车场在哪',
      '取消订单',
      '取消',
      '停',
      '把电视关掉',
      '打开麦克风设置页面',
      '结束了吗',
      '退出登录怎么操作',
      '退下是什么意思',
      '退了一步',
      '结束了',
      '我退了快递',
      'mute button在哪',
      'exit strategy是什么',
      '',
      '   ',
    ]) {
      expect(classifyVoiceControlIntent(text), text).toBeNull();
    }
  });
});

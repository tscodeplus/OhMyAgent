/**
 * Group gate (§18): private chats are answered, groups get one refusal an hour.
 *
 * The throttle is the whole point: a busy group can mention the bot dozens of
 * times a minute, and answering each one would be the opposite of "not supported
 * yet" while also costing the deployment messages.
 */

import { describe, expect, it } from 'vitest';
import {
  GroupGate,
  GROUP_REFUSAL_THROTTLE_MS,
  isPrivateChatType,
} from '../../src/channel/group-gate';

function gateAt(start = 1_000): { gate: GroupGate; advance: (ms: number) => void } {
  let now = start;
  const gate = new GroupGate({ now: () => now, refusalText: () => 'refused' });
  return { gate, advance: (ms) => (now += ms) };
}

describe('isPrivateChatType', () => {
  it('knows each channel vocabulary for a one-to-one chat', () => {
    for (const type of ['p2p', 'private', 'c2c', 'direct', 'P2P']) {
      expect(isPrivateChatType(type)).toBe(true);
    }
  });

  it('does not mistake a group for a private chat', () => {
    for (const type of ['group', 'supergroup', 'guild']) {
      expect(isPrivateChatType(type)).toBe(false);
    }
  });

  it('treats an unreported type as private rather than going silent', () => {
    expect(isPrivateChatType(undefined)).toBe(true);
    expect(isPrivateChatType(null)).toBe(true);
  });
});

describe('GroupGate', () => {
  it('lets a private chat through without a refusal', () => {
    const { gate } = gateAt();
    expect(gate.takeRefusal({ channel: 'telegram', chatId: '42', chatType: 'private' })).toBe(
      undefined,
    );
  });

  it('refuses a group once and then stays quiet for an hour', () => {
    const { gate, advance } = gateAt();
    expect(gate.takeRefusal({ channel: 'qq', chatId: 'g:1', chatType: 'group' })).toBe('refused');
    expect(gate.takeRefusal({ channel: 'qq', chatId: 'g:1', chatType: 'group' })).toBe(undefined);

    advance(GROUP_REFUSAL_THROTTLE_MS - 1);
    expect(gate.takeRefusal({ channel: 'qq', chatId: 'g:1', chatType: 'group' })).toBe(undefined);

    advance(1);
    expect(gate.takeRefusal({ channel: 'qq', chatId: 'g:1', chatType: 'group' })).toBe('refused');
  });

  it('throttles per group, not globally', () => {
    const { gate } = gateAt();
    expect(gate.takeRefusal({ channel: 'qq', chatId: 'g:1', chatType: 'group' })).toBe('refused');
    expect(gate.takeRefusal({ channel: 'qq', chatId: 'g:2', chatType: 'group' })).toBe('refused');
  });

  it('forgets everything on reset', () => {
    const { gate } = gateAt();
    gate.takeRefusal({ channel: 'qq', chatId: 'g:1', chatType: 'group' });
    gate.reset();
    expect(gate.takeRefusal({ channel: 'qq', chatId: 'g:1', chatType: 'group' })).toBe('refused');
  });
});

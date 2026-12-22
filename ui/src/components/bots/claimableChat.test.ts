/**
 * Which chat a row is claimed as (§16.6 ①).
 *
 * The two semantics are the point: a project chat binds its project (one binding
 * covers the space, and a conversation with no `external_chat_id` yet still
 * resolves), an IM conversation binds its transport handle. A row with neither
 * must resolve to `null` — a menu that offered the entry anyway would fail on
 * click.
 */

import { describe, expect, it } from 'vitest';
import { claimableChatForSession, isWebuiSession, webuiClaimableChat } from './claimableChat';

describe('claimableChatForSession', () => {
  it('claims a project chat as its project, not as the conversation', () => {
    expect(
      claimableChatForSession({
        chat_id: 'webui:proj-7',
        project_id: 'proj-7',
        // A brand-new conversation has no transport handle until its first turn.
        external_chat_id: null,
      }),
    ).toEqual({ channel: 'webui', chatId: 'webui:proj-7' });
  });

  it('falls back to the enclosing project when the row does not name one', () => {
    expect(claimableChatForSession({ chat_id: 'webui:proj-7' }, 'proj-7')).toEqual({
      channel: 'webui',
      chatId: 'webui:proj-7',
    });
  });

  it('takes the channel column as the marker too', () => {
    expect(claimableChatForSession({ channel: 'webui', project_id: 'proj-2' })).toEqual({
      channel: 'webui',
      chatId: 'webui:proj-2',
    });
  });

  it('claims an IM conversation by its transport handle', () => {
    expect(
      claimableChatForSession({
        chat_id: 'oc_abc123',
        channel: 'feishu',
        external_chat_id: 'oc_abc123',
      }),
    ).toEqual({ channel: 'feishu', chatId: 'oc_abc123' });
  });

  it('claims nothing for a row with no chat to bind', () => {
    // An IM row that never recorded a handle (a placeholder transcript).
    expect(claimableChatForSession({ chat_id: 'oc_abc123', channel: 'feishu' })).toBeNull();
    // A WebUI row whose project is unknown — no fallback given.
    expect(claimableChatForSession({ chat_id: 'webui:proj-7', project_id: null })).toBeNull();
    // An unrecognised channel with a handle: the channel is what the binding
    // names, so guessing one would bind the wrong transport.
    expect(claimableChatForSession({ chat_id: 'x', external_chat_id: 'oc_1' })).toBeNull();
  });
});

describe('isWebuiSession', () => {
  it('reads the marker from chat_id or from the channel column', () => {
    expect(isWebuiSession({ chat_id: 'webui:proj-1' })).toBe(true);
    expect(isWebuiSession({ channel: 'webui' })).toBe(true);
    expect(isWebuiSession({ chat_id: 'telegram:42', channel: 'telegram' })).toBe(false);
  });
});

describe('webuiClaimableChat', () => {
  it('names the project handle every WebUI turn runs under', () => {
    expect(webuiClaimableChat('proj-9')).toEqual({ channel: 'webui', chatId: 'webui:proj-9' });
  });
});

describe('account-scoped claim targets', () => {
  it('keeps the account-scoped channel key on an inbox row', () => {
    expect(
      claimableChatForSession({
        chat_id: 'telegram:sales:123',
        channel: 'telegram:sales',
        external_chat_id: '123',
        project_id: null,
      }),
    ).toEqual({ channel: 'telegram:sales', chatId: '123' });
  });
});

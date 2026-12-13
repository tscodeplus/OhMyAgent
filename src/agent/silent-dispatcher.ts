/**
 * A reply dispatcher that says nothing (OhMyAgent).
 *
 * `AgentService.execute` always wants a dispatcher: the event bridge streams the
 * turn through it and the persister reads its footer/trace fields. A wake turn
 * (a finished background job reporting back, §16.3) has to run the turn — the
 * answer belongs in the conversation — but must not also render a card: it speaks
 * once, through the waker's delivery, and a silent turn is what makes that the
 * only copy.
 *
 * Every method is a no-op and every optional feature is absent on purpose: the
 * event bridge treats a missing `onPhase` / `onToolProgress` as "this surface
 * cannot show that", which is exactly true here and cheaper than a stub that
 * pretends otherwise.
 */

import type { ReplyDispatcher } from '../app/types.js';

/**
 * Marker the attach path reads: a silent dispatcher has no client behind it, so
 * a WebUI SSE dispatcher may take its place mid-turn without stealing a stream
 * from anyone (see AgentService.attachDispatcher).
 */
export interface SilentDispatcher extends ReplyDispatcher {
  readonly silent: true;
}

export function isSilentDispatcher(dispatcher: ReplyDispatcher | undefined): boolean {
  return (dispatcher as Partial<SilentDispatcher> | undefined)?.silent === true;
}

export function createSilentDispatcher(): SilentDispatcher {
  const noop = (): void => {};
  return {
    silent: true as const,
    onStart: noop,
    onTextDelta: noop,
    onReasoningDelta: noop,
    onToolStart: noop,
    onToolEnd: noop,
    setModel: noop,
    setAgentName: noop,
    setApprovalStatus: noop,
    setApprovalRecords: noop,
    getReplyMessageId: () => undefined,
    onComplete: noop,
    onError: noop,
    onAborted: noop,
  };
}

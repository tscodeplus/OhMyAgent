/**
 * Cross-component request: "scroll the open conversation to its beginning".
 *
 * The trigger is a double tap on a page title: the shell's mobile top bar
 * (session title) or the inbox transcript's own header. Both are rendered
 * outside `MessageList`, and `AppShell` in particular sits ABOVE the router
 * outlet — no ref (and no context) reaches the scroll container. The request
 * therefore travels as one window event, and only the list that opted in
 * (`scrollToTopOnRequest`: the chat page and the channel inbox) listens.
 */
const CHAT_SCROLL_TO_TOP_EVENT = 'oma:chat-scroll-to-top';

/** Ask the mounted conversation to scroll to the top. No-op when no chat list
 *  has opted in — the title of a non-chat page sends nothing. */
export function requestChatScrollToTop(): void {
  window.dispatchEvent(new Event(CHAT_SCROLL_TO_TOP_EVENT));
}

/** Subscribe to those requests. Returns the unsubscribe function. */
export function onChatScrollToTop(handler: () => void): () => void {
  window.addEventListener(CHAT_SCROLL_TO_TOP_EVENT, handler);
  return () => window.removeEventListener(CHAT_SCROLL_TO_TOP_EVENT, handler);
}

/**
 * Click handler for a page title that answers a DOUBLE tap/click with
 * `requestChatScrollToTop()`.
 *
 * Double, not single: the title sits where the thumb lands when the header is
 * grazed mid-flick, and a scroll jump out of that touch would be a bug, not a
 * shortcut. `detail` counts consecutive clicks in the same spot — 1 is the
 * first tap of a pair, 2 the completed double tap/click. Keyboard activation
 * reports 0 and is unambiguous, so it acts like a double tap.
 *
 * Takes the event structurally so this module stays free of React imports.
 */
export function handleScrollToTopGesture(e: { detail: number }): void {
  if (e.detail !== 0 && e.detail < 2) return;
  requestChatScrollToTop();
}

/**
 * Spread onto a title element (`<button {...titleScrollToTopHandlers}>`).
 *
 * Two entry points, because engines disagree on what a double tap produces:
 * Chrome reports the second tap's `click` with `detail: 2`, while iOS Safari
 * fires two `detail: 1` clicks and only signals the pair through `dblclick`.
 * Both can land for one gesture; the request is idempotent (an already-top
 * viewport and an already-unfollowed list are no-ops), so the double call is
 * harmless. A single tap on a desktop mouse behaves the same as on touch.
 */
export const titleScrollToTopHandlers = {
  onClick: handleScrollToTopGesture,
  onDoubleClick: requestChatScrollToTop,
};

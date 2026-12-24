import { useState, useCallback, useEffect } from 'react';
import { useParams, useNavigate, useLocation } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Bot } from 'lucide-react';
import { apiRequest } from '../../utils/api';
import { isElectron } from '../../utils/env';
import { devLog } from '../../utils/logger';
import { useProject } from '../../contexts/ProjectContext';
import { useWebSocket } from '../../contexts/WebSocketContext';
import { useToast } from '../ui/Toast';
import MessageList from './MessageList';
import ChatInput from './ChatInput';
import { VoiceCallProvider } from '../voice/VoiceCallProvider';
import { chatStreamStore } from '../../state/chat-stream-store';
import { fetchConfig, onConfigUpdated } from '../../utils/config-cache';
import { useChatStream, useChatTurnComplete } from '../../state/useChatStream';

import type { Session } from '../../types/session';
import type { Message } from '../../types/session';

export default function ChatView() {
  const { projectId, sessionId } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const { t } = useTranslation('common');
  const { showToast } = useToast();
  const { bumpSessionsRefreshKey } = useProject();
  // Streaming state lives in the session-scoped store, so it survives this
  // component unmounting (session switch, navigation, reload + re-attach).
  const stream = useChatStream(sessionId);
  const [refetchKey, setRefetchKey] = useState(0);
  /**
   * Whether a running turn's work strip starts expanded ("执行任务时展开工作过程").
   * Read from the shared config snapshot instead of streaming a setting into
   * every SSE frame, and re-read whenever this page writes the config — the
   * settings modal renders OVER this view, so saving a switch never remounts it
   * and a read-once value would keep expanding a switched-off strip until a full
   * page reload.
   */
  const [expandWorkTrace, setExpandWorkTrace] = useState(true);
  useEffect(() => {
    let cancelled = false;
    const read = () => {
      fetchConfig()
        .then((cfg) => {
          if (!cancelled) setExpandWorkTrace(cfg.expandWorkTrace !== false);
        })
        .catch(() => {
          /* Keep the default (expanded): the strip is a live aid, not a gate. */
        });
    };
    read();
    // `putConfig` invalidates the shared snapshot, so this read is a real fetch
    // of the document that was just written.
    const unsubscribe = onConfigUpdated(read);
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

  // Register/unregister with Desktop Bridge for remote tool execution.
  // The bridge runs in the Electron main process and needs to know which
  // session the user is currently viewing so it can forward tool calls
  // (file_read, file_write, shell) to the local machine.
  useEffect(() => {
    if (!isElectron() || !sessionId) return;

    const api = window.electronAPI;
    api?.bridgeRegisterSession(sessionId);

    return () => {
      api?.bridgeUnregisterSession(sessionId);
    };
  }, [sessionId]);

  /** Trigger an API refetch. */
  const triggerRefetch = useCallback(() => {
    setRefetchKey((k) => k + 1);
  }, []);

  // Opening a session is the moment a turn that outlived this tab becomes
  // relevant again: after a reload, a backgrounded window, or a turn started
  // in another tab. Ask the server for its in-flight baseline and continue the
  // live stream instead of showing an empty placeholder. No-op when the store
  // already holds a live stream (or already checked this session).
  useEffect(() => {
    if (!projectId || !sessionId) return;
    chatStreamStore.ensureAttached(sessionId, projectId);

    // Phones and PWAs rarely reload: the tab is suspended and resumed in
    // place. A wake-up therefore both re-probes this session (a turn may have
    // started while the app was frozen) and rebuilds a stream the suspension
    // killed. When this page was the one streaming, history is pulled again
    // too — the reconciliation deepseek-harness does on a reconnect, and the
    // only thing that repairs a view whose `agent_turn_complete` push or
    // terminal SSE event never arrived. Nothing to reconcile otherwise, so a
    // plain "come back to the app" does not throw away a paged-back history.
    const onWake = (force = false) => {
      const wasStreaming = chatStreamStore.isSending(sessionId);
      chatStreamStore.handleWake(sessionId, projectId, force);
      if (wasStreaming) triggerRefetch();
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') onWake();
    };
    // `pageshow` also fires on the initial load — only a bfcache restore is a
    // wake-up worth acting on.
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) onWake(true);
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('pageshow', onPageShow);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('pageshow', onPageShow);
    };
  }, [projectId, sessionId, triggerRefetch]);

  // A turn's `done`/`error` means the server persisted it — refetch history and
  // let MessageList prune the streaming bubbles (see handleRefetched).
  useChatTurnComplete(sessionId, triggerRefetch);

  // Listen for agent turn completion notifications via WebSocket.
  // When the SSE connection is lost mid-stream (page refresh, browser close,
  // navigation away), the agent keeps running on the server and persists
  // messages on completion. This WebSocket push triggers a refetch so the
  // UI auto-updates without the user needing to manually refresh.
  const { subscribe } = useWebSocket();
  useEffect(() => {
    if (!sessionId) return;
    const unsubscribeTurn = subscribe('agent_turn_complete', (data: any) => {
      if (data.sessionId !== sessionId) return;
      devLog('[ChatView] agent_turn_complete via WS — triggering refetch');
      // A live stream of our own handles its own done; refetching mid-stream
      // is still safe (pruning only drops bubbles the snapshot supersedes).
      triggerRefetch();
    });
    // Voice reply audio is saved shortly after the turn's persistence (TTS may
    // still be draining), so refetch once more to attach the historical bar.
    const unsubscribeVoiceAudio = subscribe('voice_audio_ready', (data: any) => {
      if (data?.sessionId !== sessionId) return;
      devLog('[ChatView] voice_audio_ready via WS — triggering refetch');
      triggerRefetch();
    });
    return () => {
      unsubscribeTurn();
      unsubscribeVoiceAudio();
    };
  }, [subscribe, sessionId, triggerRefetch]);

  /**
   * Prune streaming messages against a fresh API snapshot after a successful
   * refetch. Decisions live in the store (it owns the bubbles).
   */
  const handleRefetched = useCallback(
    (fetched?: Message[]) => {
      devLog('[ChatView] handleRefetched — pruning streaming messages');
      chatStreamStore.pruneAfterRefetch(sessionId, fetched ?? []);
    },
    [sessionId],
  );

  // Sessions known to hold history messages. A session NOT in this set (and
  // with no live streaming messages) is treated as a brand-new conversation:
  // its input renders centered (slightly below middle) instead of at the
  // bottom, and switches back to the bottom dock once the first message is
  // sent. Entries are only added (never removed) so returning to a session
  // with history doesn't flash the centered layout while the history fetches.
  const [nonEmptySessions, setNonEmptySessions] = useState<Set<string>>(() => new Set());
  const handleHistoryCount = useCallback((sid: string, count: number) => {
    if (count <= 0) return;
    setNonEmptySessions((prev) => {
      if (prev.has(sid)) return prev;
      const next = new Set(prev);
      next.add(sid);
      return next;
    });
  }, []);

  /** Create a session row in the active space (a chat/voice turn needs one). */
  const createEmptySession = useCallback(async (): Promise<Session | null> => {
    if (!projectId) return null;
    try {
      const session = await apiRequest<Session>(`/api/projects/${projectId}/sessions`, {
        method: 'POST',
        body: JSON.stringify({ baseTitle: t('chat.newSession') }),
      });
      bumpSessionsRefreshKey();
      return session;
    } catch {
      showToast(t('chat.createSessionError'), 'error');
      return null;
    }
  }, [projectId, bumpSessionsRefreshKey, showToast, t]);

  /** Create a session and navigate to it; the typed text rides along via
   *  navigation state and ChatInput auto-sends it as the first message.
   *  Called by ChatInput when the user sends with no session selected. */
  const handleQuickStart = useCallback(
    async (text: string) => {
      if (!projectId || !text.trim()) return;
      const session = await createEmptySession();
      if (!session) return;
      navigate(`/p/${projectId}/s/${session.id}`, { state: { initialMessage: text.trim() } });
    },
    [projectId, createEmptySession, navigate],
  );

  /** Phone button on the pre-session welcome composer: `/ws/voice` needs a
   *  persisted session, so create one and let VoiceCallProvider auto-start
   *  the call once the route lands on it. */
  const handleStartVoiceInNewSession = useCallback(async () => {
    if (!projectId) return;
    const session = await createEmptySession();
    if (!session) return;
    navigate(`/p/${projectId}/s/${session.id}`, { state: { startVoice: true } });
  }, [projectId, createEmptySession, navigate]);

  // No project selected
  if (!projectId) {
    return (
      <div className="flex h-full items-center justify-center">
        <div className="text-center px-8">
          <div className="inline-flex h-16 w-16 items-center justify-center rounded-2xl bg-neutral-100 dark:bg-neutral-800 mb-4">
            <Bot className="h-8 w-8 text-neutral-400 dark:text-neutral-500" strokeWidth={1.5} />
          </div>
          <p className="text-sm text-neutral-500 dark:text-neutral-400">{t('chat.noProject')}</p>
        </div>
      </div>
    );
  }

  // Chat view. The no-session (welcome) case and the empty new-session case
  // both render the SAME ChatInput centered — no-session just adds quick-start
  // mode (send creates a session first). Keeping a single return with the
  // same child structure keeps ChatInput mounted across the welcome → session
  // navigation, so drafts and pre-session file uploads survive.
  //
  // MessageList is keyed by sessionId: fresh fetch/pagination state per
  // session (also prevents the previous session's messages from flashing
  // while the new session's history loads).
  const centeredNewSession =
    !sessionId ||
    (!nonEmptySessions.has(sessionId) &&
      stream.messages.length === 0 &&
      !stream.thinking &&
      !stream.sending);
  const autoStartVoice = (location.state as { startVoice?: boolean } | null)?.startVoice === true;

  return (
    <div className="flex h-full flex-col">
      <div className={centeredNewSession ? 'hidden' : 'flex min-h-0 flex-1 flex-col'}>
        {sessionId && (
          <MessageList
            key={sessionId}
            projectId={projectId}
            sessionId={sessionId}
            streamingMessages={stream.messages}
            isThinking={stream.thinking}
            activity={stream.activity}
            retryStatus={stream.retryStatus}
            refetchKey={refetchKey}
            onRefetched={handleRefetched}
            hideEmptyState={centeredNewSession}
            onHistoryCount={handleHistoryCount}
            scrollToTopOnRequest
          />
        )}
      </div>
      {/* The running turn is handed to the composer, which owns the box it is
          now the top half of (see `ActivityDock`). VoiceCallProvider owns the
          per-page voice call so the inline composer surface and its high-rate
          ASR state stay out of ChatInput's render path. */}
      <VoiceCallProvider
        projectId={projectId}
        sessionId={sessionId}
        autoStart={autoStartVoice}
        onEnsureSession={handleStartVoiceInNewSession}
      >
        <ChatInput
          projectId={projectId}
          sessionId={sessionId}
          centered={centeredNewSession}
          activity={stream.activity}
          isThinking={stream.thinking}
          expandWorkTrace={expandWorkTrace}
          onQuickStart={handleQuickStart}
        />
      </VoiceCallProvider>
    </div>
  );
}

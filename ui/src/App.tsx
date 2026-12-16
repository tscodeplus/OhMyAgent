import { useEffect } from 'react';
import { Routes, Route, Navigate, useNavigate } from 'react-router-dom';
import { useAuth } from './contexts/AuthContext';
import { useProject } from './contexts/ProjectContext';
import AppShell from './components/app-shell/AppShell';
import LoginPage from './components/auth/LoginPage';
import ConnectionErrorPage from './components/auth/ConnectionErrorPage';
import ChatView from './components/chat/ChatView';
import SkillsView from './components/skills/SkillsView';
import FilesView from './components/files/FilesView';
import DashboardView from './components/dashboard/DashboardView';
import MemoryView from './components/memory/MemoryView';
import NotesView from './components/notes/NotesView';
import CronView from './components/cron/CronView';
import InboxView from './components/inbox/InboxView';
import BotsOverview from './components/bots/BotsOverview';
import BotHome from './components/bots/BotHome';
import JobDetail from './components/bots/JobDetail';
import { apiRequest, fetchProjectSessions } from './utils/api';
import { peekSessionPage } from './utils/session-cache';
import { syncLanguageToServer } from './utils/syncLanguage';
import i18n from './i18n/config';
import type { Session } from './types/session';

/** The row `GET /api/sessions/latest` returns: newest chat across every space. */
interface LatestProjectSession {
  id: string;
  projectId: string;
}

function HomePage() {
  const navigate = useNavigate();
  const { selectedProjectId, setSelectedSessionId } = useProject();

  useEffect(() => {
    const pid = selectedProjectId;
    if (!pid) {
      // ProjectProvider's ensure-default should have set this already;
      // only reachable if the backend is unreachable. Re-run when the
      // project id arrives later (e.g. the first ensure-default attempt
      // was 401-rejected with a stale token, then retried successfully) —
      // an empty dependency array here would strand the app on /dashboard.
      void navigate('/dashboard', { replace: true });
      return;
    }
    void (async () => {
      // Newest chat across EVERY space first. Resolving it per project (the
      // default space's first page) showed that space's newest conversation
      // even when another space had been active more recently, so a refresh
      // or restart landed on the wrong chat.
      try {
        const latest = await apiRequest<LatestProjectSession | null>('/api/sessions/latest');
        if (latest) {
          setSelectedSessionId(latest.id);
          void navigate(`/p/${latest.projectId}/s/${latest.id}`, { replace: true });
          return;
        }
      } catch {
        /* older server or transient failure — fall back to the default space */
      }
      // Try to find the most recently active session of the default space
      try {
        // The bootstrap already brought page one (see SessionList): reusing it
        // skips a round trip that costs about a second behind a tunnel. An
        // empty page is an answer too — there is nothing to look up.
        const primedPage = peekSessionPage(pid);
        const latest = primedPage
          ? primedPage.items[0]
          : (await fetchProjectSessions(pid, { limit: 1 })).items[0];
        if (latest) {
          setSelectedSessionId(latest.id);
          void navigate(`/p/${pid}/s/${latest.id}`, { replace: true });
          return;
        }
      } catch {
        /* fall through to create new session */
      }
      // No sessions exist — create one
      try {
        const session = await apiRequest<Session>(`/api/projects/${pid}/sessions`, {
          method: 'POST',
          body: JSON.stringify({ baseTitle: i18n.t('chat.newSession') }),
        });
        setSelectedSessionId(session.id);
        void navigate(`/p/${pid}/s/${session.id}`, { replace: true });
      } catch {
        void navigate(`/p/${pid}`, { replace: true });
      }
    })();
  }, [selectedProjectId, setSelectedSessionId, navigate]);

  return <div className="flex items-center justify-center h-full text-neutral-500">Loading...</div>;
}

export default function App() {
  const { isAuthenticated, isLoading, connectionError, remoteUrl, retryAuth } = useAuth();
  const { initialized } = useProject();

  // Sync the WebUI's display language to the server once we're authenticated.
  // The server renders slash-command/system text in its own i18n locale, which
  // only updates from config.yaml. The frontend keeps its language in
  // localStorage, so push it to the server on load (covers the case where the
  // language was selected in a previous session and the dropdown's onChange
  // never re-fires on a plain reload).
  useEffect(() => {
    if (isAuthenticated) {
      void syncLanguageToServer();
    }
  }, [isAuthenticated]);

  // Still validating token / establishing connection. Don't gate the login
  // page on project bootstrap: ensure-default only fires once the auth token
  // exists (the desktop shell injects it via IPC after mount), so an
  // unauthenticated user must reach LoginPage without waiting on it.
  if (isLoading || (isAuthenticated && !initialized)) {
    return (
      <div className="fixed inset-0 flex items-center justify-center bg-neutral-50 dark:bg-neutral-950">
        <div className="flex flex-col items-center gap-3">
          <svg className="h-6 w-6 animate-spin text-neutral-400" viewBox="0 0 24 24" fill="none">
            <circle
              cx="12"
              cy="12"
              r="10"
              stroke="currentColor"
              strokeWidth="3"
              className="opacity-25"
            />
            <path
              d="M4 12a8 8 0 018-8"
              stroke="currentColor"
              strokeWidth="3"
              className="opacity-75"
            />
          </svg>
          <p className="text-sm text-neutral-500 dark:text-neutral-400">Loading...</p>
        </div>
      </div>
    );
  }

  if (!isAuthenticated) {
    // Show connection error page when a specific error prevented auth
    // (e.g. remote gateway unreachable), so the user can switch to local
    // or reconfigure instead of staring at a bare login form.
    if (connectionError) {
      return (
        <ConnectionErrorPage error={connectionError} remoteUrl={remoteUrl} onRetry={retryAuth} />
      );
    }
    return <LoginPage />;
  }

  return (
    <Routes>
      <Route element={<AppShell />}>
        <Route path="/" element={<HomePage />} />
        <Route path="/p/:projectId" element={<ChatView />} />
        <Route path="/p/:projectId/s/:sessionId" element={<ChatView />} />
        <Route path="/skills" element={<SkillsView />} />
        <Route path="/files" element={<FilesView />} />
        <Route path="/dashboard" element={<DashboardView />} />
        <Route path="/memory" element={<MemoryView />} />
        {/* Notes replaced the knowledge hub: pages, the review queue and the
            entity graph were one surface built around nightly curation, and the
            feature that is actually used is "capture this conversation into a
            note" (MyDocs/NOTES_LAYER_PLAN.md). */}
        <Route path="/notes" element={<NotesView />} />
        {/* `/notes/new` is deliberately not a route of its own: it matches
            `/notes/:noteId`, which is what lets `useParams` report the id `new` — a
            static route would match too, but with no params, and the form would
            then have to sniff `location`. Note ids are `nt_…`, so the word `new`
            can never be a real note. */}
        <Route path="/notes/:noteId" element={<NotesView />} />
        {/* Both prefixes are dead, but old bookmarks and the historical
            `/knowledge` deep links still land somewhere that works. */}
        <Route path="/knowledge/*" element={<Navigate to="/notes" replace />} />
        <Route path="/graph/*" element={<Navigate to="/notes" replace />} />
        <Route path="/cron" element={<CronView />} />
        <Route path="/inbox/:sessionId" element={<InboxView />} />
        {/* Bot layer (MyDocs/BOT_FEATURE_PLAN.md §16.2). The routes exist
            unconditionally and the pages render their own "how to enable" empty
            state while `bots:` is off (§17.1), so a deep link neither 404s nor
            promises a board that cannot exist; the sidebar entry is what gates
            discovery. */}
        <Route path="/bots" element={<BotsOverview />} />
        {/* Job-first entry point: chat references and the dock's L0 rows know a
            job id but not its bot. JobDetail resolves the rest from the job, and
            its back link falls back to /bots. */}
        <Route path="/bots/jobs/:jobId" element={<JobDetail />} />
        <Route path="/bots/:botId" element={<BotHome />} />
        <Route path="/bots/:botId/jobs/:jobId" element={<JobDetail />} />
      </Route>
    </Routes>
  );
}

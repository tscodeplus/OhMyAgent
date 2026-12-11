import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Outlet, useNavigate, useParams, useLocation } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import {
  PanelLeftOpen,
  PanelLeftClose,
  Settings as SettingsIcon,
  Bot,
  Sparkles,
  Folder,
  BarChart3,
  Database,
  NotebookPen,
  Clock,
  ChevronDown,
  MessageSquarePlus,
} from 'lucide-react';
import { useProject } from '../../contexts/ProjectContext';
import { useSettings } from '../../contexts/SettingsContext';
import { useBotsOverview } from '../../state/bots-store';
import { useWebSocket } from '../../contexts/WebSocketContext';
import { apiRequest, fetchProjectSession } from '../../utils/api';
import { useDesktopPlatform } from '../../utils/desktop';
import { BotLayerIcon } from '../../lib/bot-icon';
import { titleScrollToTopHandlers } from '../../lib/chat-scroll';
import { rememberNewSession } from '../../utils/session-cache';
import { useToast } from '../ui/Toast';
import ProjectList from './ProjectList';
import InboxSidebar from '../inbox/InboxSidebar';
import ArchiveSidebar from '../archive/ArchiveSidebar';
import BotsLiveBridge from '../bots/BotsLiveBridge';
import SettingsModal from '../settings/SettingsModal';
import SetupWizard from '../setup-wizard/SetupWizard';
import CreateProjectModal from '../project-wizard/CreateProjectModal';
import DesktopCaption from './DesktopCaption';
import { NotesProvider } from '../notes/NotesContext';
import NotesFloatingBall from '../notes/NotesFloatingBall';
import type { Project } from '../../types/project';
import type { Session } from '../../types/session';

const SIDEBAR_MIN = 200;
const SIDEBAR_MAX = 480;
const SIDEBAR_DEFAULT = 248;
// Collapsed rail geometry (mimics deepseek-harness-desktop): a 24px icon
// column between 10px side paddings — 56px total, 36px controls, 12px rhythm.
const SIDEBAR_COLLAPSED = 56;

type Tab = {
  id: string;
  path: string;
  labelKey: string;
  icon: typeof Bot;
  /** Rendered as a pill beside the label (and as a dot on the rail). */
  badgeKey?: string;
};

// The chat shortcut lives outside the tools drawer: expanded, the pinned
// "对话" (chat spaces) section at the bottom of the sidebar replaces it;
// the collapsed rail keeps it as its first icon (the reference project's
// rail shows its workspace icons) so a tool page can jump straight back.
const CHAT_TAB: Tab = { id: 'chat', path: '/', labelKey: 'tabs.chat', icon: Bot };

// Secondary tools — flat peers of the chat section below it.
const TOOL_TABS: Tab[] = [
  // Notes replaced the knowledge hub (pages + review queue + entity graph) —
  // see `MyDocs/NOTES_LAYER_PLAN.md`. The knowledge tab's three sub-pages fed a
  // corpus nobody curated by hand, while the interaction that gets used is
  // "capture this conversation".
  { id: 'notes', path: '/notes', labelKey: 'tabs.notes', icon: NotebookPen },
  { id: 'skills', path: '/skills', labelKey: 'tabs.skills', icon: Sparkles },
  { id: 'files', path: '/files', labelKey: 'tabs.files', icon: Folder },
  { id: 'memory', path: '/memory', labelKey: 'tabs.memory', icon: Database },
  { id: 'cron', path: '/cron', labelKey: 'tabs.cron', icon: Clock },
  { id: 'dashboard', path: '/dashboard', labelKey: 'tabs.dashboard', icon: BarChart3 },
];

const RAIL_TABS: Tab[] = [CHAT_TAB, ...TOOL_TABS];

/**
 * The bot board (MyDocs/BOT_FEATURE_PLAN.md §16.2).
 *
 * Kept out of {@link TOOL_TABS} instead of being filtered from it, because the
 * entry's gate is `bots:` *existing*, not the layer being on (§17.1): an absent
 * section must render exactly the shell that predates this feature, while a
 * section that is configured but switched off keeps the entry point that leads to
 * the "how to enable" empty state.
 */
const BOTS_TAB: Tab = {
  id: 'bots',
  path: '/bots',
  labelKey: 'tabs.bots',
  icon: BotLayerIcon,
  badgeKey: 'tabs.experimental',
};

export default function AppShell() {
  const { t } = useTranslation('common');
  const navigate = useNavigate();
  const location = useLocation();
  const { projectId, sessionId } = useParams();
  const { selectedProjectId, setSelectedProjectId, setSelectedSessionId, bumpSessionsRefreshKey } =
    useProject();
  const { settingsOpen, settingsTab, settingsSubTab, setSettingsOpen } = useSettings();
  // `GET /api/bots` answers `{ enabled: false, configured: false }` while `bots:`
  // is absent, and `configured: true` while the section exists but is switched off
  // (§17.1) — one shared read, also used by the bot pages.
  const { configured: botsConfigured } = useBotsOverview();
  const { showToast } = useToast();
  const { subscribe } = useWebSocket();
  // Chat navigation flyout (collapsed rail): conversation spaces + sessions
  // for switching chats without hiding the currently open conversation.
  const toolTabs: Tab[] = botsConfigured ? [...TOOL_TABS, BOTS_TAB] : TOOL_TABS;
  const railTabs: Tab[] = botsConfigured ? [...RAIL_TABS, BOTS_TAB] : RAIL_TABS;
  const [chatNavOpen, setChatNavOpen] = useState(false);
  const chatNavRef = useRef<HTMLDivElement>(null);
  const chatRailBtnRef = useRef<HTMLButtonElement>(null);
  /** Full title of the current session, for the desktop caption strip. */
  const [currentSessionTitle, setCurrentSessionTitle] = useState<string | null>(null);

  // Listen for cron delivery notifications via WebSocket
  useEffect(() => {
    return subscribe('cron_delivery', (data: any) => {
      showToast(`${data.title}\n${data.text}\n${data.footer || ''}`, 'info', 8000);
    });
  }, [subscribe, showToast]);

  // Listen for config change notifications (e.g. from file watcher hot-reload).
  // Skip when SettingsModal is open — the modal shows its own restart toast.
  useEffect(() => {
    return subscribe('config_changed', (data: any) => {
      if (settingsOpen) return; // SettingsModal handles its own notification
      if (
        data.restartRequired &&
        Array.isArray(data.restartReasons) &&
        data.restartReasons.length > 0
      ) {
        const reasonsText = data.restartReasons.join(', ');
        showToast(`Config updated — restart required for: ${reasonsText}`, 'info', 8000);
      }
    });
  }, [subscribe, showToast, settingsOpen]);

  // One-click service restart (SettingsModal): the flag is set right before
  // the page reloads once /api/health responds again — confirm success here.
  useEffect(() => {
    try {
      if (sessionStorage.getItem('ohmyagent_restarted') === '1') {
        sessionStorage.removeItem('ohmyagent_restarted');
        showToast(t('settings.restartDone'), 'success', 3000);
      }
    } catch {
      /* noop */
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Desktop platform — the frameless caption differs per OS: macOS keeps its
  // native traffic lights (custom buttons hidden, sidebar clears them), while
  // Windows/Linux draw their own window controls at the top right.
  const platform = useDesktopPlatform();
  const isMac = platform === 'macos';

  const [sidebarWidth, setSidebarWidth] = useState(() => {
    try {
      const n = Number(localStorage.getItem('oma-sidebar-width'));
      if (Number.isFinite(n)) return Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, n));
    } catch {}
    return SIDEBAR_DEFAULT;
  });
  const [isResizing, setIsResizing] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(() => {
    try {
      return localStorage.getItem('oma-sidebar-collapsed') !== 'true';
    } catch {
      return true;
    }
  });
  // Narrow viewports auto-collapse the sidebar to the rail (mimics
  // deepseek-harness-desktop's SIDEBAR_AUTO_COLLAPSE = 1024); a manual toggle
  // while narrow flips this override instead of the wide preference.
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth);
  const [narrowExpanded, setNarrowExpanded] = useState(false);
  const [mobileSidebar, setMobileSidebar] = useState(false);
  const [showCreateProject, setShowCreateProject] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  // Titleless tools drawer — open by default; collapsing frees the whole
  // block for the chat section above (persisted).
  const [toolsOpen, setToolsOpen] = useState(() => {
    try {
      return localStorage.getItem('oma-sidebar-tools-open') !== 'false';
    } catch {
      return true;
    }
  });
  const toggleTools = useCallback(() => {
    setToolsOpen((v) => {
      const n = !v;
      try {
        localStorage.setItem('oma-sidebar-tools-open', String(n));
      } catch {}
      return n;
    });
  }, []);

  useEffect(() => {
    const onResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  const narrow = viewportWidth < 1024;
  const sidebarVisible = narrow ? narrowExpanded : sidebarOpen;

  // ─── Setup Wizard ───
  const [showSetupWizard, setShowSetupWizard] = useState(false);
  const [wizardData, setWizardData] = useState<{
    language: 'zh-CN' | 'en';
    providers: Array<{ id: string; name: string; knownModels: string[] }>;
  } | null>(null);

  useEffect(() => {
    apiRequest<{
      showWizard: boolean;
      currentLanguage: 'zh-CN' | 'en';
      providers: Array<{ id: string; name: string; knownModels: string[] }>;
    }>('/api/config/minimal-check')
      .then((data) => {
        if (data.showWizard) {
          setWizardData({ language: data.currentLanguage, providers: data.providers });
          setShowSetupWizard(true);
        }
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (projectId && projectId !== selectedProjectId) setSelectedProjectId(projectId);
  }, [projectId, selectedProjectId, setSelectedProjectId]);

  const toggleSidebar = useCallback(() => {
    if (narrow) {
      // Inside the mobile drawer the button means "dismiss the drawer";
      // outside it flips the re-expand override (wide preference untouched).
      if (mobileSidebar) {
        setMobileSidebar(false);
        return;
      }
      setNarrowExpanded((v) => !v);
      return;
    }
    setSidebarOpen((v) => {
      const n = !v;
      try {
        localStorage.setItem('oma-sidebar-collapsed', String(!n));
      } catch {}
      return n;
    });
  }, [narrow, mobileSidebar]);

  const handleResizeStart = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      const sx = e.clientX;
      const sw = sidebarWidth;
      setIsResizing(true);
      const mm = (ev: MouseEvent) =>
        setSidebarWidth(Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, sw + ev.clientX - sx)));
      const mu = () => {
        setIsResizing(false);
        document.removeEventListener('mousemove', mm);
        document.removeEventListener('mouseup', mu);
        queueMicrotask(() => {
          const el = document.querySelector('[data-sidebar]');
          const w = (el as HTMLElement)?.offsetWidth;
          if (w && Number.isFinite(w))
            try {
              localStorage.setItem('oma-sidebar-width', String(Math.round(w)));
            } catch {}
        });
      };
      document.addEventListener('mousemove', mm);
      document.addEventListener('mouseup', mu);
    },
    [sidebarWidth],
  );

  const handleProjectCreated = useCallback(
    (p: Project) => {
      setShowCreateProject(false);
      setSelectedProjectId(p.id);
      setRefreshKey((k) => k + 1);
      navigate(`/p/${p.id}`);
    },
    [navigate, setSelectedProjectId],
  );

  const isChatArea = location.pathname.startsWith('/p/');
  // Pages whose content is a scrollable transcript: the project conversation
  // and the read-only channel inbox. Their titles answer a double tap with
  // "back to the beginning of the transcript" (see handleScrollToTopGesture).
  const isTranscriptPage = isChatArea || location.pathname.startsWith('/inbox/');

  // Current session title — replaces the opaque project id in the desktop
  // caption ("<projectId> / 对话" → the session's full title). Fetched from
  // the sessions list and refreshed on a timer so auto-titled/renamed
  // sessions stay in sync with the sidebar.
  useEffect(() => {
    if (!isChatArea || !projectId || !sessionId) {
      setCurrentSessionTitle(null);
      return;
    }
    let cancelled = false;
    const load = async () => {
      try {
        // By-id lookup, archived included: this only resolves the title of the
        // session that is already open. A page of the list cannot be counted on
        // to contain it, and an archived conversation is still readable — its
        // caption must not collapse to "对话" just because it left the sidebar.
        const s = await fetchProjectSession(projectId, sessionId);
        if (cancelled) return;
        setCurrentSessionTitle(
          s ? s.title || (s.metadata && (s.metadata as any).title) || t('chat.newSession') : null,
        );
      } catch {
        /* keep the previous title */
      }
    };
    load();
    const timer = setInterval(() => {
      void load();
    }, 30000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [isChatArea, projectId, sessionId, t]);

  // The chat nav flyout is a temporary overlay — retract it automatically
  // when it's not in use: click outside, Escape, or any navigation. The rail
  // chat icon click itself toggles (it's excluded from outside clicks).
  useEffect(() => {
    if (!chatNavOpen) return;
    const onDocMouseDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (chatNavRef.current?.contains(target)) return;
      if (chatRailBtnRef.current?.contains(target)) return;
      setChatNavOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setChatNavOpen(false);
    };
    document.addEventListener('mousedown', onDocMouseDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onDocMouseDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [chatNavOpen]);

  // location.key changes on every navigation — including selecting the
  // session that is already open (same pathname) — so the flyout retracts
  // in all cases.
  useEffect(() => {
    setChatNavOpen(false);
  }, [location.key]);

  // Same idea for the mobile drawer: retract once navigation happens
  // (space/session selected) — while purely internal taps (tools drawer
  // toggle, collapse, project menus) leave it open.
  useEffect(() => {
    setMobileSidebar(false);
  }, [location.key]);

  // Expanding the sidebar reveals the full conversation list — the flyout
  // would just overlap it, so close it.
  useEffect(() => {
    if (sidebarVisible) setChatNavOpen(false);
  }, [sidebarVisible]);

  // Tool tabs navigate away (and close the flyout). The chat tab toggles the
  // navigation flyout instead of re-navigating to the latest session — the
  // currently open conversation stays visible underneath.
  const handleTabClick = useCallback(
    (tab: Tab) => {
      if (tab.path !== '/') {
        setChatNavOpen(false);
        navigate(tab.path);
        return;
      }
      setChatNavOpen((v) => !v);
    },
    [navigate],
  );

  const isTabActive = (tab: Tab) =>
    tab.path === '/'
      ? isChatArea || location.pathname === '/'
      : location.pathname.startsWith(tab.path);

  // Caption strip text (subtle, so the shell still reads as toolbar-free).
  const pageTitle = location.pathname.startsWith('/skills')
    ? t('nav.skills')
    : location.pathname.startsWith('/files')
      ? t('nav.files')
      : location.pathname.startsWith('/dashboard')
        ? t('nav.dashboard')
        : location.pathname.startsWith('/memory')
          ? t('nav.memory')
          : location.pathname.startsWith('/notes')
            ? t('nav.notes')
            : location.pathname.startsWith('/cron')
              ? t('nav.cron')
              : location.pathname.startsWith('/bots')
                ? t('nav.bots')
                : location.pathname.startsWith('/inbox')
                  ? t('inbox.title')
                  : isChatArea
                    ? t('tabs.chat')
                    : 'OhMyAgent';
  // In the chat area the caption shows the current session's full title
  // (the opaque project id is useless there); other pages keep id / page.
  const captionText = isChatArea
    ? (currentSessionTitle ?? t('tabs.chat'))
    : selectedProjectId
      ? `${selectedProjectId} / ${pageTitle}`
      : pageTitle;

  // Mobile top-bar "new chat" — creates a session in the space that is open
  // (the same thing the sidebar's per-space + does) and lands on it. Only the
  // phone bar carries the button: on desktop the title lives in the window
  // caption strip, and the sidebar's own + already covers this.
  const [creatingSession, setCreatingSession] = useState(false);
  const handleNewSession = useCallback(async () => {
    if (!projectId || creatingSession) return;
    setCreatingSession(true);
    try {
      const s = await apiRequest<Session>(`/api/projects/${projectId}/sessions`, {
        method: 'POST',
        body: JSON.stringify({ baseTitle: t('chat.newSession') }),
      });
      setSelectedProjectId(projectId);
      setSelectedSessionId(s.id);
      // A phone drawer is torn down by this very navigation, so the new row has
      // to reach the remembered first page, not just a refetch (see
      // `rememberNewSession`).
      rememberNewSession(projectId, s);
      bumpSessionsRefreshKey();
      navigate(`/p/${projectId}/s/${s.id}`);
    } catch {
      showToast(t('chat.createSessionError'), 'error');
    } finally {
      setCreatingSession(false);
    }
  }, [
    projectId,
    creatingSession,
    t,
    setSelectedProjectId,
    setSelectedSessionId,
    bumpSessionsRefreshKey,
    navigate,
    showToast,
  ]);

  // Double-tap on the mobile top-bar title scrolls the conversation back to
  // its beginning (logic and rationale in `lib/chat-scroll.ts`).

  const sidebarEl = (
    <aside
      data-sidebar
      className={`relative h-full w-full overflow-hidden border-r border-neutral-200 bg-neutral-50 text-neutral-900 dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-100 ${isMac ? 'pt-8' : 'pt-safe'}`}
    >
      {/* Expanded content */}
      <div
        className={`absolute inset-0 flex flex-col transition-opacity duration-200 ${sidebarVisible || mobileSidebar ? 'opacity-100' : 'pointer-events-none opacity-0'}`}
      >
        {/* Header — brand + collapse toggle. On macOS the native traffic
            lights overlay the top strip; the extra margin gives the brand
            row a little more breathing room below them. */}
        <div
          className={`flex h-16 shrink-0 items-center justify-between pl-2 pr-4 ${isMac ? 'mt-3' : ''}`}
        >
          <button
            type="button"
            onClick={() => navigate('/')}
            className="flex items-center gap-2 rounded-md p-1 transition hover:opacity-80"
          >
            <BrandMark className="h-6 w-6" />
            <span className="text-[15px] font-semibold tracking-tight text-neutral-800 dark:text-neutral-200">
              OhMyAgent
            </span>
          </button>
          <button
            type="button"
            onClick={toggleSidebar}
            title={t('sidebar.collapse')}
            aria-label={t('sidebar.collapse')}
            className="inline-flex h-8 w-8 items-center justify-center rounded-md text-neutral-500 hover:bg-neutral-100 hover:text-neutral-900 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100"
          >
            <PanelLeftClose className="h-4 w-4" strokeWidth={1.75} />
          </button>
        </div>

        {/* Chat spaces — pinned at the top, the primary area of the sidebar */}
        <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-2">
          <ProjectList
            refreshKey={refreshKey}
            onRefresh={() => setRefreshKey((k) => k + 1)}
            onCreateProject={() => setShowCreateProject(true)}
          />
          {/* IM channels inbox — same scrolling column, below the chats. */}
          <InboxSidebar refreshKey={refreshKey} onChanged={() => setRefreshKey((k) => k + 1)} />
          {/* 归档 — a peer of the inbox. Rows keep the owner they had before
              archiving, so the section groups by project / channel instead of
              inventing a second filing system. */}
          <ArchiveSidebar refreshKey={refreshKey} onChanged={() => setRefreshKey((k) => k + 1)} />
        </div>

        {/* Panels drawer — labelled expand/collapse row (the visible label
            doubles as the toggle text); collapsing gives the chat section
            above the whole remaining space. */}
        <div className="mt-4 shrink-0 border-t border-neutral-200/70 dark:border-neutral-800/70">
          {/* Whole row is the toggle — a full-width hit target with the
              action label (“expand/collapse panels”) flush left beside the
              rotating chevron: folded points right, expanded points down. */}
          <button
            type="button"
            onClick={toggleTools}
            aria-expanded={toolsOpen}
            aria-label={toolsOpen ? t('sidebar.collapsePanels') : t('sidebar.expandPanels')}
            className="flex h-8 w-full items-center gap-1.5 px-3 text-neutral-500 transition-colors hover:bg-neutral-100 hover:text-neutral-900 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100"
          >
            <ChevronDown
              className={`h-3.5 w-3.5 shrink-0 transition-transform duration-200 ${toolsOpen ? '' : '-rotate-90'}`}
              strokeWidth={1.75}
            />
            <span className="truncate text-[13px]">
              {toolsOpen ? t('sidebar.collapsePanels') : t('sidebar.expandPanels')}
            </span>
          </button>
          {toolsOpen && (
            <nav className="px-2 pb-1" aria-label={t('nav.panels')} role="tablist">
              <div className="space-y-0">
                {toolTabs.map((tab) => {
                  const Icon = tab.icon;
                  const active = isTabActive(tab);
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      onClick={() => handleTabClick(tab)}
                      className={`flex h-7 w-full items-center gap-1.5 rounded-lg px-3 text-[13px] transition-colors ${
                        active
                          ? 'bg-neutral-100 font-medium text-neutral-900 dark:bg-neutral-800 dark:text-neutral-100'
                          : 'text-neutral-600 hover:bg-neutral-100 hover:text-neutral-900 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100'
                      }`}
                    >
                      <Icon className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} />
                      <span className="truncate">{t(tab.labelKey)}</span>
                      {/* "Experimental" is part of the entry, not a footnote: the
                          bot layer can change shape between releases (§17). */}
                      {tab.badgeKey && (
                        <span className="ml-auto shrink-0 rounded bg-amber-50 px-1 py-0.5 text-[9px] font-semibold uppercase tracking-wide text-amber-700 dark:bg-amber-950/50 dark:text-amber-300">
                          {t(tab.badgeKey)}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </nav>
          )}
        </div>

        {/* Settings */}
        <div className="shrink-0 border-t border-neutral-200 px-2 py-1 dark:border-neutral-800">
          <button
            type="button"
            onClick={() => setSettingsOpen(true)}
            className="flex h-10 w-full items-center justify-start gap-2 rounded-lg px-6 text-sm font-medium text-neutral-600 hover:bg-neutral-100 hover:text-neutral-900 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100"
          >
            <SettingsIcon className="h-[18px] w-[18px]" strokeWidth={1.75} />
            <span>{t('sidebar.settings')}</span>
          </button>
        </div>
      </div>

      {/* Collapsed rail — 56px icon column, mimics deepseek-harness-desktop.
          Hidden whenever the expanded layer shows: desktop-expanded OR the
          mobile drawer (it must not sit on top of the drawer blocking taps). */}
      <div
        className={`absolute inset-0 flex flex-col items-center px-[10px] pb-2 pt-[18px] transition-opacity duration-200 ${sidebarVisible || mobileSidebar ? 'pointer-events-none opacity-0' : 'opacity-100'}`}
      >
        {/* Rail logo: brand mark at rest, expand affordance on hover */}
        <button
          type="button"
          onClick={toggleSidebar}
          title={t('sidebar.expand')}
          aria-label={t('sidebar.expand')}
          className="group flex h-9 w-9 items-center justify-center rounded-full text-neutral-600 hover:bg-neutral-100 dark:text-neutral-400 dark:hover:bg-neutral-800"
        >
          <BrandMark className="h-6 w-6 group-hover:hidden" />
          <PanelLeftOpen
            className="hidden h-[18px] w-[18px] group-hover:block"
            strokeWidth={1.75}
          />
        </button>

        <nav
          className="mt-3 flex flex-col items-center gap-1"
          aria-label={t('nav.main')}
          role="tablist"
        >
          {railTabs.map((tab) => {
            const Icon = tab.icon;
            const active = isTabActive(tab) || (tab.id === 'chat' && chatNavOpen);
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => handleTabClick(tab)}
                title={t(tab.labelKey)}
                aria-label={t(tab.labelKey)}
                ref={tab.id === 'chat' ? chatRailBtnRef : undefined}
                className={`relative flex h-9 w-9 items-center justify-center rounded-lg transition-colors ${
                  active
                    ? 'bg-neutral-100 text-neutral-900 dark:bg-neutral-800 dark:text-neutral-100'
                    : 'text-neutral-500 hover:bg-neutral-100 hover:text-neutral-900 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100'
                }`}
              >
                <Icon className="h-[18px] w-[18px]" strokeWidth={1.75} />
                {tab.badgeKey && (
                  // No room for a pill in a 36px rail: a dot (with the label in the
                  // accessible name) says "experimental" without widening the column.
                  <span className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-amber-500" />
                )}
              </button>
            );
          })}
        </nav>

        <div className="flex-1" />

        <button
          type="button"
          onClick={() => setSettingsOpen(true)}
          title={t('sidebar.settings')}
          aria-label={t('sidebar.settings')}
          className="flex h-9 w-9 items-center justify-center rounded-lg text-neutral-500 hover:bg-neutral-100 hover:text-neutral-900 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100"
        >
          <SettingsIcon className="h-[18px] w-[18px]" strokeWidth={1.75} />
        </button>
      </div>

      {/* Resize handle — only while expanded */}
      {sidebarVisible && (
        <div
          role="separator"
          aria-orientation="vertical"
          onMouseDown={handleResizeStart}
          onDoubleClick={() => {
            setSidebarWidth(SIDEBAR_DEFAULT);
            try {
              localStorage.setItem('oma-sidebar-width', String(SIDEBAR_DEFAULT));
            } catch {}
          }}
          className={`absolute inset-y-0 right-0 z-10 hidden w-1 cursor-col-resize select-none transition-colors md:block ${isResizing ? 'bg-blue-500/60' : 'hover:bg-neutral-300/70 dark:hover:bg-neutral-700/70'}`}
        />
      )}
      {isResizing && (
        <div className="fixed inset-0 z-[60] cursor-col-resize" style={{ userSelect: 'none' }} />
      )}
    </aside>
  );

  return (
    <NotesProvider>
      {/* The board's live half, mounted once for the whole shell (§16.7). */}
      <BotsLiveBridge />
      <div className="fixed inset-0 flex bg-white text-neutral-900 dark:bg-neutral-950 dark:text-neutral-100">
        {/* Mobile overlay — closes sidebar after navigation */}
        {mobileSidebar && (
          <div className="fixed inset-0 z-50 flex md:hidden">
            <div
              className="fixed inset-0 bg-black/40 backdrop-blur-sm"
              onClick={() => setMobileSidebar(false)}
            />
            <div className="relative h-full w-[85vw] max-w-sm">{sidebarEl}</div>
          </div>
        )}

        {/* Desktop sidebar — the width animates between expanded and the 56px rail */}
        <div
          className="hidden shrink-0 overflow-hidden transition-[width] duration-300 ease-in-out md:block"
          style={{ width: sidebarVisible ? sidebarWidth : SIDEBAR_COLLAPSED }}
        >
          {sidebarEl}
        </div>

        {/* Main column — phones get a fixed-location top bar (drawer entry +
          current page/session title) instead of a floating button that
          overlays page content; desktop keeps content flush at the top
          (browser) or under the drag-region caption strip (desktop shell). */}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {/* Mobile top bar — md:hidden. data-topbar identifies the fixed top
            strip (session title) so upward popovers (chat model/agent menus)
            can size themselves to stay below it. */}
          <div
            data-topbar
            className="flex h-11 shrink-0 items-center gap-1 border-b border-neutral-200 bg-white px-2 pt-safe md:hidden dark:border-neutral-800 dark:bg-neutral-950"
          >
            <button
              type="button"
              onClick={() => setMobileSidebar(true)}
              aria-label={t('sidebar.expand')}
              className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-neutral-600 hover:bg-neutral-100 dark:text-neutral-300 dark:hover:bg-neutral-800"
            >
              <PanelLeftOpen className="h-4 w-4" strokeWidth={1.75} />
            </button>
            {/* Double-tap the session title to scroll the transcript back to
              its beginning — the phone equivalent of the "back to bottom" pill
              at the other end. The title is the tap target (there is no room
              for a separate button in a 44px bar) and stays a plain label on
              pages without a transcript behind it: only the conversation and
              the channel inbox render one. */}
            {isTranscriptPage && sessionId ? (
              <button
                type="button"
                {...titleScrollToTopHandlers}
                // No `title`: this bar only exists below `md`, where a mouse
                // hover that could show the tooltip does not happen — the
                // accessible name is the only place the gesture is announced.
                aria-label={`${captionText} — ${t('chat.scrollToTop')}`}
                className="min-w-0 flex-1 touch-manipulation truncate rounded-md px-1 py-1 text-left text-[13px] font-medium text-neutral-700 transition-colors active:bg-neutral-100 dark:text-neutral-300 dark:active:bg-neutral-800"
              >
                {captionText}
              </button>
            ) : (
              <span className="min-w-0 flex-1 truncate px-1 text-[13px] font-medium text-neutral-700 dark:text-neutral-300">
                {captionText}
              </span>
            )}
            {/* New chat, right-aligned on the title row: the transcript pages
              are where a conversation exists to start another one from. */}
            {isChatArea && projectId && (
              <button
                type="button"
                onClick={handleNewSession}
                disabled={creatingSession}
                aria-label={t('sidebar.newSession')}
                className="inline-flex h-9 w-9 shrink-0 touch-manipulation items-center justify-center rounded-lg text-neutral-600 transition-colors hover:bg-neutral-100 active:bg-neutral-100 disabled:opacity-40 dark:text-neutral-300 dark:hover:bg-neutral-800 dark:active:bg-neutral-800"
              >
                <MessageSquarePlus className="h-4 w-4" strokeWidth={1.75} />
              </button>
            )}
          </div>
          {/* `data-notes-column` is the conversation column, read by the notes review
            drawer so that expanding a draft card on a wide screen lands on the same
            rails as the conversation instead of floating over the sidebar. */}
          <main data-notes-column className="flex min-h-0 min-w-0 flex-1 flex-col">
            <DesktopCaption mac={isMac} text={captionText} />
            <div className="min-h-0 flex-1 overflow-hidden">
              <Outlet />
            </div>
          </main>
        </div>

        {/* Chat navigation flyout — slides out beside the collapsed rail so the
          open conversation stays visible; conversation spaces + session list
          for quick switching. Auto-retracts when not in use. */}
        <div
          ref={chatNavRef}
          aria-label={t('sidebar.projects')}
          className={`absolute inset-y-0 left-0 z-30 hidden w-[300px] flex-col border-r border-neutral-200 bg-white shadow-2xl transition-[transform,opacity] duration-200 ease-out md:flex dark:border-neutral-800 dark:bg-neutral-900 ${
            chatNavOpen
              ? 'translate-x-14 opacity-100'
              : 'pointer-events-none -translate-x-full opacity-0'
          }`}
        >
          <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-3 pt-2">
            <ProjectList
              refreshKey={refreshKey}
              onRefresh={() => setRefreshKey((k) => k + 1)}
              onCreateProject={() => setShowCreateProject(true)}
            />
            <InboxSidebar refreshKey={refreshKey} onChanged={() => setRefreshKey((k) => k + 1)} />
            <ArchiveSidebar refreshKey={refreshKey} onChanged={() => setRefreshKey((k) => k + 1)} />
          </div>
        </div>

        {settingsOpen && (
          <SettingsModal
            onClose={() => setSettingsOpen(false)}
            initialTab={settingsTab ?? undefined}
            initialSubTab={settingsSubTab ?? undefined}
          />
        )}
        {showSetupWizard && wizardData && (
          <SetupWizard
            initialLanguage={wizardData.language}
            providers={wizardData.providers}
            onComplete={() => setShowSetupWizard(false)}
            onDismiss={() => setShowSetupWizard(false)}
          />
        )}
        {showCreateProject && (
          <CreateProjectModal
            onClose={() => setShowCreateProject(false)}
            onCreated={handleProjectCreated}
          />
        )}

        {/* The notes ball rides above every page: capture has to be reachable
          from the conversation where the thing happened, not only from the
          notes page. Review lives on the notes page — the ball only captures. */}
        <NotesFloatingBall />
      </div>
    </NotesProvider>
  );
}

// Brand mark — the app icon's indigo rounded square + O ring, inlined so the
// expanded header and the collapsed rail carry the real logo.
function BrandMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 1024 1024" className={className} aria-hidden="true">
      <defs>
        <linearGradient id="oma-brand-bg" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#6366f1" />
          <stop offset="100%" stopColor="#4f46e5" />
        </linearGradient>
      </defs>
      <rect x="64" y="64" width="896" height="896" rx="224" fill="url(#oma-brand-bg)" />
      <path
        fill="white"
        fillRule="evenodd"
        d="M512 302 a210 210 0 1 1 0 420 a210 210 0 1 1 0 -420
           M512 374 a138 138 0 1 0 0 276 a138 138 0 1 0 0 -276"
      />
    </svg>
  );
}

import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams } from 'react-router-dom';
import {
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Folder,
  MessageSquare,
  MessageSquarePlus,
  Plus,
} from 'lucide-react';
import { cn } from '../../lib/utils';
import { BotLayerIcon } from '../../lib/bot-icon';
import { apiRequest, apiRequestShared, fetchProjectSessions } from '../../utils/api';
import { peekSessionPage, rememberNewSession } from '../../utils/session-cache';
import { readList, rememberList } from '../../utils/list-cache';
import { useOnRefreshKey } from '../../utils/useOnRefreshKey';
import { useLongPress } from '../../utils/useLongPress';
import { useProject } from '../../contexts/ProjectContext';
import { useBotsOverview } from '../../state/bots-store';
import { useToast } from '../ui/Toast';
import SessionList from './SessionList';
import ProjectContextMenu from './ProjectContextMenu';
import BotBindDialog from '../bots/BotBindDialog';
import { useClaimBot } from '../bots/useClaimBot';
import { useUnbindBot } from '../bots/useUnbindBot';
import { WEBUI_CHANNEL, webuiClaimableChat } from '../bots/claimableChat';
import ConfirmDialog from '../ui/ConfirmDialog';
import type { Project } from '../../types/project';
import type { Session } from '../../types/session';
import Spinner from '../ui/Spinner';

interface ProjectListProps {
  refreshKey?: number;
  onRefresh: () => void;
  onCreateProject: () => void;
}

/** One key: this list is a singleton, the second tray copy shares it. */
const PROJECTS_KEY = 'projects';

/**
 * Which spaces are unfolded, remembered across the tray being torn down.
 *
 * The phone drawer mounts a *fresh* copy of this list every time it opens, so
 * in-memory expansion was lost with it — the operator had to tap a space twice
 * to see the chats a tap had just revealed. Persisting the set keeps every copy
 * (and every later run) on the same disclosure state.
 */
const EXPANDED_KEY = 'oma-sidebar-expanded';

function readExpanded(): Set<string> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(EXPANDED_KEY) || 'null');
    return new Set(
      Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [],
    );
  } catch {
    return new Set<string>();
  }
}

export default function ProjectList({ refreshKey, onRefresh, onCreateProject }: ProjectListProps) {
  const { t } = useTranslation('common');
  const navigate = useNavigate();
  const { projectId } = useParams();
  const { selectedProjectId, setSelectedProjectId, setSelectedSessionId, bumpSessionsRefreshKey } =
    useProject();
  const { showToast } = useToast();

  // Seed the very first render from the remembered list: `loading` starts true and
  // is only cleared by the effect, so a re-mounted tray (every drawer open on a
  // phone) would paint one spinner frame for a list it already had.
  const [rememberedOnMount] = useState(() => readList<Project[]>(PROJECTS_KEY));
  const [projects, setProjects] = useState<Project[]>(rememberedOnMount?.data ?? []);
  const [loading, setLoading] = useState(!rememberedOnMount);
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(readExpanded);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [contextMenu, setContextMenu] = useState<{ project: Project; x: number; y: number } | null>(
    null,
  );
  // §16.6 ①: a WebUI binding names the project, so the space row is the exact
  // place to claim one — every conversation in it is covered.
  const { bots: claimableBots } = useBotsOverview();
  const claimBot = useClaimBot();
  const unbindBot = useUnbindBot();
  const [, setDeletingId] = useState<string | null>(null);
  const [confirmDeleteProject, setConfirmDeleteProject] = useState<Project | null>(null);
  // The space whose Bot window is open — the menu only decides *which* space.
  const [botDialogProject, setBotDialogProject] = useState<Project | null>(null);

  // The space the operator asked for last — see `openEmptySpace`.
  const pendingProject = useRef<string | null>(null);

  const fetchProjects = useCallback(async (showSpinner = false) => {
    try {
      // The spinner is only honest when there is nothing to show yet: a remount
      // (every drawer open on a phone) has the last list already, and a spinner
      // there reads as "the sidebar is reloading" for a page it just showed.
      if (showSpinner) setLoading(true);
      // Shared with the second copy of this list in the collapsed rail's flyout.
      const data = await apiRequestShared<Project[]>('/api/projects');
      setProjects(data);
      rememberList(PROJECTS_KEY, data);
    } catch {
      /* silent */
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const remembered = readList<Project[]>(PROJECTS_KEY);
    if (remembered) {
      // Already on screen; only a stale copy is worth re-reading, and silently —
      // the spinner belongs to a cold start.
      if (remembered.ageMs > 15_000) void fetchProjects();
      return;
    }
    void fetchProjects(true);
  }, [fetchProjects]);

  // The shell bumps `refreshKey` when a project was created, renamed or deleted
  // somewhere this list cannot see.
  useOnRefreshKey(refreshKey, () => {
    void fetchProjects();
  });

  // Close context menu
  useEffect(() => {
    if (!contextMenu) return;
    const close = () => setContextMenu(null);
    window.addEventListener('click', close);
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') close();
    });
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('keydown', close as any);
    };
  }, [contextMenu]);

  const toggleExpanded = (name: string) => {
    setExpandedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };

  /** Add only — switching into a space must show its chats, not fold them away. */
  const expandProject = (id: string) => {
    setExpandedGroups((prev) => (prev.has(id) ? prev : new Set(prev).add(id)));
  };

  // Persist the disclosure state: the drawer copy is unmounted on every
  // navigation, and a phone that lost it needed a second tap to see the chats the
  // first tap had just revealed.
  useEffect(() => {
    try {
      localStorage.setItem(EXPANDED_KEY, JSON.stringify([...expandedGroups]));
    } catch {
      /* private mode / quota — expansion is a nicety, not state of record */
    }
  }, [expandedGroups]);

  // Auto-expand from URL param: a deep link, a page refresh, or a chat picked in
  // the list must never land on a folded row.
  useEffect(() => {
    if (projectId) expandProject(projectId);
    // `expandProject` only ever adds, so a row the operator folded by hand stays
    // folded until the URL names it again.
  }, [projectId]);

  /**
   * A space with no chats has nothing to list, so the welcome composer is the only
   * useful destination — the one case where clicking a space navigates.
   */
  const openEmptySpace = async (pid: string) => {
    // A remembered page that already shows chats settles it without a round trip.
    if ((peekSessionPage(pid)?.items?.length ?? 0) > 0) return;
    let hasChats: boolean;
    try {
      hasChats = (await fetchProjectSessions(pid, { limit: 1 })).items.length > 0;
    } catch {
      // Offline: the (empty) unfolded row is answer enough; don't move the pane.
      return;
    }
    // A slower fetch must not yank the pane away from a space picked meanwhile.
    if (pendingProject.current !== pid || hasChats) return;
    setSelectedProjectId(pid);
    setSelectedSessionId(null);
    navigate(`/p/${pid}`);
  };

  const handleSelectProject = (proj: Project) => {
    // The row is the folder chevron for every space, current or not: a click
    // folds the one that is open and unfolds the one that is folded. It never
    // touches the open conversation, its URL or the sidebar selection — picking a
    // row in the revealed list is what switches panes. Add-only expansion here
    // meant a space that was not the one being read could never be folded again.
    const wasExpanded = expandedGroups.has(proj.id);
    toggleExpanded(proj.id);
    if (wasExpanded) return;

    // Unfolding a space that holds no chats: the welcome composer is the only
    // thing worth showing, so this is the one case where a click navigates.
    pendingProject.current = proj.id;
    void openEmptySpace(proj.id);
  };

  const handleNewSession = async (e: React.MouseEvent, proj: Project) => {
    e.stopPropagation();
    try {
      const baseTitle = t('chat.newSession');
      const s = await apiRequest<Session>(`/api/projects/${proj.id}/sessions`, {
        method: 'POST',
        body: JSON.stringify({ baseTitle }),
      });
      setSelectedProjectId(proj.id);
      setSelectedSessionId(s.id);
      // The new chat is a row under this space — show the list it joined, and put
      // it in the page a re-mounted list paints (the drawer is torn down by this
      // very navigation, so a refetch alone would never reach it).
      expandProject(proj.id);
      rememberNewSession(proj.id, s);
      bumpSessionsRefreshKey();
      navigate(`/p/${proj.id}/s/${s.id}`);
    } catch {
      /* silent */
    }
  };

  const commitRename = async () => {
    if (!renamingId || !renameDraft.trim()) {
      setRenamingId(null);
      return;
    }
    try {
      await apiRequest(`/api/projects/${renamingId}`, {
        method: 'PUT',
        body: JSON.stringify({ name: renameDraft.trim() }),
      });
      fetchProjects();
      onRefresh();
    } catch {
      showToast(t('project.renameError'), 'error');
    }
    setRenamingId(null);
  };

  const handleDelete = (proj: Project) => {
    setContextMenu(null);
    setConfirmDeleteProject(proj);
  };

  /**
   * The Bots already answering for `proj`, and the chat handle a binding names.
   *
   * One space = one chat handle (`webui:<projectId>`, the same handle every WebUI
   * turn in the space runs under), so a binding covers the whole space rather than
   * a single conversation.
   */
  const bindingsFor = (proj: Project) => {
    const chat = webuiClaimableChat(proj.id);
    const bound = claimableBots.flatMap((bot) =>
      bot.bindings
        .filter((b) => b.channel === WEBUI_CHANNEL && b.chatId === chat.chatId)
        .map(() => ({ botId: bot.id, name: bot.name })),
    );
    return { chat, bound };
  };

  /** Names of the Bots answering for the space, joined; empty when unbound. */
  const boundBotLabel = (proj: Project): string => {
    const names = bindingsFor(proj).bound.map((b) => b.name);
    return names.join(t('bots.bind.boundSeparator'));
  };

  const doDeleteProject = async () => {
    const proj = confirmDeleteProject;
    if (!proj) return;
    try {
      // The project row leaving the sidebar is the confirmation — no success toast.
      await apiRequest(`/api/projects/${proj.id}`, { method: 'DELETE' });
      if (selectedProjectId === proj.id) {
        setSelectedProjectId(null);
        navigate('/');
      }
      fetchProjects();
    } catch {
      showToast(t('project.deleteError'), 'error');
    }
    setDeletingId(null);
    setConfirmDeleteProject(null);
  };

  const allExpanded = projects.length > 0 && projects.every((p) => expandedGroups.has(p.id));

  return (
    <section className="pt-2">
      <div className="flex items-center gap-1.5 px-2 pb-1">
        <MessageSquare
          className="h-3.5 w-3.5 shrink-0 text-neutral-500/90 dark:text-neutral-400/80"
          strokeWidth={1.75}
        />
        <span className="flex-1 text-[13px] font-medium uppercase tracking-[0.04em] text-neutral-600 dark:text-neutral-400">
          {t('sidebar.projects')}
        </span>
        <button
          type="button"
          onClick={() => {
            if (allExpanded) {
              setExpandedGroups(new Set());
            } else {
              setExpandedGroups(new Set(projects.map((p) => p.id)));
            }
          }}
          disabled={projects.length === 0}
          className="inline-flex h-6 w-6 items-center justify-center rounded-md text-neutral-500 hover:bg-neutral-100 hover:text-neutral-900 disabled:opacity-40 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100"
          aria-label={allExpanded ? 'Collapse all' : 'Expand all'}
        >
          {allExpanded ? (
            <ChevronsDownUp className="h-3.5 w-3.5" strokeWidth={1.75} />
          ) : (
            <ChevronsUpDown className="h-3.5 w-3.5" strokeWidth={1.75} />
          )}
        </button>
        <button
          type="button"
          onClick={onCreateProject}
          className="inline-flex h-6 w-6 items-center justify-center rounded-md text-neutral-500 hover:bg-neutral-100 hover:text-neutral-900 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100"
          aria-label={t('sidebar.newProject')}
          title={t('sidebar.newProject')}
        >
          <Plus className="h-3.5 w-3.5" strokeWidth={1.75} />
        </button>
      </div>

      {loading ? (
        <div className="px-3 py-4 flex justify-center">
          <Spinner size="sm" />
        </div>
      ) : projects.length === 0 ? (
        <div className="px-3 py-2 text-[11px] text-neutral-500 dark:text-neutral-400">
          {t('sidebar.noProjects')}
        </div>
      ) : (
        <div className="space-y-0.5">
          {projects.map((proj) => {
            const isSelected = (projectId || selectedProjectId) === proj.id;
            const isExpanded = expandedGroups.has(proj.id);
            const isRenaming = renamingId === proj.id;

            return (
              <div key={proj.id} className="space-y-0.5">
                <ProjectRow
                  proj={proj}
                  // `Test | Bot：开发助手` — the binding is a property of the space,
                  // and reading it here saves a trip into the context menu to find
                  // out which Bot answers for it.
                  botLabel={boundBotLabel(proj)}
                  isSelected={isSelected}
                  isExpanded={isExpanded}
                  isRenaming={isRenaming}
                  renameDraft={isRenaming ? renameDraft : ''}
                  onLongPress={(cx, cy) => {
                    if (isRenaming) return;
                    setContextMenu({ project: proj, x: cx, y: cy });
                  }}
                  onSelect={() => handleSelectProject(proj)}
                  onNewSession={(e) => handleNewSession(e, proj)}
                  onRenameDraftChange={setRenameDraft}
                  onRenameCommit={commitRename}
                  onRenameCancel={() => setRenamingId(null)}
                  t={t}
                />

                {/* Expanded: render sessions under this project */}
                {isExpanded && (
                  <SessionList
                    projectId={proj.id}
                    // Archiving a session changes the archive, not the project
                    // list — hand it the shell's refresh so 归档 repopulates.
                    onChanged={onRefresh}
                    onSessionSelect={(sid) => {
                      setSelectedProjectId(proj.id);
                      setSelectedSessionId(sid);
                      navigate(`/p/${proj.id}/s/${sid}`);
                    }}
                  />
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Delete confirmation dialog */}
      <ConfirmDialog
        open={confirmDeleteProject !== null}
        title={t('sidebar.delete')}
        message={t('project.confirmDelete', { name: confirmDeleteProject?.name || '' })}
        confirmLabel={t('sidebar.delete')}
        onConfirm={doDeleteProject}
        onCancel={() => setConfirmDeleteProject(null)}
      />

      {/* Space menu: rename, which Bot answers here, delete. */}
      {contextMenu && (
        <ProjectContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          boundNames={bindingsFor(contextMenu.project).bound.map((b) => b.name)}
          onRename={() => {
            setRenamingId(contextMenu.project.id);
            setRenameDraft(contextMenu.project.name);
            setContextMenu(null);
          }}
          onOpenBotDialog={() => {
            setBotDialogProject(contextMenu.project);
            setContextMenu(null);
          }}
          onDelete={() => handleDelete(contextMenu.project)}
        />
      )}

      {/* The Bot window: the menu only picks the space, this is where the binding
          is actually chosen and written. */}
      <BotBindDialog
        open={botDialogProject !== null}
        spaceName={botDialogProject?.name ?? ''}
        bots={claimableBots.map((bot) => ({
          id: bot.id,
          name: bot.name,
          agentId: bot.agentId,
          workers: bot.workers,
          bound: botDialogProject
            ? bindingsFor(botDialogProject).bound.some((b) => b.botId === bot.id)
            : false,
        }))}
        boundNames={botDialogProject ? bindingsFor(botDialogProject).bound.map((b) => b.name) : []}
        onBind={async (botId: string) => {
          if (!botDialogProject) return false;
          return claimBot(botId, bindingsFor(botDialogProject).chat);
        }}
        onUnbind={async () => {
          if (!botDialogProject) return false;
          const { chat, bound } = bindingsFor(botDialogProject);
          // Every Bot on this handle goes: the dialog says 取消绑定, not "unbind one
          // of the two", and a space bound twice is a misconfiguration anyway.
          for (const b of bound) {
            if (!(await unbindBot(b.botId, chat))) return false;
          }
          return bound.length > 0;
        }}
        onClose={() => setBotDialogProject(null)}
      />
    </section>
  );
}

// ── Project row with long-press support ──

function ProjectRow({
  proj,
  botLabel,
  isSelected,
  isExpanded,
  isRenaming,
  renameDraft,
  onLongPress,
  onSelect,
  onNewSession,
  onRenameDraftChange,
  onRenameCommit,
  onRenameCancel,
  t,
}: {
  proj: Project;
  /** Names of the Bots answering for the space; empty when unbound. */
  botLabel: string;
  isSelected: boolean;
  isExpanded: boolean;
  isRenaming: boolean;
  renameDraft: string;
  onLongPress: (cx: number, cy: number) => void;
  onSelect: () => void;
  onNewSession: (e: React.MouseEvent) => void;
  onRenameDraftChange: (v: string) => void;
  onRenameCommit: () => void;
  onRenameCancel: () => void;
  t: (key: string, opts?: Record<string, unknown>) => string;
}) {
  const longPressProps = useLongPress((e) => {
    if (isRenaming) return;
    const cx =
      'touches' in e
        ? (e.touches[0]?.clientX ?? (e as any).changedTouches?.[0]?.clientX ?? 100)
        : (e as React.MouseEvent).clientX;
    const cy =
      'touches' in e
        ? (e.touches[0]?.clientY ?? (e as any).changedTouches?.[0]?.clientY ?? 100)
        : (e as React.MouseEvent).clientY;
    onLongPress(cx, cy);
  });

  return (
    <div
      {...longPressProps}
      className={cn(
        'group/project flex h-8 w-full items-center rounded-lg pr-1 text-[13px] transition-colors',
        isSelected
          ? 'bg-neutral-200/70 text-neutral-900 dark:bg-neutral-800 dark:text-neutral-100'
          : 'text-neutral-700 hover:bg-neutral-100 dark:text-neutral-300 dark:hover:bg-neutral-800',
      )}
    >
      {isRenaming ? (
        <div className="flex h-full min-w-0 flex-1 items-center gap-1.5 pl-2 pr-1">
          <Folder
            className="h-3.5 w-3.5 shrink-0 text-neutral-500 dark:text-neutral-400"
            strokeWidth={1.75}
          />
          <input
            autoFocus
            value={renameDraft}
            onChange={(e) => onRenameDraftChange(e.target.value)}
            onBlur={onRenameCommit}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                onRenameCommit();
              }
              if (e.key === 'Escape') onRenameCancel();
            }}
            onClick={(e) => e.stopPropagation()}
            className="w-full rounded-sm border border-neutral-300 bg-white px-1.5 py-0.5 text-[12.5px] text-neutral-900 outline-none focus:border-neutral-500 dark:border-neutral-600 dark:bg-neutral-900 dark:text-neutral-100"
          />
        </div>
      ) : (
        <button
          type="button"
          onClick={onSelect}
          className="flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-l-lg pl-1.5 pr-1 text-left"
        >
          <ChevronRight
            className={cn(
              'h-3.5 w-3.5 shrink-0 text-neutral-500 transition-transform dark:text-neutral-400',
              isExpanded && 'rotate-90',
            )}
            strokeWidth={1.75}
          />
          <Folder
            className={cn(
              'h-3.5 w-3.5 shrink-0',
              isSelected
                ? 'text-neutral-900 dark:text-neutral-100'
                : 'text-neutral-500 dark:text-neutral-400',
            )}
            strokeWidth={1.75}
          />
          {/* The name gives up room first: a long space name must not swallow
              the Bot it is bound to, which is the part that is not in the title. */}
          <span className="min-w-0 flex-1 truncate">{proj.name}</span>
          {botLabel && (
            // No pill: a fixed-width slot keeps adjacent rows on one right edge,
            // and plain muted text keeps the Bot from reading as a button next to
            // the space name. The name truncates inside the slot; the full binding
            // stays in the tooltip. Green on the icon is the only binding signal.
            <span
              title={t('project.boundBot', { name: botLabel })}
              aria-label={t('project.boundBot', { name: botLabel })}
              className="ml-auto flex h-[18px] w-[84px] shrink-0 items-center gap-1 pl-[3em] text-[10px] font-medium text-neutral-500 dark:text-neutral-400"
            >
              <BotLayerIcon
                className="h-2.5 w-2.5 shrink-0 text-emerald-600 dark:text-emerald-400"
                strokeWidth={2}
              />
              <span className="min-w-0 truncate">{botLabel}</span>
            </span>
          )}
        </button>
      )}

      {/* Row actions. A phone has no hover, so a button revealed by hover is a
          button that does not exist there — every space keeps its 新建会话 action
          visible below `md`. On a pointer device the hover reveal stays: the row
          otherwise carries a button for a space the operator is not reading. */}
      {!isRenaming && (
        <div
          className={cn(
            'ml-1 flex shrink-0 items-center gap-0.5 transition-opacity',
            isSelected
              ? 'opacity-100'
              : 'opacity-100 md:opacity-0 md:group-hover/project:opacity-100',
          )}
        >
          <button
            type="button"
            onClick={onNewSession}
            className="inline-flex h-6 w-6 items-center justify-center rounded-md text-neutral-500 hover:bg-neutral-200/70 hover:text-neutral-900 dark:text-neutral-400 dark:hover:bg-neutral-700 dark:hover:text-neutral-100"
            aria-label={t('sidebar.newSession')}
          >
            <MessageSquarePlus className="h-3.5 w-3.5" strokeWidth={1.75} />
          </button>
        </div>
      )}
    </div>
  );
}

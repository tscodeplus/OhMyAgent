/**
 * The space row's Bot binding.
 *
 * A space's Bot is a property of the space, so it belongs next to its name —
 * `测试空间 [🤖 开发助手]` — instead of only inside the context menu, where finding
 * out which Bot answers for a space cost a long press.
 */

import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { BotOverview } from '../../types/bots';
import '../../i18n/config';

const projects = [{ id: 'p1', name: '测试空间', description: '', createdAt: 1, updatedAt: 1 }];

vi.mock('../../utils/api', () => ({
  apiRequest: vi.fn(async () => ({})),
  apiRequestShared: vi.fn(async () => projects),
  fetchProjectSessions: vi.fn(async () => []),
  bindBotChat: vi.fn(async () => ({})),
  unbindBotChat: vi.fn(async () => ({})),
}));

const bots: BotOverview[] = [
  {
    id: 'dev',
    name: '开发助手',
    agentId: 'coder',
    memoryScope: '',
    workers: [],
    bindings: [{ botId: 'dev', channel: 'webui', chatId: 'webui:p1', fromConfig: false }],
    running: 0,
    queued: 0,
    needsYou: 0,
    requireApprovalCount: 0,
    lastJob: null,
  },
];

/** Only `dev` answers for `p1`; a second bot answers for another space. */
vi.mock('../../state/bots-store', () => ({
  useBotsOverview: () => ({
    bots,
    enabled: true,
    configured: true,
    error: false,
  }),
  readBotsOverview: async () => ({ bots, enabled: true, configured: true }),
}));

vi.mock('../../contexts/ProjectContext', () => ({
  useProject: () => ({
    selectedProjectId: null,
    setSelectedProjectId: vi.fn(),
    setSelectedSessionId: vi.fn(),
    bumpSessionsRefreshKey: vi.fn(),
    sessionsRefreshKey: 0,
  }),
}));

vi.mock('./SessionList', () => ({ default: () => null }));

import ProjectList from './ProjectList';

function renderList() {
  return render(
    <MemoryRouter>
      <ProjectList onRefresh={() => {}} onCreateProject={() => {}} />
    </MemoryRouter>,
  );
}

describe('ProjectList space row', () => {
  it('names the bound Bot after the space name', async () => {
    renderList();

    // The name and its Bot share one row: `测试空间 [🤖 开发助手]`, the Bot in a
    // fixed-width tag at the right edge. The tag shows the name; the full
    // `Bot: 开发助手` binding lives in its tooltip / accessible name.
    const row = await screen.findByRole('button', { name: /测试空间/ });
    await waitFor(() => expect(row.textContent).toContain('开发助手'));
    expect(screen.getByTitle('Bot: 开发助手')).toBeTruthy();
    expect(row.textContent).not.toContain('|');
  });

  it('adds nothing to a space nothing answers for', async () => {
    const bound = bots[0]!.bindings;
    bots[0]!.bindings = [];
    try {
      renderList();

      const row = await screen.findByRole('button', { name: /测试空间/ });
      await waitFor(() => expect(row.textContent).toContain('测试空间'));
      expect(row.textContent).not.toContain('Bot:');
    } finally {
      bots[0]!.bindings = bound;
    }
  });
});

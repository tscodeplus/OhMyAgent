// ---------------------------------------------------------------------------
// Artifact roots — every directory the gateway fills with files it then asks
// the model to read back
//
// The path policy is deny-by-default, so a producer that writes a file and
// hands the model its absolute path is only useful if the SAME root is injected
// into the read policy. That pairing was previously implicit and had already
// drifted: the offload root (MCP spills, compressed tool results) was never in
// the read roots, so every `[Full output: …]` notice pointed at a path
// `file_read` refused. The comment in `src/mcp/offload.ts` claimed the root was
// "always" allowed; nothing enforced it.
//
// Keeping the list here does not make injection automatic — but it does make it
// enumerable: `tests/policy/artifact-handoff.test.ts` walks this list and fails
// when a root cannot be read, and a new producer that forgets to register shows
// up as a missing test case rather than as a silent dead pointer in chat.
// ---------------------------------------------------------------------------

import { resolveOffloadRoot } from '../runtime-artifacts/offload-store.js';
import { resolveAgentPath } from '../shared/agent-home.js';

/** Read-only roots belong to the gateway; the model only reads them back. */
export type ArtifactAccess = 'read' | 'read-write';

export interface ArtifactRoot {
  /** Stable id — used by the policy composer and by tests. */
  id: 'offload' | 'media-cache';
  /** Absolute directory. */
  path: string;
  access: ArtifactAccess;
  /** Which producer writes here, i.e. why the model must be able to open it. */
  producer: string;
}

/** The slice of `AppConfig` this resolution needs (structural, so it stays testable). */
export interface ArtifactRootConfig {
  database: { path: string };
  memory?: { offloading?: { enabled?: boolean; refDir?: string } };
  multimodal?: { attachments?: { cacheDir?: string } };
}

/**
 * Resolve every artifact root the current config can produce.
 *
 * A disabled producer contributes nothing: an unread root is a wider allow-list
 * than the feature justifies, and `file_read` falls back to its own roots.
 */
export function resolveArtifactRoots(config: ArtifactRootConfig): ArtifactRoot[] {
  const roots: ArtifactRoot[] = [];

  const offloading = config.memory?.offloading;
  if (offloading?.enabled) {
    roots.push({
      id: 'offload',
      path: resolveOffloadRoot(offloading.refDir, config.database.path),
      // The gateway writes spills and compressed tool results; the model only
      // reads them back by the absolute path it was handed.
      access: 'read',
      producer: 'OffloadStore spills, compressed tool results (MCP + shell)',
    });
  }

  const cacheDir = config.multimodal?.attachments?.cacheDir;
  if (cacheDir) {
    roots.push({
      id: 'media-cache',
      // Anchored exactly like the writer anchors it (`resolveAgentPath`), or a
      // relative `cacheDir` would allow-list a path nothing writes to.
      path: resolveAgentPath(cacheDir),
      access: 'read-write',
      producer: 'attachment cache (channel media downloads, vision input)',
    });
  }

  return roots;
}

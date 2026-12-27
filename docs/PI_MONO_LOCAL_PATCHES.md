# pi-mono: First-Party Patches

`src/pi-mono/` is a **vendored copy** of upstream pi-mono, not an npm dependency. Upgrades
replace whole files from the upstream tarball, which **silently deletes every local edit in
them**. This file is the inventory of those edits.

Read this before every upgrade, and verify each patch is still present afterwards.

Current embedded version: see `src/pi-mono/VERSION` (do not trust a version quoted in prose).

## Why these exist

OhMyAgent ships a gateway on constrained devices (Termux/Android). Upstream pi-mono assumes an
interactive CLI with one reliable model and no hard turn deadline. The patches below add the
production guards a gateway needs: bounded tool loops, model failover that survives a whole run,
custom provider registration, and progress signals that feed inactivity watchdogs.

## Inventory

Every patch is marked in-source with the string `OhMyAgent`. To regenerate this list:

```bash
grep -rn "OhMyAgent" src/pi-mono --include="*.ts"
```

As of the last audit, exactly **5 files** carry `OhMyAgent`-marked edits, plus one unmarked
type-cast patch in `ai/api/bedrock-converse-stream.ts` (kept off the marker grep because it must
stay a pure two-line diff against upstream).

### `src/pi-mono/agent/agent-loop.ts` — highest risk

Four distinct patches in the hot loop (a fifth — v4 adapter `isError` surfacing — was adopted
upstream in v1.0.0 and is no longer local):

1. **Tool-cycle abort guard** (`toolCycles` / `lastFailedTool` / `failureStreak` /
   `lastSuccessKey` / `repeatSuccessStreak` plus the `*DiagnosticInjected` /
   `haltDiagnosticInjected` / `toolExecutionHalted` / `budgetWarningInjected` flags).
   Four injected user-role steering messages (`createGuardMessage` + the local `injectGuard`
   closure):
   - after **3 identical consecutive tool failures** → "stop repeating it";
   - after **3 identical consecutive _successful_ calls** (same tool + canonically equal
     arguments, `stableStringify`, **and an unchanged result** — `resultSignature`) → "the
     result is not changing, change the approach". The failure streak above only ever sees
     `isError` results, so a model that re-reads the same file forever produced no signal at
     all and simply burned the budget. Poll-shaped tools (`REPEAT_SUCCESS_EXEMPT_TOOLS`:
     `worker_status`, `worker_output`) are exempt and break the streak: following a dispatched
     job _is_ the same call on purpose, and steering it away cost one bot its own job tracking;
   - at **70% of `config.maxToolCycles`** → "prioritise, finish and reply, delegate the rest";
   - when `config.maxToolCycles` is reached → "tool execution is stopped, answer the user".
     Without this a looping agent spins until the turn watchdog kills the request.

2. **Sticky fallback** (right after the assistant message is produced)
   Upstream's retry/fallback walk in `streamAssistantResponse` is _per LLM call_. This pins
   whichever fallback actually answered as `config.model` for the remainder of the **run**, so
   each tool round does not re-walk the whole failure chain against a dead primary. Deliberately
   run-scoped — the next user message starts from the configured primary again.

3. **Deferred-tool handling on the v0.86.0 transcript model**
   Upstream removed `ToolResultMessage.addedToolNames` and `ai/utils/deferred-tools.ts`, and now
   declares tools through transcript **system messages** (`SystemMessage.toolsAdded`, replayed by
   `getCurrentTools()`). The local patches keep OhMyAgent's deferred surface working:
   - `selectDeclarableTools()` — the declaration target fed to upstream `declareToolChanges()`.
     Tools flagged `deferred` are withheld until a transcript system message declares them, while
     `context.tools` (the executable set) stays complete so a direct call still resolves.
   - `ExecutedToolCallBatch.addedToolNames` + `collectAddedToolNames()` + `unlockDeferredTools()` —
     a tool result reporting `addedToolNames` is turned into a `{ role: "system", toolsAdded }`
     message (emitted and pushed into the transcript), which unlocks the tool from that transcript
     point onward and rides upstream's native mid-conversation tool-addition channel.
   - `AgentToolResult.addedToolNames` is re-added in `agent/types.ts` (upstream deleted it) because
     `src/tools/tool-search/bridge-tools.ts` still writes it.
   - `agent.ts` keeps deferred tools out of the **initial** system message
     (`tools.filter((tool) => !tool.deferred).map(toToolDeclaration)`).

4. **`failToolCallsWithSystemHalt()`**
   Once the budget is spent, executes nothing and returns an error result per call, telling the
   model to reply now. Required for the halt guard to be more than advice. The batch returns
   `terminate: true`: the model already had one "summarize" round, and without the flag every
   further round is a full LLM call with guaranteed-failing tools that still emits activity, so
   the turn watchdog never fires.

> **Retired in v1.0.0**: the v4 tool-adapter `isError` surfacing patch. Upstream now returns
> `{ result, isError: result.isError === true }` from `executePreparedToolCall` itself, so patch
> #1's failure-streak tracking sees adapter failures without a local edit. `AgentToolResult.isError`
> is also an upstream field again.

### `src/pi-mono/agent/agent.ts`

- `fallbackModels` (`:109`, `:222`) and `maxToolCycles` (`:111`, `:224`) options threaded onto
  the loop config.
- `ohmyagent_agentName` (`:226-227`) — human-readable agent name for logs/persistence.

### `src/pi-mono/agent/types.ts`

- `fallbackModels` / `maxToolCycles` on `AgentLoopConfig`; `0`/`undefined` = unlimited.
- `deferred?: boolean` on the tool type — consumed by patch #3 above.
- `addedToolNames?: string[]` on `AgentToolResult` — re-added after upstream v0.86.0 deleted it;
  the app's `tool_search` bridge still reports discovered tools this way.
- `stream_retry` agent event — see below.

### `src/pi-mono/ai/types.ts`

- `SimpleStreamOptions.onStreamRetry` + `StreamRetryInfo`. The retrying stream wrapper calls it
  just before sleeping the backoff delay. Provider adapters ignore the field; hosts use it to feed
  inactivity watchdogs and render retry status.
- `UserMessage.ohmyagentGuard` (optional) — the tool-cycle guard's steering notices stay user-role
  (they must reach the model) but carry their kind here. `src/agent/message-persister.ts` reads it
  to skip the chat row and fold the notice into the next assistant row's `segments` instead.
  Without the field a guard steer persisted as a `[system] …` user bubble.

### `src/pi-mono/ai/compat.ts`

- **Custom model registry**: `registerModel()` plus patched `getModel()` / `getModels()` /
  `getProviders()` that check `pendingCustomModels` before falling back to the builtin catalog.
  This is how custom providers (e.g. MiMo/agnes) become resolvable without callers migrating to
  `createProvider`. `getModels()` also de-duplicates builtin entries whose id collides with a
  custom model (nvidia's multi-vendor catalog overlaps user-added ids). It also re-exports
  `getBuiltinProviders` (the app imports it from `@earendil-works/pi-ai`, which maps to this file).
- **Google Interactions Authorization bridge**: `resolveStreamOptions()` turns an `apiKey` into
  `Authorization: Bearer …` for `api === "google-interactions"` (Google AI Ultra). The legacy
  compat path bypasses provider-owned auth, and that API only reads the header; an explicit
  header (any casing) wins.

### `src/pi-mono/ai/api/bedrock-converse-stream.ts`

- Two `middlewareStack.add(middleware as any, …)` casts (custom headers at `build`, response
  headers at `deserialize`). The Smithy middleware generics do not line up with the concrete
  `BuildMiddleware` / `DeserializeMiddleware` types, so `tsc` rejects the uncast call
  (TS2769, verified against `@aws-sdk/client-bedrock-runtime` 3.1127.0). This file carries no
  `OhMyAgent` marker; if an upstream sync drops the casts, `tsc` fails loudly, so it is safe to
  restore from the previous checkout.

### App-side adaptations that must survive upgrades

Not inside `src/pi-mono/`, but they exist because of the vendored contract and are easy to
regress when re-implementing:

- `src/agent/convert-to-llm.ts` — **must pass `system` messages through**. Since v0.86.0 the system
  prompt and tool declarations live in transcript system messages; filtering them out drops the
  prompt and every tool from the request.
- `src/tools/registry.ts` — `register()` normalizes a v4 `ToolDefinition` (`parametersSchema` →
  `parameters`) because v0.86.0 serializes each tool's `parameters` when building tool declarations.

### `src/pi-mono/mcp/` — embedded, NO local patches

`@earendil-works/pi-mcp` v1.0.0 is embedded the same way as `pi-ai` and `pi-agent-core`, but it
carries **zero** first-party edits — `grep -rn "OhMyAgent" src/pi-mono/mcp` returns nothing.
That makes it the cheapest of the three to upgrade: replace the tree wholesale, then re-apply
the `.ts` → `.js` import rewrite, which it _does_ need (41 internal specifiers).

Two things to keep in step when copying it in:

- `cross-spawn` is its only runtime dependency and must stay in `package.json`.
- `tsconfig.json` and `vitest.config.ts` need the three exact-match path entries
  (`@earendil-works/pi-mcp`, `/oauth`, `/testing`). They are exact-match keys, not wildcards,
  so a new subpath export upstream needs a new entry here.

## Event: `stream_retry`

Emitted when a model attempt fails and the loop is about to retry the same model
(`scope: "retry"`, via the retrying stream wrapper) or move to the next fallback
(`scope: "fallback"`). First-party consumers are the inactivity watchdog and the WebUI status
surface — if this event goes missing after an upgrade, long provider outages look like hangs.

## Upgrade procedure

1. Read the newest `docs/PI_MONO_UPGRADE_*.md` for the copy + `.ts` → `.js` import rewrite.
2. `git diff` the patched files above **before** replacing them; save the diff somewhere outside the
   worktree (the tree is normally fully committed, so back up the files themselves).
3. After the wholesale copy, re-apply each patch, then confirm:
   ```bash
   grep -rc "OhMyAgent" src/pi-mono --include="*.ts" | grep -v ':0$'
   ```
   — the file list must match the inventory above (v1.12.0: 5 files / 43 markers).
4. Build, then run the loop-behaviour tests specifically:
   ```bash
   pnpm build && npx vitest run tests/agent
   ```
5. Record anything that had to be re-applied in the new `docs/PI_MONO_UPGRADE_*.md`.

### Finding the real patch set after an upstream sync

A plain `diff -rq` against the upstream tarball flags **every** file, because the vendored tree
rewrites `.ts` import specifiers to `.js`. Normalize both sides first (strip the extension from
`from "…"`, `import "…"`, `import("…")` and `("…")` specifiers) and only then diff — that
leaves the handful of files with real local edits.

## Version-specific notes

- **v1.12.0** — `ai` adds classifier/image model registries (`classifier-api-registry.ts`,
  `providers/classifiers/`), Google thinking/version compat flags, provider capability lists,
  OAuth redirect protocol types, and renames `api/strict-tool-limits.ts` to
  `api/strict-tool-rejections.ts`; `auth/oauth/callback-server.ts` now calls
  `Promise.withResolvers()` so `tsconfig.json` targets **ES2024**. `agent` adds the optional
  `missingToolError` hook (merged with local patches) and `pi-agent-core` to the default
  identity client token. `pi-mcp` adds an injectable `fetch` to OAuth sign-in/refresh and
  loads `node:http` via `createRequire`. Re-sync `providers/data` from
  `@earendil-works/pi-ai@1.12.0` (29 JSONs + `.manifest.json` changed, 44 files total);
  Radius OAuth stays in the local `utils/oauth` compatibility layer. No new subpaths or
  npm dependency bumps for the vendored packages; the `semver` bump is `coding-agent` only.

- **v1.10.0** — `ai` adds the optional `AnthropicMessagesSettings` /
  `claudeCodeToolNames` switch (default `true` for OAuth: tool names are mapped to Claude
  Code's `Bash` / `Read` and mapped back in replies). `anthropicProvider(settings?)` and
  `anthropicMessagesApi(settings?)` accept it; the app does not pass it. GPT-6.3 Astra is
  data-only, so re-sync `providers/data` from `@earendil-works/pi-ai@1.10.0` (19 provider
  JSONs changed; the dot-file `.manifest.json` must be copied explicitly). `pi-mcp`
  improves Windows stdio child cleanup (`taskkill /T` on host exit, destroy pipes after the
  final kill); no new exports or subpaths. Import normalization must also cover
  `importNodeOnlyApi("./x.ts")` and side-effect `import "./x.ts"`, or the vendored tree
  falsely diffs `bedrock-converse-stream.lazy.ts` / `images.ts`.

- **v1.9.0** — `ai` added the `google-ai-ultra` provider, the `google-interactions` API and
  `rank`/`label` on `BaseModel`; `data/google-ai-ultra.json` arrives with the npm package, so
  re-sync `providers/data` (including the dot-file `.manifest.json`). `auth/oauth/load.ts` now
  imports flows through `importOAuthModule("./x.ts")` — include that pattern in the `.ts`→`.js`
  normalization or OAuth login fails at runtime. `pi-mcp` fixes stdio child cleanup and the OAuth
  callback's 400 handling; no new subpath exports. App code now depends on
  `isMcpInputSchemaDeclarable` (`src/mcp/mcp-manager.ts`) and, for Google AI Ultra sign-in,
  on `loadGoogleAiUltraOAuth` / `GoogleAiUltraClient` (`src/pi-mono/ai/utils/oauth/index.ts`),
  so keep those exports when upgrading.

- **v1.8.0** — `ai`'s OpenRouter image API was renamed (breaking): the former
  `openrouter-images` (chat completions) is now `openrouter-chat-images`, and
  `openrouter-images` means `POST <baseUrl>/images`. **Re-sync `providers/data` from the npm
  package after this upgrade**, or image models point at the wrong API. `pi-mcp` added the
  `./config-schema` export (backed by `@earendil-works/pi-schema`) and MCP `2026-07-28`
  stateless support; the exact-match `@earendil-works/pi-mcp/config-schema` entries are in
  `tsconfig.json` and `vitest.config.ts`. `cross-spawn` is 7.1.2 (GHSA-ghv9-86vm-4v8m).

- **v1.7.0** — `ai` gained the `pi-image` API, image token pricing and
  `supportsReasoningReplay`; the classifier request layer moved into `api/json-request.ts`.
  `openai-completions.ts` uses `Array.prototype.findLast`, so `tsconfig.json` now targets ES2023
  (covered by `engines.node >= 22`). npm dependencies are unchanged.

- **v1.6.1** — `@google/genai` and `openai` now require **Node >= 22**; the repo `engines`,
  `README.md` and `docs/DEPLOY_TERMUX.md` were raised accordingly. Bedrock's SSO credential chain
  imports `@aws-sdk/credential-provider-node`, which is now a direct dependency.
- **v1.0.0** — `agent/node.ts` was deleted (upstream dropped the `./node` subpath and the whole
  `harness/` + `search/` trees). Nothing in the repo imports them; do not restore the file.
  `openai` was bumped to `7.19.0` to match upstream `pi-ai@1.0.0`. Generated `providers/data/*.json`
  keys now carry a `chat:` / `image:` / `classifier:` prefix plus a `type` field; `model-catalog.ts`
  strips them, so `getModel` / `getModels` keep working — but anything that parses those JSONs
  directly must strip the prefix itself.

## Do not

- Do not "clean up", reformat, or refactor anything under `src/pi-mono/`. Divergence from
  upstream makes the next upgrade diff unreadable, and the vendored tree is replaced wholesale
  anyway — refactoring here is thrown away.
- Do not fix a first-party bug by patching `src/pi-mono/` if the fix belongs upstream; report it
  upstream and note it here until the release lands.

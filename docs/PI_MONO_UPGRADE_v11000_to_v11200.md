# pi-mono v1.10.0 → v1.12.0 升级实施记录

## 版本信息

| 项目     | 内容                                                                                                                  |
| -------- | --------------------------------------------------------------------------------------------------------------------- |
| 日期     | 2026-12-27                                                                                                            |
| 上游仓库 | [pi](https://github.com/earendil-works/pi)                                                                            |
| 源版本   | v1.10.0                                                                                                               |
| 目标版本 | v1.12.0                                                                                                               |
| 升级难度 | **中** — `ai` 约 40 个文件变更/新增（classifier API 注册表、Google compat、认证 redirect 协议），`mcp` 3 个 OAuth 文件，`agent` 3 个文件均有上游改动并与本地补丁重叠；本地补丁 0 冲突；vendored 包的外部依赖版本无变化 |

## 上游变更概要

### pi-ai

- **classifier / image 模型声明**（v1.11.0）：`models.json` 支持 `"type": "classifier"` / `"type": "image"`；
  新增 `classifier-api-registry.ts`、`providers/classifiers/register-builtins.ts`；
  provider 声明 `chatApis` / `imageApis` / `classifierApis`，API 路由按实现列表判定。
  新增 `imageModelOverrides` / `classifierModelOverrides`。
- **模型更新**：Claude Opus 5.6 / Sonnet 5.6（`anthropic`、Bedrock、OpenRouter 等目录），
  Gemini Helium（`google-ai-ultra` 默认模型）；目录数据随 npm 包刷新。
- **`models.json` / Provider 能力**：`Provider.getDefaultModelId()`（Radius 推荐默认模型）、
  `models.ts` 公开导出 `mergeHeaders()`；`Models.checkAuth` 不再触碰/刷新 OAuth 凭据；
  OAuth 登录传递绑定后的 `catchRedirect`。
- **新模块**：`api/google-model-id.ts`（Gemini 版本/thinking 级别判定）、
  `providers/preferred.ts`（provider 排序）、`providers/openrouter-user-models.ts`（OpenRouter 按 key 个性化目录）、
  `providers/model-data-generated-at.ts`、`providers/data-json.d.ts`。
- **strict tools 重构**：`api/strict-tool-limits.ts` 替换为 `api/strict-tool-rejections.ts`，
  新增拒绝原因 `strict_tool_schema_unsupported` / `schema_enforcement_failed`；Bedrock 同步适配。
- **Google compat**：`compat-schema.ts` 增加 `thinkingConfig`、`requiresToolCallId` 等兼容字段。
- **OAuth / 身份**：`auth/types.ts` 增加 `AuthRedirectRequest` / `AuthRedirect` / `AuthRedirectAccepts`
  与 `AuthInteraction.catchRedirect`；`AuthEvent` device_code 增加 `verificationUriComplete`；
  `utils/identity.ts` 增加第一方请求的 `client` token（默认 `pi-ai`）。
- **Radius / OpenRouter**：`auth/oauth/radius.ts` 与 `providers/radius.ts` 支持 gateway/默认模型/billing 标识；
  `providers/openrouter.ts` 拆分个性化目录实现。
- `utils/version.ts` → `1.12.0`。

### pi-mcp

- `oauth/auth-provider.ts`、`oauth/sign-in.ts`：增加 `fetch` 注入（token 刷新/登录全程走同一 fetch）。
- `oauth/callback.ts`：`node:http` 改为 `createRequire(import.meta.url)("node:http")`，避免加载 undici 带来启动开销。
- 无新导出、无 API 破坏。

### pi-agent-core

- `agent-loop.ts`：新增 `missingToolError` 回调（`AgentLoopConfig`、`ToolCallHooks`）；
  `DEFAULT_AGENT_IDENTITY` 增加 `client: "pi-agent-core"`。
- `agent.ts` / `types.ts`：透传 `missingToolError`，其余无变化。

### 其它 vendored 包

- `pi-schema`、`pi-telemetry` 源码与 v1.10.0 逐字节一致。
- vendored 包外部依赖版本无变化（`semver` 7.8.6 变更仅在未嵌入的 `coding-agent`）。
- v1.12.0 自身仅包含 Radius MCP 文案、Google AI Ultra 登录提示与 `bash` 工具超时文案修正。

## 升级步骤（实际执行）

1. 下载 v1.10.0 / v1.12.0 tag，逐包 `diff -rq`：
   - `agent` 3 个文件（均为本地补丁文件本身的上游更新）；
   - `ai` 30 个修改文件 + 新增 7 个文件，删除 `api/strict-tool-limits.ts`、`providers/data-json.d.ts`；
   - `mcp` 3 个 OAuth 文件；
   - `schema` / `telemetry` 无差异。
2. 以 v1.12.0 全量源码重建 `src/pi-mono/{agent,ai,mcp,schema,telemetry}`，
   执行 `.ts` → `.js` import 归一化，覆盖 `from "…"`、`import("…")`、
   `importNodeOnlyApi("…")`、`importOAuthModule("…")` 与副作用 `import "…"`。
3. **三方合并本地补丁文件**（base = 上游 v1.10.0 归一化版本）：
   - `agent/agent-loop.ts`：上游新增 `DEFAULT_AGENT_IDENTITY.client` /
     `missingToolError` 调用，与本地工具循环守卫、sticky fallback、deferred 工具逻辑 0 冲突；
   - `agent/agent.ts`：上游 `missingToolError` 选项透传，与本地 `fallbackModels` /
     `maxToolCycles` / `ohmyagent_agentName` 合并；
   - `agent/types.ts`：新增 `missingToolError?: (toolCall) => string | undefined`，
     本地 `fallbackModels` / `maxToolCycles` / `addedToolNames` / `deferred` / `stream_retry` 保留；
   - `ai/compat.ts`：上游新增 `classifier-api-registry.js` 与
     `providers/classifiers/register-builtins.js` 导出；本地自定义模型注册表与
     Google Interactions Authorization 桥接保留；
   - `ai/api/bedrock-converse-stream.ts`：上游 `strict-tool-rejections` 适配保留，
     本地两处 `middlewareStack.add(middleware as any, …)` 断言保留；
   - `ai/types.ts`：上游 v1.10.0→v1.12.0 无改动，保留本地版本。
   - 保留本地独有 `ai/utils/oauth/{index,types}.ts`。
4. **`providers/data` 从 npm `@earendil-works/pi-ai@1.12.0` 重同步**：
   - 44 个 provider JSON + `.manifest.json`；其中 29 个 provider JSON 变更 + manifest 更新；
   - manifest `generatedAt: 2026-12-25T18:31:49.425Z`、`schemaVersion: 6`、`files` 44 项；
   - 点文件 `.manifest.json` 显式复制。
5. `src/pi-mono/VERSION` → `v1.12.0` / `pi-mcp v1.12.0 (embedded, no local patches)`。
6. **`tsconfig.json` target `ES2023` → `ES2024`**：上游
   `ai/auth/oauth/callback-server.ts` 使用 `Promise.withResolvers()`（ES2024 库类型；
   Node >= 22 运行时已支持）。`tsconfig.scripts.json` 与 UI 配置继承该 target。
7. 无需改 `tsconfig.json` paths / `vitest.config.ts` 别名（package exports 无新增子路径），
   无需改 `package.json`（vendored 依赖无版本变化）。

## app 侧适配

除上述 `tsconfig.json` target 提升外，**无 app 代码改动**：

- 新增的 `classifier` / `image` 模型目录条目由现有 `model-catalog.ts` 前缀剥离逻辑兼容。
- `ai/compat.ts` 新增的 classifier 导出通过 `export *` 自动暴露，不影响本地 `getModel` /
  `getModels` / `getProviders` 覆盖实现。
- 新增 `missingToolError` 为可选回调，本项目未传入，保持 `Tool <name> not found` 行为；
  本地 deferred 工具通过向 `context.tools` 提供完整集合，直接调用仍可解析。
- Radius / OAuth 新增字段均为可选，本地 `utils/oauth` 兼容层无需修改。

## 验证

- **归一化 diff**（vendored vs 上游 v1.12.0）：`agent` 仅 3 个补丁文件；`ai` 仅
  `api/bedrock-converse-stream.ts`、`compat.ts`、`types.ts` + 本地独有 `providers/data`、`utils/oauth/`；
  `mcp` / `schema` / `telemetry` **0 差异**。
- 标记：**5 文件 / 43 标记**（agent-loop 25、agent 6、agent/types 5、ai/types 5、ai/compat 2）。
- `pnpm typecheck`（src / scripts / ui）：**0 错误**。
- `pnpm typecheck:tests`：**0 错误**。
- `pnpm lint`：**0 errors**（1033 warnings，ratchet ok）；`pnpm format:check` 通过。
- `pnpm build` 成功；dist `PI_AI_VERSION = 1.12.0`。
- `pnpm test` 全量：**508 文件 / 7008 测试通过、12 skipped，3 文件 skipped**。
- 运行时（dist）：
  - `getModel("anthropic","claude-opus-5-6")` / `claude-sonnet-5-6` 可解析；
  - `getModel("google-ai-ultra","gemini-helium")` → `api: google-interactions`、`reasoning: true`；
  - `getModels("openrouter")` 435 个、`getModels("google-ai-ultra")` 5 个；
  - `getProviders()` 44 个（含 `radius`），`getBuiltinProviders()` 44 个；
  - `getModel("openai","gpt-6.3-astra")` 等既有模型正常。
- 备注：`pnpm format` 发现工作树有大量与本次升级无关的 CRLF 文件（`core.autocrlf=true`，
  格式化后 git 内容无差异），只修正工作树行尾，未进入本次提交。

## 备注

- 本次升级仅改 `src/pi-mono/`、`tsconfig.json` 与文档。
- `api/strict-tool-limits.ts` 在上游被 `api/strict-tool-rejections.ts` 取代，旧文件已删除。
- 升级时请使用完整 import 归一化（含 `importNodeOnlyApi`、`importOAuthModule` 与副作用导入），
  否则 `bedrock-converse-stream.lazy.ts` 等文件会误报为本地差异。

# pi-mono v1.8.0 → v1.9.0 升级实施记录

## 版本信息

| 项目     | 内容                                                                        |
| -------- | --------------------------------------------------------------------------- |
| 日期     | 2026-12-10                                                                  |
| 上游仓库 | [pi](https://github.com/earendil-works/pi)                                  |
| 源版本   | v1.8.0 (commit `867444aa6`)                                                 |
| 目标版本 | v1.9.0 (commit `1a6ac0bd5`)                                                 |
| 升级难度 | **低** — `agent`（排除 `harness/`、`search/`）、`schema`、`telemetry` 与 v1.8.0 逐字节一致；`ai` 21 个文件（6 新增）、`mcp` 6 个文件；无依赖版本变化，本地补丁 0 冲突 |

## 上游变更概要

### pi-ai

- **Google AI Ultra plan**（新 provider `google-ai-ultra`）：
  - 新增 `api/google-interactions.ts`（`google-interactions` API）、`api/google-interactions-errors.ts`
    错误分类、`auth/oauth/google-ai-ultra.ts` 登录流程与 `providers/google-ai-ultra.ts`。
  - 目录新增 Gemini 4 Hydrogen / Neon / Carbon、Gemini 3.5 Flash-Lite，全部走
    `google-interactions`（官方 Interactions API），不是 `google-generative-ai`。
  - `utils/retry.ts` 增加 Google AI Ultra 月度额度 / 套餐不含模型的 429 文案识别。
- **模型排序与标签**：`BaseModel` 新增可选 `rank` / `label`；`/model` 用它们排序和展示
  （`preset`、`hf cache`、`draft for <preset>`）。
- **`google-interactions` 注册**：`compat.ts` 的 API 表、`providers/all.ts` 的 provider 列表与
  `index.ts` 的类型导出都加入了新 API。`builtinProviders()` 有意**排除** `google-ai-ultra`
  （它需要宿主自己的 Google 客户端），模型目录仍可通过 `getModel/getModels` 读取。
- **Bedrock**：适配器现在拒绝自定义 `fetch`（AWS SDK 无 fetch hook），避免调用方以为已生效。
- `models.generated.ts` 按新目录重新生成。

### pi-mcp

- `transports/stdio.ts`：服务器**自行退出**时也会 `killProcessTree`，清理 wrapper / helper
  子进程（此前只在自己调用 `close()` 时清理）。
- `oauth/callback.ts`：非 URL 的请求目标返回 400，不再从 handler 抛异常。
- `naming.ts`：`mcpServerSummary` 跳过以 `:` 结尾的标题行，选真正的一行摘要。
- `input-schema.ts`：新增 `isMcpInputSchemaDeclarable()`，检测 provider 不能接受的属性名
  （如 `$vectorSearch`）；`result-schema.ts` 的 `McpContent` 增加 `title`。
- `index.ts` 导出上述新函数。

### 其它 vendored 包

- `pi-agent-core`、`pi-schema`、`pi-telemetry` 无源码变更。
- 外部依赖无版本变化（`cross-spawn` 仍为 7.1.2，`openai` 7.59.0、`@google/genai` 3.6.1 等均未动）。

## 升级步骤（实际执行）

1. 下载 v1.8.0 / v1.9.0 tag，逐包 `diff -rq`：
   - `agent`（排除 `harness/`、`search/`）= 无差异；`schema` / `telemetry` = 无差异；
   - `ai` = 21 个文件（15 改 + 6 新增）；
   - `mcp` = 6 个文件（全部修改）。
2. 从 v1.9.0 覆盖上述文件（`agent` 三个补丁文件、`ai/compat.ts`、`ai/types.ts` 保持本地版本）。
3. **三方合并补丁文件**：
   - `ai/types.ts`：上游新增 `google-interactions` API/provider 类型与 `rank`/`label`，本地
     `onStreamRetry` + `StreamRetryInfo`、`ohmyagentGuard` 全部保留，0 冲突；
   - `ai/compat.ts`：上游只加 3 行 `google-interactions` 注册，本地自定义模型注册表保留；
   - `ai/api/bedrock-converse-stream.ts`：上游新增 custom-fetch 拒绝逻辑，本地 `as any`
     断言保留。
4. **import 归一化**：新增 `importOAuthModule("./x.ts")` 模式（`auth/oauth/load.ts`），
   与 `from`、`import()`、`importNodeOnlyApi()` 一起改写为 `.js`；复核全树剩余 `.ts` 说明符 0。
5. **`providers/data` 从 npm `@earendil-works/pi-ai@1.9.0` 重同步**：
   - 44 个 provider JSON + `.manifest.json`，其中 23 个 JSON 变更 + 新增
     `google-ai-ultra.json`；manifest `generatedAt: 2026-12-09T20:50:41.618Z`，
     `schemaVersion: 6`，`files` 44 项。
   - **注意**：`cp *.json` 不会匹配 `.manifest.json`（点文件），必须显式复制，否则
     manifest 仍停留在旧版本。
6. `src/pi-mono/VERSION` → `v1.9.0` / `pi-mcp v1.9.0`。
7. 无需改 `tsconfig.json` / `vitest.config.ts`（无新导出子路径）、无需改 `package.json`
   （无依赖版本变化）。

## app 侧适配

除下面这处 MCP 安全拦截与 UI 提示外，其余代码零改动：

- `google-ai-ultra` 是新增 provider，现有配置与路由不受影响；默认 provider 列表不会
  自动包含它（上游 `builtinProviders()` 有意排除，需要宿主注入 Google 客户端）。
- `rank` / `label` 是 `BaseModel` 可选字段，现有模型对象无需补齐。
- Bedrock custom fetch 拒绝逻辑只影响显式传 `fetch` 的调用方；本项目未传。
- MCP 的 `isMcpInputSchemaDeclarable()` 已接入 `src/mcp/mcp-manager.ts` 的
  `registerTools()`：`direct` / `deferred` 工具若属性名不被 provider 接受
  （`$vectorSearch`、空格、>64 字符等），**不注册**并记录 warning；工具仍留在
  `rt.state.tools` 缓存中，`GET /api/mcp/servers/:name/tools` 返回
  `declarable: false`，设置页显示“参数名不兼容”徽标与说明。
  这样避免一个坏 schema 让整个请求（而不只是该工具）被 provider 400 拒绝。
  上游把这类工具降级到 codemode；本项目没有 codemode，且 `tool_search` 解锁后仍会
  声明 schema，所以“不注册”是唯一安全状态。

## 验证

- **归一化 diff**（vendored vs 上游 v1.9.0）：`agent` 仅 3 个补丁文件；`ai` 仅
  `api/bedrock-converse-stream(.lazy).ts`、`compat.ts`、`types.ts` + 本地独有
  `providers/data`、`utils/oauth/`；`mcp` / `schema` / `telemetry` **0 差异**。
- 标记：**5 文件 / 37 标记**（agent-loop 23、agent 6、agent/types 5、ai/types 2、ai/compat 1）。
- `pnpm typecheck`（src / scripts / ui）：**0 错误**。
- `pnpm typecheck:tests`：**0 错误**。
- `pnpm test` 全量：**389 文件 / 5553 测试通过**（5564 含 skip），新增 2 个 MCP 测试：
  `tests/mcp/manager.test.ts`（`$vectorSearch` 工具不注册但仍缓存）、
  `tests/app/mcp-routes.test.ts`（`declarable: false` 透出到 API）。
- `pnpm lint`：**0 errors**（1108 warnings，ratchet ok）；`pnpm format:check` 通过。
- `pnpm build` 成功；dist `PI_AI_VERSION = 1.9.0`。
- 运行时：`getModels("google-ai-ultra")` 返回 4 个模型、API 为 `google-interactions`；
  `getModel("deepseek","deepseek-flash")` 正常；OpenRouter 420 个模型；
  `McpClient` 可导入；`loadAnthropicOAuth()` 动态加载成功（验证 `.js` 归一化）。
- **实流冒烟**（deepseek）：`stopReason=stop`、`"OK"`、usage 9/1、约 1.3s。
- **judge 实机**（`POST /api/judge/test`，CommandCode-Jev）：`ok:true`、1202ms。
- 开发服务器已重启并监听 9191。

## 备注

- 格式化检查中发现工作树里 42 个**非本次升级**文件是 CRLF（index 为 LF），
  `pnpm format` 已将其统一为 LF；`git diff` 内容为空，不进入本次提交。
- `dist/src/pi-mono/ai/providers/data` 可能残留旧版本的 `azure-openai-responses.json`；
  `dist/` 不提交，重新完整构建时可清理。

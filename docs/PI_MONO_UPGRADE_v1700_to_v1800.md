# pi-mono v1.7.0 → v1.8.0 升级实施记录

## 版本信息

| 项目     | 内容                                                                        |
| -------- | --------------------------------------------------------------------------- |
| 日期     | 2026-12-04                                                                  |
| 上游仓库 | [pi](https://github.com/earendil-works/pi)                                  |
| 源版本   | v1.7.0 (commit `fb0fe8235`)                                                 |
| 目标版本 | v1.8.0 (commit `867444aa6`)                                                 |
| 升级难度 | **中低** — `ai` 19 个文件（3 新增）、`mcp` 10 个文件（3 新增）；`agent`（排除 `harness/`、`search/`）、`schema`、`telemetry` 与 v1.7.0 逐字节一致；一个破坏性改名（图片 API）与一个安全依赖升级（`cross-spawn`），本地补丁全部 0 冲突 |

## 上游变更概要

### pi-ai

- **破坏性改名：OpenRouter 图片 API**
  - 原 `openrouter-images`（走 chat completions 端点）改名为 **`openrouter-chat-images`**。
  - `openrouter-images` 现在指 **`POST <baseUrl>/images`**，用于不在 `/chat/completions`
    上提供的图片模型；目录数据按每个模型的 `endpoints` 自动二选一。
  - 新增 `api/openrouter-chat-images.ts`、`.lazy.ts`、`api/openrouter-images-shared.ts`；
    `providers/images/register-builtins.ts` 同时注册两个图片 API。
- **`sessionId`**：`ClassifierOptions` / `ImagesOptions` 新增 `sessionId`，由 `pi-decision` /
  `pi-image` 透传到请求体。
- **推理详情修复**：`parseOpenAIReasoningDetail()` 接受“只有签名、没有文本”的
  `reasoning.text` 增量（Claude 经 OpenRouter / Bifrost 的最后一个 thinking 签名块）；
  `appendOpenAIReasoningDetail()` 用 `index` 区分不同条目，不再把不同 `index` 的连续条目合并。
- **Codex 续写**：续接响应时不再重发 `max_output_tokens`（上下文增长会把该上限压低，
  OpenAI 会对续写应用变化后的上限，导致强制截断）。
- **Google thought signature**：接受 URL-safe base64（部分 Gemini 兼容宿主返回），
  修复回放时被丢弃后 Gemini 3+ 工具调用报 `400 INVALID_ARGUMENT`。
- **重试分类**：新增 Bedrock `ThrottlingException` 前缀、`upstream SSE stream failed`、
  Gemini `MALFORMED_RESPONSE`；OpenRouter 空 `stop` 的重试收窄为只匹配
  `native_finish_reason: "MALFORMED_RESPONSE"`。
- **OAuth 回调服务器**：`close()` 现在同时 `closeAllConnections()`，修复同一进程内重复登录
  因浏览器预连接而报 `State mismatch.`。
- **分类模型**：Baseten 接入 System One 端点（bison / groundhog / elephant / mammoth / joey），
  OpenCode Go 增加 `jev-1.14`、`gemini-decision-1`、`gpt-6-luna-decision`。

### pi-mcp

- **MCP `2026-07-28`（stateless 协议修订）**：
  - `McpClient` 仍先发 `initialize`，老服务器零变化；仅当服务器拒绝 `initialize` 时才用
    `server/discover` 切到 stateless。`protocol: "2026-07-28"` 可强制只使用该修订。
  - 支持多轮请求（`roots/list` 等）、`Mcp-Method` / `Mcp-Name` / `Mcp-Param-*` 头、
    `subscriptions/listen`、`logLevel`、`connectTimeoutMs`、`McpInitializeRejectedError`。
- **`./config-schema` 导出**：`mcpServers` 配置形状改为由 pi-schema 构建的 JSON Schema 派生；
  `McpStdioServerConfig` / `McpHttpServerConfig` / `McpOAuthConfig` 类型由它生成。
  `McpHttpServerConfig.type` 现在包含 `"streamable-http"`。
- **`cross-spawn` 7.0.6 → 7.1.2**：修复 GHSA-ghv9-86vm-4v8m（Windows 下经 `cmd.exe`
  启动批处理文件时的命令注入）。Windows 上参数含换行现在会抛错，`command` 内嵌参数
  （如 `"npx -y foo"`）会作为一个整体命令加引号（Linux 上本来如此）。
- `@earendil-works/pi-schema` 成为 `pi-mcp` 的运行时依赖（vendored 树由 tsconfig alias 解析，
  `tsc-alias` 在构建时改写成相对路径，无需 npm 包）。

### 其它 vendored 包

- `pi-agent-core`（排除 `harness/`、`search/`）、`pi-schema`、`pi-telemetry` **无源码变更**。
- `pi-ai` 的 npm 依赖版本号只有内部 `pi-schema` / `pi-telemetry` 升到 1.8.0；
  `openai 7.59.0`、`@google/genai 3.6.1`、AWS SDK 等均未变。

## 升级步骤（实际执行）

1. 下载 v1.7.0 / v1.8.0 tag，逐包 `diff -rq`：
   - `agent`（排除 `harness/`、`search/`）= 无差异；`schema` / `telemetry` = 无差异；
   - `ai` = 19 个文件（16 改 + 3 新增）；
   - `mcp` = 10 个文件（7 改 + 3 新增）。
2. 从 v1.8.0 覆盖上述 `ai` / `mcp` 文件。
3. **三方合并补丁文件**：只有 `ai/types.ts` 上游有改动（`KnownImageApi` 增加
   `"openrouter-chat-images"`、`ClassifierOptions` / `ImagesOptions` 增加 `sessionId`）。
   以 v1.8.0 为底重新加入 `onStreamRetry` + `StreamRetryInfo` 与
   `UserMessage.ohmyagentGuard`，**0 冲突**。其余 4 个补丁文件上游未改，保持 HEAD。
4. **import 归一化**：对 `src/pi-mono` 全树执行 `.ts` → `.js`（含 `import()`、
   `importOAuthModule()`、`importNodeOnlyApi()`）；复核剩余 `.ts` 说明符 0、`.js.js` 0。
5. **`providers/data` 从 npm `@earendil-works/pi-ai@1.8.0` 重同步**：43 个文件，
   27 个变更（26 个 provider JSON + manifest），manifest
   `generatedAt: 2026-12-03T12:16:54.054Z`，文件总数与 v1.7.0 相同。
   新目录中 OpenRouter 的 12 个 chat-image 模型使用 `openrouter-chat-images`、
   56 个模型使用新的 `openrouter-images`（`POST /images`）。
6. **`tsconfig.json` / `vitest.config.ts`**：新增 exact-match 的
   `@earendil-works/pi-mcp/config-schema` 路径（vitest 中放在裸名 `pi-mcp` 之前）。
7. **`package.json`：`cross-spawn` 7.0.6 → 7.1.2**，`pnpm-lock.yaml` 随之更新。
8. `src/pi-mono/VERSION` → `v1.8.0` / `pi-mcp v1.8.0`。

## app 侧适配

代码零改动：

- 破坏性的图片 API 改名只影响图片生成（网关当前不调用 `generateImages`），且目录数据
  已同步到新 API 名。
- `sessionId` 是可选字段，现有 judge / 多模态调用不传，行为不变。
- MCP stateless 协议默认 `auto`（先 `initialize`），现有服务器无感知；
  app 的 `mcp:` YAML 校验层不暴露 `protocol` 字段，本次未接入（如需强制 stateless 可后续再加）。
- `cross-spawn` 7.1.2 的 Windows 行为变化仅影响“参数含换行”与“command 内嵌参数”的
  异常配置；标准 `command` + `args` 配置不受影响。

## 验证

- **归一化 diff**（vendored vs 上游 v1.8.0）：`agent` 仅 3 个补丁文件；`ai` 仅
  `api/bedrock-converse-stream.ts`、`compat.ts`、`types.ts` 三个补丁文件 + 本地独有
  `providers/data`、`utils/oauth`；`mcp` / `schema` / `telemetry` **0 差异**。
- 标记：**5 文件 / 37 标记**（agent-loop 23、agent 6、agent/types 5、ai/types 2、ai/compat 1）。
- `pnpm typecheck`（src / scripts / ui）：**0 错误**。
- `pnpm typecheck:tests`：**0 错误**。
- `pnpm test` 全量：**365 文件 / 5230 测试通过**（5239 含 skip）。
- `pnpm lint`：**0 errors**（566 warnings）；`pnpm format:check` 通过。
- `pnpm build` 成功；dist 运行时 `PI_AI_VERSION = 1.8.0`，
  `getModel("deepseek","deepseek-flash")` 正常解析，`McpClient` 可导入。
- **实流冒烟**（deepseek / `openai-completions`）：`stopReason=stop`、`"OK"`、
  usage 9/1、约 1.2s。
- **judge 实机**（`POST /api/judge/test`，CommandCode-Jev）：`ok:true`、2838ms，
  choice/noul/score 三题均返回。
- 开发服务器已重启并监听 9191，启动日志无错误。

## 备注

- 本次升级期间工作树干净，提交含 `src/pi-mono/`、`tsconfig.json`、`vitest.config.ts`、
  `package.json`、`pnpm-lock.yaml`、`docs/`。

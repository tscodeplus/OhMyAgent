# pi-mono v1.9.0 → v1.10.0 升级实施记录

## 版本信息

| 项目     | 内容                                                                        |
| -------- | --------------------------------------------------------------------------- |
| 日期     | 2026-12-14                                                                  |
| 上游仓库 | [pi](https://github.com/earendil-works/pi)                                  |
| 源版本   | v1.9.0 (commit `1a6ac0bd5`)                                                 |
| 目标版本 | v1.10.0 (commit `23b38e60d`)                                                |
| 升级难度 | **低** — `agent`（排除 `harness/`、`search/`）、`schema`、`telemetry` 与 v1.9.0 逐字节一致；`ai` 5 个文件、`mcp` 1 个文件；本地补丁 0 冲突；无依赖版本变化 |

## 上游变更概要

### pi-ai

- **GPT-6.3 Astra**（`gpt-6.3-astra`）加入 `openai` 与 `openai-codex` provider。
  只更新了生成的 `providers/data/*.json`，源码无对应硬编码；拒绝 `none` / `minimal`
  思考等级，因此 `off` 不可用。
- **Anthropic OAuth 工具名开关**：新增 `AnthropicMessagesSettings`、
  `anthropicMessagesStreams()`；`AnthropicOptions.claudeCodeToolNames` 默认 `true`，
  OAuth 登录时把工具名映射成 Claude Code 的 `Bash` / `Read` 等，回包再映射回请求名。
  `anthropicMessagesApi(settings?)` 与 `anthropicProvider(settings?)` 支持在构造时传入
  该设置。普通 API key 请求不受影响。
- `index.ts` 导出 `AnthropicMessagesSettings`；`utils/version.ts` → `1.10.0`。

### pi-mcp

- **Windows stdio 子进程清理**：所有平台都记录运行中的 server（Windows 记 pid，其他平台记
  process group）。宿主退出时 Windows 用 `taskkill /F /T /PID ...` 清理 wrapper 子进程；
  关闭超时后的 `SIGKILL` 之后销毁 `stdout` / `stderr`，避免已退出的 server 的子进程
  一直占住管道。无新导出、无 API 变化。

### 其它 vendored 包

- `pi-agent-core`、`pi-schema`、`pi-telemetry` 源码无变更。
- 外部依赖无版本变化（`cross-spawn` 7.1.2，`openai` 7.59.0，`@google/genai` 3.6.1 等均未动）。
- Release notes 里的 llama.cpp thinking levels、长 transcript 渲染、codemode
  pending namespace 都属于 `coding-agent` / `codemode` / `tui`，不在本仓库 vendored 范围。

## 升级步骤（实际执行）

1. 下载 v1.9.0 / v1.10.0 tag，逐包 `diff -rq`：
   - `agent`（排除 `harness/`、`search/`）= 无差异；`schema` / `telemetry` = 无差异；
   - `ai` = 5 个文件（`api/anthropic-messages.ts`、`api/anthropic-messages.lazy.ts`、
     `index.ts`、`providers/anthropic.ts`、`utils/version.ts`）；
   - `mcp` = 1 个文件（`transports/stdio.ts`）。
2. 从 v1.10.0 覆盖上述 6 个文件；本地补丁文件（`agent-loop.ts`、`agent.ts`、
   `agent/types.ts`、`ai/types.ts`、`ai/compat.ts`、`ai/api/bedrock-converse-stream.ts`）
   继续保留本地版本，未参与覆盖。
3. **import 归一化**：`.ts` → `.js` 需要覆盖
   `from "…"`、`import("…")`、`importNodeOnlyApi("…")`、`importOAuthModule("…")`
   以及副作用导入 `import "…"`。本次 `bedrock-converse-stream.lazy.ts` 与 `images.ts`
   正是由后两种模式产生的归一化假差异，内容本身与上游一致。
4. **`providers/data` 从 npm `@earendil-works/pi-ai@1.10.0` 重同步**：
   - 44 个 provider JSON + `.manifest.json`；其中 19 个 provider JSON 变更；
   - manifest `generatedAt: 2026-12-11T22:05:30.887Z`、`schemaVersion: 6`、`files` 44 项；
   - **点文件** `.manifest.json` 必须显式复制，`cp *.json` 不会匹配。
5. `src/pi-mono/VERSION` → `v1.10.0` / `pi-mcp v1.10.0`。
6. 无需改 `tsconfig.json` / `vitest.config.ts` / `package.json`（无新子路径、无依赖变化）。

## app 侧适配

**无。** 新增的 `AnthropicMessagesSettings` 是可选开关，本项目未使用；
GPT-6.3 Astra 通过现有 data-driven 模型目录自动可解析；MCP stdio 修复对上层透明。

## 验证

- **归一化 diff**（vendored vs 上游 v1.10.0）：`agent` 仅 3 个补丁文件；`ai` 仅
  `api/bedrock-converse-stream.ts`、`compat.ts`、`types.ts` + 本地独有
  `providers/data`、`utils/oauth/`；`mcp` / `schema` / `telemetry` **0 差异**。
- 标记：**5 文件 / 43 标记**（agent-loop 25、agent 6、agent/types 5、ai/types 5、ai/compat 2）。
- `pnpm typecheck`（src / scripts / ui）：**0 错误**。
- `pnpm typecheck:tests`：**0 错误**。
- `pnpm test` 全量：**429 文件 / 6034 测试通过、6 skipped、1 失败**。唯一失败是
  `tests/computer-use/nutjs-smoke.test.ts` 的 `screen.grab()` 报
  `Failed to capture screen`；该测试不接触 pi-mono，单独复跑同样失败，属于当前
  Windows 会话无法截屏的环境问题（锁屏/无桌面会话）。排除 `tests/computer-use/**` 后：
  **406 文件 / 5635 测试通过、6 skipped，0 失败**。
- `pnpm lint`：**0 errors**（ratchet ok）；`pnpm format:check` 通过。
- `pnpm build` 成功；`dist/src/pi-mono/ai/utils/version.js` 的 `PI_AI_VERSION = 1.10.0`。
- 运行时（dist）：
  - `getModel("openai","gpt-6.3-astra")` → `api: openai-responses`、`reasoning: true`；
  - `getModel("openai-codex","gpt-6.3-astra")` → `api: openai-codex-responses`；
  - `getModel("deepseek","deepseek-flash")` 正常；`getModels("openrouter")` 412 个；
  - `getModels("google-ai-ultra")` 4 个；
  - `McpClient` 可导入；`loadAnthropicOAuth()` 动态加载成功（验证 `.js` 归一化）。
- 开发服务器已重启并监听 9191。

## 备注

- 本次升级没有改任何 app 代码，提交只包含 `src/pi-mono/` 与文档。
- `providers/data/openrouter.json` 模型数从 420 变为 412，是上游目录刷新，不是本地裁剪。
- 检查本地补丁时请使用完整归一化（含 `importNodeOnlyApi` 与副作用导入），否则
  `bedrock-converse-stream.lazy.ts` / `images.ts` 会误报为本地差异。

# pi-mono v1.6.0 → v1.6.1 升级实施记录

## 版本信息

| 项目     | 内容                                                                              |
| -------- | --------------------------------------------------------------------------------- |
| 日期     | 2026-11-26                                                                        |
| 上游仓库 | [pi](https://github.com/earendil-works/pi)                                        |
| 源版本   | v1.6.0 (commit `faac58588`)                                                       |
| 目标版本 | v1.6.1 (commit `ef4a1cfcc`)                                                       |
| 升级难度 | **中** — 补丁文件 2 处需三方合并；`@google/genai` 跨大版本升级；新增一个 SDK 依赖 |

## 上游变更概要

vendored 包 116 文件 / **+3312 −795**，源码 44 个文件（4 个新增）。这是 1.6 分支的大补丁版。

- **pi-ai**
  - **新增 `pi-decision` API**（`POST <baseUrl>/decision`），与 `pi-messages` 对等的决策模型协议，供
    Radius gateway provider 使用。
  - 分类器结果新增 `responseId`；OpenRouter System One 用其 generation ID，并用账单金额替换目录估价
    （`usage.cost.total`，`totalFromProvider: true`）。
  - GitHub Copilot 新增 `gpt-6-luna-decisions` 决策模型。
  - `compat.supportsStrictMode` 支持 Google 两个 API；Gemini 3+ 带前缀的模型 ID 也能拿到 strict 工具。
  - **`onResponse` 现在对 HTTP 错误响应（4xx/5xx）和每次重试尝试都触发**（六个 API 及分类器、
    OpenRouter 图片），调用方可读取 `retry-after` 等响应头。
  - **重试大幅增强**：Cloudflare 525、网关类错误文本（"provider is temporarily unavailable"、
    "connection to the provider was reset" 等）、Anthropic 流内 `api_error`、OpenRouter 空响应/
    提前结束、`finish_reason: "error"`、`Repeat the request later`、`admission ceiling`、
    `request rate increased too quickly`（Codex `slow_down` / Qwen 限流）。
  - **SSE 解析统一**：Anthropic / Codex / Mistral / pi-messages 共用一个解析器，修掉大事件按 chunk
    二次方扫描的性能问题（#12224）；Codex 支持 CRLF、单独 CR。
  - 修复：`retryAssistantCall()` 每次退避后残留 abort listener（#10506）；`xhigh` 在 Gemini 4 上映射
    失败；Gemini 2.5 Flash-Lite 预算表；5 种新的 Google finish reason 不再报 "Unhandled stop reason"；
    OpenRouter `native_finish_reason` 落盘（`rawStopReason`，如 `stop.MALFORMED_RESPONSE`）；
    `isContextOverflow()` 对 `plugin_request_too_large` 之类长标识符误判。
  - 修复 `createProvider` 的 `fetchModels` 每次 `getModels()` 全量重并目录（10k 模型时阻塞事件循环 ~1s）
    —— 现在每次刷新只合并一次。
  - Bedrock：`HTTPS_PROXY` 下 AWS SSO 凭证/token 请求现在也走代理（#12353）。
- **pi-agent-core**：只改 `proxy.ts` —— `streamProxy()` 不再对每个 chunk 重扫未完成行（大事件二次方）。
- **pi-mcp**：新增 `createMcpResultSchema()`、`toMcpModelContent()`（从 coding agent 上移）；修复把请求
  ID 回显成字符串（`"1"` 对 `1`）的服务器请求超时；修 Streamable HTTP 大 SSE 事件的二次方扫描。
- **pi-schema / pi-telemetry**：仅版本号。

## 升级步骤（实际执行）

1. **三方合并 2 个被上游改动的补丁文件**（base v1.6.0 / ours HEAD / theirs v1.6.1）：
   - `ai/types.ts`：新增 `"pi-decision"` API 联合成员、`responseId`、`onResponse` 文档、
     `GoogleCompat` 泛型分支。**0 冲突**，2 个 `onStreamRetry` 标记保留。
   - `ai/api/bedrock-converse-stream.ts`：SSO 凭证链继承 proxy request handler。**0 冲突**，
     2 处 `as any` 保留。
   - `agent/agent-loop.ts` 本次**上游未改**，从 HEAD 取回（aisync 会用干净的上游文件覆盖它，
     容易漏——本次即因此先掉了 23 个标记，已恢复）。
2. **aisync 整树**：`ai` 214 / `agent` 6 / `mcp` 30 / `telemetry` 8 / `schema` 43，removed: none
   （新增：`ai/api/pi-decision.ts`、`ai/api/pi-decision.lazy.ts`、`ai/utils/sse.ts`、
   `ai/utils/openrouter-finish-reason.ts`、`mcp/model-content.ts`、`mcp/result-schema.ts`）。
3. **恢复其余补丁文件**：`agent/agent.ts`、`agent/types.ts`、`ai/compat.ts`。
4. **import 归一化**：1000 处 `.ts` → `.js`；另跑一次"无扩展名 → `.js`"补齐脚本。
   **本次踩坑**：三方合并前会把副本的 `.ts` 去掉，合并结果若在整树归一化**之后**落盘就不再被处理，
   导致 `bedrock-converse-stream.ts`、`types.ts` 共 75 条 TS2835，并连锁出 2 条
   `anthropic-messages.ts` 的 implicit-any 假错误。凡"合并结果直接拷入 `src/pi-mono`"，都要再跑
   `extfix`（见下）。
5. **npm 依赖**（`package.json` + `pnpm-lock.yaml`）：

   | 包                                  | 旧      | 新            | 原因                                                                   |
   | ----------------------------------- | ------- | ------------- | ---------------------------------------------------------------------- |
   | `@google/genai`                     | ^2.32.0 | **^3.6.1**    | 上游 1.6.1 跨大版本升级；`GoogleApiThinkingLevel` 新增 `XHIGH`         |
   | `@aws-sdk/credential-provider-node` | —       | **^3.972.82** | `bedrock-converse-stream.ts` 新增 `defaultProvider` 导入（SSO 走代理） |

   `@anthropic-ai/sdk ^0.129.0`、`@aws-sdk/client-bedrock-runtime ^3.1127.0`、
   `@smithy/node-http-handler ^4.12.1`、`openai 7.59.0`、`partial-json ^0.1.7` 未变。
   实装：`@aws-sdk/credential-provider-node 3.972.83`、`@google/genai 3.6.1`。

6. `src/pi-mono/VERSION` → `v1.6.1` / `pi-mcp v1.6.1`。
7. `providers/data` 从 npm `@earendil-works/pi-ai@1.6.1` 重同步（44 个文件，
   manifest `generatedAt: 2026-11-25T13:18:26Z`）。

## app 侧适配

代码零改动，依赖升级见步骤 5。行为层面的重要变化对网关是正面的：

- 重试覆盖显著变宽（网关类错误文本、Cloudflare 525、限流/`slow_down`、OpenRouter 空响应）→
  自动恢复能力增强，这也是本版对网关注入面影响最大的一块。
- SSE 解析统一后，大工具结果/长思考流的 CPU 占用与卡顿下降（此前多 MiB 事件会阻塞事件循环数秒）。
- `onResponse` 覆盖错误响应与重试，是**追加语义**；我们未注册该回调，无影响。
- Google genai 3.x 只被 vendored `google-generative-ai.ts` / `google-vertex.ts` 使用，
  `src/` 无直接引用。

## 验证

- **归一化 diff**（vendored vs 上游）：`mcp` / `telemetry` / `schema` **逐字节一致**；
  `ai` 仅 4 个补丁/差异点（`api/bedrock-converse-stream.ts`、`compat.ts`、`types.ts`、
  `providers/data`、`utils/oauth`）；`agent` 仅 3 个补丁文件。
- 标记：**5 文件 / 37 标记**（agent-loop 23、agent 6、agent/types 5、ai/types 2、ai/compat 1）。
- tsc（src / tests / scripts / ui）：**0 错误**（补齐扩展名之前 77 个，均为归一化遗漏及其连锁）。
- **judge + mcp + agent 专项**：68 文件 / **1077** 测试通过。
- `pnpm test` 全量：**353 文件 / 5063 测试通过**（5072 含 skip）。
- `pnpm lint` 0 errors（571 warnings）；`pnpm format:check` 通过。
- `pnpm build` 成功；**dist 实机**：health ok、无 `ERR_MODULE_NOT_FOUND`、
  `POST /api/judge/test` **`ok:true, latencyMs:2251`**。
- **dev 实机**：health `5.0.2`；judge **`ok:true, latencyMs:2031`**，`CommandCode-Jev`，
  q1 p=1 / q2 0.98 / q3 0.10（c=0.85）—— 三类金样本全对，延迟已回到 1.5.2 水平。

## 备注

- GitHub 连接仍间歇 TLS 失败；本次 `fetch` 第 1 次失败、第 2 次成功。
  校验点：`v1.6.1 = ef4a1cfcca62b77ad3558337ff3e1c7f6beeadfe`。
- 升级期间工作树里还有**他人未提交**的 `src/agent`、`src/app`、`src/judge` 改动；本次提交只包含
  `src/pi-mono/`、`package.json`、`pnpm-lock.yaml` 与文档，未触碰这些文件。

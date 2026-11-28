# pi-mono v1.6.1 → v1.7.0 升级实施记录

## 版本信息

| 项目     | 内容                                                                        |
| -------- | --------------------------------------------------------------------------- |
| 日期     | 2026-11-28                                                                  |
| 上游仓库 | [pi](https://github.com/earendil-works/pi)                                  |
| 源版本   | v1.6.1 (commit `ef4a1cfcc`)                                                 |
| 目标版本 | v1.7.0 (commit `fb0fe8235`)                                                 |
| 升级难度 | **低** — 只有 `ai` 包变更（18 个文件，4 个新增）；`agent` / `mcp` / `schema` / `telemetry` 与 v1.6.1 逐字节一致；两个补丁文件三方合并 0 冲突；唯一项目级改动是 tsconfig 目标版本 |

## 上游变更概要

### pi-ai

- **图片生成协议 `pi-image`**：新增 `api/pi-image.ts` + `pi-image.lazy.ts`，`KnownImageApi`
  增加 `"pi-image"`；`ImageOptions` 新增 `aspectRatio` / `size`，`Usage` 新增 `imageOutput`。
  Radius provider 接入 `RADIUS_IMAGE_MODELS`，`createProvider("radius")` 现在同时暴露
  `generateImages`。
- **图片计费**：`ModelCost.imageOutput`（USD / 百万 image token）；`calculateCost()` 把 image token
  按该费率、其余 `output` 按文本费率计费。OpenRouter `image_output` 加入定价解析
  （`openRouterImageCost`）。
- **推理重放控制**：`compat.supportsReasoningReplay`（默认 true）；Bedrock 对 Kimi K3 关闭历史
  reasoning 回传（否则 Converse 报错）。Bedrock 的 reasoning 参数选择重构：Anthropic/GPT 走
  `reasoning.effort`，其它模型族走平铺 `reasoning_effort`（只发送 `thinkingLevelMap` 列出的值）。
- **`reasoning_opaque`**：`openai-completions` 的 reasoning 解析/编码整体移入新文件
  `api/openai-completions-reasoning.ts`，新增不透明推理签名透传；`reasoning_details` 逻辑不变。
- **分类器 HTTP 层统一**：`classifier-shared.ts` 的请求/超时/重试逻辑移入新文件
  `api/json-request.ts`（`postJsonRequest` / `parsePiUsage` / `JsonHttpError`）；
  `pi-decision.ts` 改用共享 `parsePiUsage`，删除本地 `parseUsage` 与 `finiteNonNegative`。
  重试语义（`retryProviderRequest`、`onResponse`、`noRetryStatuses`）保持不变。
- **模型目录**：`ant-ling` 的 `thinkingFormat` 改为 `deepseek` 的废弃别名；Cloudflare Workers AI /
  AI Gateway 默认模型改为 `@cf/zai-org/glm-5.3`；Qwen Token Plan 用 `qwen4-max` 替换
  `qwen4-max-preview`；`utils/version.ts` 版本号 → 1.7.0。

### 其它 vendored 包

- `pi-agent-core`、`pi-mcp`、`pi-schema`、`pi-telemetry` **无源码变更**。
- 上游唯一 Breaking Change（移除 install telemetry / `PI_TELEMETRY` / `enableInstallTelemetry`）
  位于 `coding-agent`，不在嵌入范围，对网关无影响。

## 升级步骤（实际执行）

1. 下载 v1.6.1 / v1.7.0 tag，逐包 `diff -rq`：
   `agent`（排除 `harness/`、`search/`）= 无差异；`mcp` / `schema` / `telemetry` = 无差异；
   `ai` = 18 个变更文件（4 个新增）。
2. 从 v1.7.0 覆盖 18 个 `ai` 文件；新增 `api/json-request.ts`、`api/openai-completions-reasoning.ts`、
   `api/pi-image.ts`、`api/pi-image.lazy.ts`。
3. **三方合并 2 个补丁文件**（base v1.6.1 / ours HEAD / theirs v1.7.0）：
   - `ai/types.ts`：新增 `"pi-image"` 联合成员、`aspectRatio` / `size` / `imageOutput`。**0 冲突**，
     `onStreamRetry` + `StreamRetryInfo` 与 `UserMessage.ohmyagentGuard` 原样保留。
   - `ai/api/bedrock-converse-stream.ts`：reasoning 参数与 `supportsReasoningReplay` 重构。**0 冲突**，
     2 处 `middlewareStack.add(... as any)` 保留。
   - `agent/agent-loop.ts` 上游未改，保持 HEAD 不动（无 aisync 覆盖风险）。
4. **import 归一化**：对 `ai` 全树执行 `.ts` → `.js`（含动态 `import()`）；复核剩余 `.ts` 说明符 0、
   `.js.js` 0。
5. **`providers/data` 从 npm `@earendil-works/pi-ai@1.7.0` 重同步**：43 个文件（18 个 provider JSON + manifest
   共 19 个文件变更），manifest `generatedAt: 2026-11-27T16:40:10Z`，文件总数与 v1.6.1 相同。
6. **`tsconfig.json`：`target` ES2022 → ES2023**。新版 `openai-completions.ts` 使用
   `Array.prototype.findLast`，否则报 TS2550；Node >= 22 完整支持 ES2023，与上一版提升的
   `engines.node` 一致。
7. `src/pi-mono/VERSION` → `v1.7.0` / `pi-mcp v1.7.0`。
8. **无 npm 依赖变化**：上游 `pi-ai` 的依赖仅内部 `pi-schema` / `pi-telemetry` 版本号，
   `openai 7.59.0`、`@google/genai 3.6.1`、AWS SDK 等均未变，`package.json` / `pnpm-lock.yaml` 未动。

## app 侧适配

代码零改动。行为变化均在网关可接受范围内：

- `supportsReasoningReplay` 默认 true，我们未在自定义模型上设置，行为与 1.6.1 相同；Bedrock 用户
  若使用 Kimi K3 才会命中新分支。
- 分类器请求改走 `postJsonRequest`，但重试次数/状态码/回调时序保持一致；judge 实机验证通过。
- `imageOutput` 只影响图片模型计费；网关当前不调用图片生成。
- 模型目录默认值（Cloudflare / ant-ling / Qwen）不影响已显式配置的模型。

## 验证

- **归一化 diff**（vendored vs 上游 v1.7.0）：仅 `api/bedrock-converse-stream.ts`、`compat.ts`、
  `types.ts` 三个补丁文件 + 本地独有 `providers/data`、`utils/oauth`、遗留
  `image-models.generated.ts`（v1.0.0 起未被引用）。
- 标记：**5 文件 / 37 标记**（agent-loop 23、agent 6、agent/types 5、ai/types 2、ai/compat 1）。
- `pnpm typecheck`（src / scripts / ui）：**0 错误**（改 target 前为 2 条 `findLast` 错误）。
- `pnpm test` 全量：**353 文件 / 5063 测试通过**（5072 含 skip）。
- `pnpm lint`：0 errors（571 warnings）；`pnpm format:check` 通过。
- `pnpm build` 成功；dist 运行时 `PI_AI_VERSION = 1.7.0`，`getModel("deepseek","deepseek-flash")`
  正常解析。
- **实流冒烟**（deepseek / `openai-completions`）：`stopReason=stop`、`"OK"`、usage 9/1、约 2.0s。

## 备注

- 上游 release notes 称 Radius 图片/分类模型进入内置目录，但 npm 1.7.0 发布包的
  `providers/data/radius.json` 仍只有 chat 组（`image:` / `classifier:` 条目为 0），
  `RADIUS_IMAGE_MODELS` / `RADIUS_CLASSIFIER_MODELS` 为空。若后续需要 Radius 图片能力，
  需重新检查更高版本或让上游修正 catalog 生成。
- 本次升级期间工作树干净，提交只含 `src/pi-mono/`、`tsconfig.json`、`docs/`。

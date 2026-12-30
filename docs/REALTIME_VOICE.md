# Realtime Voice (MVP: cascade voice conversation)

The voice MVP adds a full-duplex experience over the existing WebUI chat session:

```
microphone PCM -> /ws/voice -> streaming STT -> AgentService turn -> streaming TTS -> speaker
```

The Agent turn is the same turn the chat uses (same session, history, tools,
approvals, questions and persisted transcript); the voice layer only decides
what is spoken, when to emit fillers and how barge-in works. Reasoning,
thinking tokens, tool arguments and raw errors are never spoken — the user hears
a short filler ("let me check") and sees details in the chat.

## Enable it

1. Configure a streaming STT and streaming TTS provider in `config.yaml`
   (or through env interpolation):

```yaml
voice:
  enabled: true
  language: zh-CN
  stt:
    provider: dashscope
    model: paraformer-realtime-v2
    apiKey: ${DASHSCOPE_API_KEY}
    region: cn-beijing # or set baseUrl to override the endpoint
    language: zh-CN
  tts:
    provider: dashscope
    model: cosyvoice-v2
    voice: longxiaochun_v2
    apiKey: ${DASHSCOPE_API_KEY}
    region: cn-beijing
    sampleRate: 24000
  output:
    answerQuestionsByVoice: options
    # Accepted for forward/backward config compatibility, but spoken approval
    # resolution is NOT implemented: approvals must still be clicked on screen.
    # /api/voice/status always reports capabilities.voiceApproval: false.
    voiceApproval: false
```

`provider` is an adapter id resolved by the provider registry; model, voice,
baseUrl and region are configuration values, not hardcoded assumptions.
Registered adapters: `dashscope` (native Paraformer/CosyVoice-style streaming),
`qwen` / `qwen-realtime` (Qwen3-ASR-Flash-Realtime + Qwen3-TTS-Flash-Realtime,
OpenAI Realtime-style WebSocket), and `mock` (local plumbing). The `dashscope`
and `qwen` adapters are tested against the Beijing region; add another adapter
under `src/media-providers/{stt,tts}/adapters/` and register it in the
corresponding factory to switch vendors without touching `src/voice/`.

### Qwen realtime ASR/TTS

Qwen's realtime speech models use the OpenAI Realtime-style WebSocket endpoint
`wss://<domain>/api-ws/v1/realtime?model=<model>`:

```yaml
voice:
  enabled: true
  language: zh-CN
  stt:
    provider: qwen
    model: qwen3-asr-flash-realtime
    apiKey: ${DASHSCOPE_API_KEY}
    region: cn-beijing # or baseUrl: wss://<workspace>.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime
    language: zh-CN
  tts:
    provider: qwen
    model: qwen3-tts-flash-realtime
    voice: Cherry
    apiKey: ${DASHSCOPE_API_KEY}
    region: cn-beijing
    languageType: Chinese # optional; Auto | Chinese | English | ...
    sampleRate: 24000
```

- The `qwen` STT adapter sends `session.update` with `turn_detection: null`
  (Manual mode), streams base64 PCM in `input_audio_buffer.append`, and uses the
  gateway's local VAD endpoint to send `input_audio_buffer.commit`; partials
  come from `conversation.item.input_audio_transcription.text` (`text + stash`)
  and the final from `conversation.item.input_audio_transcription.completed`.
  The WebSocket session stays open across utterances (Qwen supports repeated
  committed utterances on one session), so there is no reconnect handshake per
  utterance; `session.finish` is only used when ending a session, and a fresh
  connection opens lazily only after a provider error or cancel. `open()`
  resolves once the WebSocket is open and `session.update` is sent (audio is
  buffered until `session.updated`); an error/close before `session.updated` is
  reported as a fatal initial handshake failure (no reconnect). Finalization is
  bounded by `finishTimeoutMs` (default 12s); if a commit still times out, the
  adapter emits its latest partial transcript as the final, retires that stale
  socket, and opens a fresh one lazily for the next utterance instead of
  dropping the turn.
- The `qwen` TTS adapter uses `mode: "commit"`, sends one
  `input_text_buffer.append` + `input_text_buffer.commit` per text clause, and
  streams `response.audio.delta` base64 PCM into the existing TTS queue until
  `session.finish` → `session.finished`. `voice` may be set in config or
  supplied by the client's `call.start` frame (if neither is present, synthesis
  fails with a clear provider error); `languageType` maps to `language_type`
  (`Auto` by default).
- `baseUrl` may be the full `/api-ws/v1/realtime` URL, a business-space domain
  root, or the native `/api-ws/v1/inference` URL (the adapter swaps the path to
  `/realtime`); `region` defaults to `cn-beijing`, with `ap-southeast-1` for
  Singapore. `qwen-realtime` is an alias of `qwen`.
- These adapters cover Qwen's realtime ASR/TTS endpoints in cascade mode.
  Qwen-Omni speech-to-speech (audio-in/audio-out with delegated tools) would be
  a separate `mode: realtime` flow; see `MyDocs/REALTIME_VOICE_DIALOGUE_PLAN.md`
  §12 for that design.

For Bailian/DashScope, the API-key console's **按量付费 Base URL** ends in
`/compatible-mode/v1` — that URL is the OpenAI-compatible REST endpoint, not the
WebSocket inference endpoint used by these streaming adapters. Set `baseUrl` to
`wss://<your-business-space-domain>/api-ws/v1/inference` (the business-space
dedicated domain shown in the console works and is preferred over the legacy
`wss://dashscope.aliyuncs.com/api-ws/v1/inference` endpoint), or omit `baseUrl`
and use `region: cn-beijing` for the legacy domain.

2. Start the gateway (`pnpm dev`) and open the WebUI over HTTPS or
   `http://localhost` (browsers block microphone capture on plain remote HTTP).

3. Select a chat session; a phone button appears next to the composer when
   `/api/voice/status` reports `enabled: true`. Click it, allow microphone
   access and talk. During a call the floating panel shows only an animated
   voice orb (color/motion follow connecting/listening/thinking/speaking/
   waiting/muted) with mute and hangup controls; it intentionally renders no
   transcript, caption, or text input, leaving chat cards visible underneath.
   While a call is open the chat composer itself is replaced in place by the
   inline voice surface — the textarea, slash/model/attachment/send controls
   and any open palette disappear — with the same width, `rounded-xl` border,
   light/dark surfaces and 4-row height as the normal composer (responsive from
   narrow phones to desktop). The surface shows the state label/dot, the
   animated orb (`VoiceOrb` compact variant), mute/hangup controls and a
   **"Switch to chat" / "切换到聊天"** pill. Switching back restores the normal
   composer while keeping the call active; the corner phone button turns
   emerald and reopens the voice surface (hang up lives on the voice surface).
   The persisted history for that session shows a compact voice bar above each
   voice-turn message (both the user's recorded utterance and the assistant's
   spoken reply): click play to replay the archived WAV, or read the transcript
   text below it. Audio clips survive reloads/restarts as long as the session
   exists and are removed when the session is deleted.

`voice.enabled` is read live on each new call and status request, so a config
hot reload applies when opening the next call without restarting the gateway
(reload the WebUI page to refresh the voice button visibility). `/api/voice/status`
reports `enabled: true` only when `voice.enabled` is true and both an STT and a
TTS provider are configured; a missing provider keeps the call button hidden
instead of failing on open. With no `voice:` section the subsystem is inert: no
provider connection is created and `/ws/voice` refuses upgrades.

Capability honesty: `capabilities.isolation` is `server` only when
`voice.isolation.enabled` is true and `location: server` (the only implemented
mode; `isolation.location: client` is rejected by config validation and is
never advertised — status reports `off` for anything else). `capabilities.voiceprint`
is `off` unless `voice.isolation.voiceprint` is true (default false), then
`enrolled` or `missing` from the persisted owner profile; `voiceprintVerify`
reports whether the fallback gate is active. `output.voiceApproval`
is read from config so it is not stripped, but spoken approval is unsupported
in the MVP; `/api/voice/status` keeps `capabilities.voiceApproval: false`
(approvals stay on screen — see "Approvals stay on screen" below).

### Upgrade rejection contract (`/ws/voice`)

When a WebSocket upgrade request reaches the listener and is rejected, the
gateway **accepts the WebSocket handshake** and sends one protocol error frame:

```json
{ "type": "error", "code": "<error_code>", "message": "<human text>", "recoverable": false }
```

then immediately closes the socket with the documented code (and the error code
as the close reason):

| Close code | Meaning                                                    | Error codes                                                                                                                                                      |
| ---------- | ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `4401`     | unauthorized / bad token                                   | `unauthorized`                                                                                                                                                   |
| `4404`     | project, session or resumable call not found               | `project_not_found`, `session_not_found`, `call_not_found`                                                                                                       |
| `4409`     | busy / conflict                                            | `call_already_active`, `call_not_resumable`, `session_busy`                                                                                                      |
| `4429`     | rate limited                                               | `rate_limited`, `call_rate_limited`                                                                                                                              |
| `4503`     | voice disabled / unavailable / capacity / provider failure | `voice_disabled`, `voice_unavailable`, `disabled`, `invalid_config`, `provider_unavailable`, `turn_runner_unavailable`, `session_lookup_failed`, `call_capacity` |
| `4400`     | malformed request                                          | `missing_project_or_session`, `invalid_call_id`                                                                                                                  |
| `4403`     | forbidden ownership                                        | `session_project_mismatch`, `call_ownership_mismatch`                                                                                                            |
| `1011`     | unexpected internal error                                  | `internal_error`                                                                                                                                                 |

Failures inside the post-upgrade `openCall`/`reattachCall` step use the same
error-frame + close-code mapping (for example `provider_unavailable` → 4503,
`session_busy` → 4409). Clients that are not WebSocket upgrades (for example a
raw HTTP request without WebSocket headers reaching the upgrade listener) still
receive the equivalent HTTP status/JSON rejection. The WebUI maps the close
codes above (and the preceding error frame) to localized messages rather than
showing a generic `connection_lost`.

Browsers can therefore distinguish pre-upgrade rejections (`4401`, `4404`,
`4409`, `4429`, `4503`) from an unexpected network drop (`connection_lost`).
Mid-call drops still keep the call alive for `voice.reconnectGraceMs` and can
reattach with the original `callId`; expired reconnect windows return
`call_not_found` / 4404.

### Realtime speech-to-speech timeout guard (reserved)

Realtime speech-to-speech APIs (OpenAI Realtime, Gemini Live, Doubao realtime,
…) keep one long-lived provider session per call and synthesize a response
turn internally. The provider-neutral `RealtimeTimeoutGuard`
(`src/voice/realtime/timeouts.ts`) implements the usual two timeout layers and
is ready to wire into such an adapter:

- **Session layer (outer):** `connectMs` bounds WebSocket open + session ready;
  `idleMs` closes a connected session after no user/provider activity (reset
  with `touchActivity()`); `maxSessionMs` is a hard cap that activity never
  resets (provider session limits / runaway cost).
- **Response layer (inner):** `firstResponseMs` bounds the wait from
  `startResponse(turnId)` to the first audio delta (`markFirstAudio()`); if it
  fires, cancel the provider response and recover. `responseMs` bounds the
  entire response turn even if audio chunks keep arriving; `cancelResponse()` /
  `endResponse()` clear both. Stale turn ids are ignored.

This guard is not exposed through `config.yaml`: there is no
`voice.realtimeTimeouts` config section. Its defaults are code constants
(`DEFAULT_REALTIME_TIMEOUTS`: connectMs 10s, idleMs 120s, maxSessionMs 30min,
firstResponseMs 8s, responseMs 30s; `0` or explicit `undefined` disables a
timer). The guard itself never touches the socket: the adapter maps its
callbacks to `close()` / `response.cancel` and logs or reports the timeout
reason. The cascade session keeps its own equivalent call-level watchdogs
(`start_timeout`, `idleTimeoutSec`, `maxCallSeconds`, provider open/finish
timeouts and the new deferred `audio.start`).

### Local plumbing test without credentials

The built-in `mock` providers let you exercise the protocol/audio path locally
without vendor keys:

```yaml
voice:
  enabled: true
  stt: { provider: mock, model: mock-stt }
  tts: { provider: mock, sampleRate: 24000 }
```

The mock STT emits a fixed transcript on endpoint and the mock TTS emits short
silence frames; it verifies the socket/UI/turn plumbing, not speech recognition.
Use a real streaming provider for an actual conversation.

## Behaviour

- **One session, one turn.** Voice turns reuse the WebUI session and its
  concurrency rules: a turn already running is steered, an explicit stop word
  ("停/取消/stop/cancel") aborts it; barge-in only flushes playback.
- **Voice control commands.** A complete transcript matching mute ("静音" /
  "mute"), unmute ("取消静音" / "unmute") or exit ("退出/挂断" / "hang up")
  is handled as a call-control command, never as an Agent turn. Mute updates
  the server state and sends `{type:'mute',muted:true}` to the client (the UI
  button restores audio; while muted the mic audio is neither uploaded nor
  heard, so unmute/exit by voice require an unmuted mic). Exit ends the call
  with `call.end` reason `voice_command`. Matching is strict and
  whole-utterance, so normal speech like "取消订单" or "停车场在哪" is unaffected.
  Exit accepts polite prefixes/tails ("好，退下吧", "那你先退下吧", "退下吧谢谢",
  "你可以退下了") and the common ASR variant "退一下吧" / "退一下" for
  "退下吧".
- **Uplink mode (server VAD is implemented and configured by default here).**
  With `voice.vad.location: server` and `voice.uplinkMode: continuous`, the
  browser uploads every unmuted 16k PCM frame while the call is active (needed
  for quiet speech and server-side barge-in detection). Server VAD therefore
  **requires** `uplinkMode: continuous`; the config schema rejects
  `vad.location: server` combined with `uplinkMode: gated` rather than silently
  degrading. With `vad.location: client` the legacy browser RMS gate remains
  (status always reports `gated` for client VAD): a short local pre-roll ring
  (`voice.uplinkPrerollMs`, default 320 ms) uploads **nothing during silence**,
  sends `speech.start` at local onset, flushes pre-roll + live frames, and stops
  on `speech.end`. The gateway runs Silero v6 in a shared worker and owns
  `speech.start`/`speech.end`, pre-roll, endpointing and one Agent turn per ASR
  final in server mode. Client-side fast barge-in is preserved only in client
  mode; in server mode authoritative VAD confirms a barge-in with the stricter
  `bargeInThreshold`/`bargeInMinSpeechMs` settings. PTT (`ptt.start` /
  `ptt.end`) is accepted in both modes.
- **Voice prompt + speech cap.** Voice turns are tagged with
  `userMessageMetadata.modality = 'voice'`; the turn context sets a per-turn
  `<voice_reply>` instruction in the trailing context block (never the system
  prompt or persisted history): answer in 1–3 short spoken sentences, lead with
  the result, skip tool/reasoning narration and Markdown, and ask one concise
  question when confirmation is needed. The system prompt/tools/history stay
  byte-stable so provider prefix caching is unaffected; only the small trailing
  block is uncached. `voice.output.maxSpeakChars` (default 400) is the hard TTS
  safety cap and truncates at the last sentence boundary when possible.
- **Speech output policy.** Answer text is sanitized (markdown/code/tables/URLs
  stripped, code blocks replaced by a short "code is on screen" notice), split
  into clauses for low-latency TTS, with thinking/tool/progress fillers capped
  per turn and cancelled as soon as real answer text arrives.
- **Approvals stay on screen.** Voice only announces that a confirmation card is
  waiting; spoken "yes/同意" is not accepted as approval — click the card.
- **Questions can be answered by voice.** The question and up to four options
  are read aloud (options as A/B/C...); a spoken option label/value/letter/
  ordinal is mapped to the option and resolved through the normal question
  endpoint. Ambiguous or unmatched answers prompt again instead of guessing.
- **Persistence + audio archive.** The final user transcript is stored once
  with `metadata.modality = 'voice'` (call/utterance id, STT provider/model,
  duration, and a stable `voiceTurnId`); assistant text is persisted by the
  existing message persister, whose final row for the turn carries the same
  `voiceTurnId`. The user's captured PCM utterance and the reply's non-filler
  TTS PCM are written as WAV files under `data/voice-history/` (hashed session
  and turn ids) by the voice session; history projection attaches
  `voiceAudio { url, role, durationMs, sampleRate }` only when a row has a
  `voiceTurnId` and the clip exists. The authenticated
  `GET /api/voice/audio?sessionId=&turnId=&role=` route serves them with HTTP
  byte ranges (206, `Content-Range`, `Accept-Ranges`; suffix ranges supported;
  invalid ranges 416) by streaming the WAV from disk (no full-file synchronous
  read); transcript projection resolves clip metadata asynchronously for the
  page and never stats WAVs per row on the request thread. Partial ASR, filler
  audio, captions and tool narration are never stored; no new table or schema
  migration was added.

  **Audio deletion guarantee:** archived clips are deleted whenever their
  session row is deleted, on _every_ path: project session delete
  (`DELETE /api/projects/:projectId/sessions/:sid`), inbox delete
  (`DELETE /api/inbox/:sid`), the batch sidebar delete
  (`POST /api/sessions/delete`), and the project cascade delete
  (`DELETE /api/projects/:id`). Cleanup lives inside the shared
  `deleteSessionCascade` / `ConversationSessions.forget` helpers and
  `ProjectStore.cascadeDelete`, after the database commit, and removal is
  idempotent (`rmSync` force), so route hooks cannot double-delete or leave
  orphaned WAVs.

- **Transport.** The browser talks only to the gateway's own `/ws/voice`
  WebSocket (token auth via query, one call per session, 256 KiB payload cap,
  binary PCM frames); provider secrets stay server-side. WebRTC/LiveKit/Pipecat
  are intentionally not part of this MVP. JSON control frames and binary PCM
  frames are dispatched through one ordered per-socket promise chain, so a
  client that sends `speech.start`/`ptt.start` and immediately streams PCM
  cannot have the audio applied before the control state; queued frames from a
  replaced socket are skipped after reconnect.

### Latency and audio quality tuning

- **Voice model / thinking**: `voice.voiceModelRef` selects an optional
  voice-only chat model without changing typed chat; an explicit
  `voice.reasoningLevel` (`off | minimal | low | medium | high | xhigh | max |
auto`) becomes the thinking policy for spoken turns (it wins over a session
  pin). A fast flash model with `low` thinking gives a much shorter first-token
  latency than a slow reasoning model.
- **Endpointing**: `voice.endpointSilenceMs` (client VAD trailing silence before
  `speech.end`, default 500) trades endpoint latency against cutting off a
  speaker who pauses mid-sentence; `voice.vad.endpointSilenceMs` is the
  authoritative server-VAD equivalent (default 300, production tuning 600 to
  trim endpoint latency while the semantic wait still caps at 1500 ms). `voice.minSpeechMs` (onset
  confirmation before `speech.start`, default 200) filters short clicks; for
  faster turn-taking use 120–150 ms. `voice.uplinkPrerollMs` (default 320 ms)
  is the local pre-roll uploaded when an utterance starts; silence before/after
  is not uploaded. STT finalization after `speech.end` adds the remaining ASR
  time. With the Qwen realtime provider this is typically 130–300 ms, while the
  dominant perceived delay is usually the chat model's first token (1.8–3.5 s)
  plus TTS first chunk (0.3–0.8 s); enable `filler.kinds.thinking` and/or a
  faster `voiceModelRef` if that gap feels long.
- **Fillers**: `voice.output.filler.firstDelayMs` (default 500, production 400)
  controls when a short "hold on" clip starts while the Agent is still thinking. The fixed
  catalog is split by scenario (`thinking`, `tool_search`, `tool_shell`,
  `tool_screen`, `tool_file`, `tool_memory`, `tool_media`, `tool_generic`,
  `progress`, `retry`) with 4–6 zh-CN and 3–5 en variants per scenario; tool
  names are classified into a natural category, never spoken. Phrases rotate
  within a call (and start from a per-call seed on new calls) while staying
  deduped within one turn and capped by `maxPerTurn`. Right after `ready`, the
  server pre-synthesizes the first missing clip per enabled category in the
  background and caches its PCM under `<agent data>/voice-fillers/` (skipped
  when that kind is false); `TtsQueue` streams cached PCM directly and still
  serializes it with answer audio. The cache holds up to 12 clips per key:
  rotated variants synthesized live once are persisted and reused on later
  calls, so the catalog fills progressively without opening dozens of local
  TTS sockets at startup. Per-type switches live under
  `voice.output.filler.kinds` (`thinking`, `tool`, `progress`, `retry`, all
  default `true`); set `thinking: false` to keep tool/progress fillers while
  removing "嗯，我想一下". With the local stack the prewarmed clip is ready at
  `firstDelayMs` while the first answer token usually arrives later, so
  `thinking` fires on nearly every turn; keep `kinds.thinking: false` there
  (tool/progress/retry fillers still speak only when a tool is running, a long
  tool/progress wait occurs, or a retry happens). With cloud TTS the prewarmed
  thinking clip covers the 1.8–3.5 s first-token gap, so production enables
  `kinds.thinking: true` (and `firstClauseMaxChars: 8` shortens the first TTS
  clause). Retry fillers use neutral wording ("稍等，我换个方式
  试试" / "One moment, let me try another way."), are suppressed for a fast
  first-attempt upstream 429, and otherwise wait `voice.output.filler.retryDelayMs`
  (default 1500 ms) before speaking; answer text, turn end or a pause cancels
  the pending retry filler. Real stream timeouts and fallbacks, where the user
  has already waited, announce immediately.
- **Spoken length**: `voice.output.maxSpeakChars` (default 400, also set in
  `config.yaml`) caps sanitized spoken text as a last-resort guard; the voice
  reply prompt targets roughly 100 Chinese chars / 40 English words first.
  Truncation prefers a complete sentence ending before emitting the "long
  reply" notice.
- **Audio start timing**: `TtsQueue` waits for the provider's first non-empty
  audio chunk before emitting `audio.start` (and firing `onAudioStart`), so a
  slow TTS WebSocket handshake/first chunk no longer marks the client playback
  queue busy before any audio is audible and cannot block mic uplink early.
- **Playback smoothing**: the browser decodes 24k PCM16LE into a continuous
  `StreamingResampler` (phase and last sample carried across every provider
  frame), applies only a short 4 ms fade-in at segment start, and schedules
  chunks back-to-back with no per-chunk fade. Fading every 166 ms TTS frame
  produced amplitude dips/robotic warbling; per-frame linear resampling reset
  the phase at each boundary. `isBusy()` also stays true while a segment is
  open, so brief gaps between provider bursts cannot upload the agent's own
  tail back into STT, and local-only buffered audio is flushed without sending
  a spurious `barge_in` after the server already left `speaking`.
- **Telemetry**: `voice turn timing {json}` is logged when the first answer
  audio chunk is sent (`speechEndToAsrFinalMs`, `asrFinalToTurnStartMs`,
  `turnStartToFirstTextMs`, `turnStartToFirstAnswerAudioStartMs`,
  `turnStartToFirstAnswerChunkMs`, `speechEndToFirstAnswerChunkMs`), and
  `voice call ended {json}` summarizes the call. Both are single-string payloads
  so pino/Fastify loggers expose the fields. VAD average inference time is
  sampled per turn (`vadFrameInferenceMs`); native in-process stats are read
  synchronously and worker stats are observed when `getStats()` resolves.
- **Log levels**: every realtime-voice module (call session, TTS queue, provider
  fallback, VAD worker, Alkove isolation, voice routes and turn runner) logs
  through the configured pino/Fastify logger and follows `logging.level`.
  `adaptVoiceLogger` maps message-first voice calls onto pino's structured
  `(meta, message)` signature at runtime boundaries (preserving fields and
  errors, supporting trace/debug/info/warn/error/fatal); the VAD worker thread
  forwards its log events to the parent logger instead of using `console.*`.

## Server-side Silero VAD, target isolation, hold-to-talk and PWA lifecycle (implemented)

> **Status: implemented (2026-12-23) and deployed for Windows + Termux testing.**
> Client RMS VAD/gated uplink remains available as the configured fallback.

### 1. Server VAD runtime

- **Runtime:** every desktop OS builds the same small N-API C++ addon
  (`native/silero-vad/silero_addon.cpp`) against ONNX Runtime:
  - Termux: system `onnxruntime` package (`pkg install onnxruntime`), built by
    `scripts/build-silero-addon.sh` (clang++, `libonnxruntime.so`).
  - Windows / macOS / Linux: `node scripts/build-silero-addon.mjs` downloads
    the Node headers + official ONNX Runtime C++ SDK (pinned v1.22.0 by
    default) into `native/silero-vad/.cache`, compiles
    `native/silero-vad/build/silero_addon.node` and stages the matching
    `onnxruntime.dll` / `libonnxruntime.dylib` / `libonnxruntime.so` next to
    it. `pnpm build` runs `scripts/copy-silero-addon.js` to put the addon in
    `dist/native/silero-vad`; desktop `bundle-deps.cjs` copies and verifies
    it (manifest platform/arch + runtime library) under
    `server-dist/native/silero-vad`, so installer users never need a compiler.
  - There is no WASM fallback. If a host has no native addon, the runner can
    use the optional `onnxruntime-node` native package when installed;
    otherwise engine initialization fails with an explicit error.
  - `deploy-termux.sh` now treats the Termux native addon build as required.
  - CI (`ci.yml`) builds the Linux addon before running tests; tests cover the
    native engine, optional onnxruntime-node path, and missing-engine error.
- **Model:** `assets/voice/silero_vad_v6.onnx` (~2.3 MB, with `assets/voice/NOTICE.md`).
  Input is 512 samples at 16 kHz with the Silero 64-sample previous-frame
  context (`576` floats), state `[2,1,128]`, scalar `sr`.
- **Shared worker:** `src/voice/vad/worker.ts` loads ONE engine/session per
  process and creates only per-call hidden state, PCM leftover, context and
  detector state. The worker is prewarmed at startup when voice + server VAD
  are enabled; worker exit (including code 0), error and per-request timeouts
  reject pending requests, and the session degrades to the in-process engine
  (`inProcess` shared engine) instead of taking the call down.
- **Config (`config.yaml`):**
  ```yaml
  voice:
    uplinkMode: continuous # continuous | gated
    uplinkPrerollMs: 320
    vad:
      location: server # server | client
      provider: silero
      model: silero_vad_v6.onnx
      threshold: 0.5
      exitThreshold: 0.35
      minSpeechMs: 120
      endpointSilenceMs: 600
      prerollMs: 320
      bargeInThreshold: 0.65
      bargeInMinSpeechMs: 350
      maxSpeechMs: 60000
  ```
  `voice.vad.location` defaults to `client` in the schema so old configs stay
  inert; `config.yaml.example` documents both modes. When `vad.location: server`
  is selected, `uplinkMode: continuous` is required (server + gated fails config
  validation). `ready` now advertises
  `vadLocation`, `uplinkMode`, `ptt` and `isolation`; `speech.start`/`speech.end`
  are returned as authoritative server events (client hints are ignored in
  server mode).
- **Pre-roll & STT:** server keeps a ring of pre-roll PCM, starts an STT
  utterance on authoritative onset (flushing pre-roll), streams live frames to
  STT while the utterance/PTT is open, and commits the endpoint once. A client
  `speech.start`/`speech.end` can no longer create a duplicate turn in server
  mode.
- **Termux measurement** (native worker, 1.84 s clip + 1 s silence, 88 frames):
  backend `native`, avg **0.36 ms/frame**, worker RSS ~**105 MB**, onset at
  256 ms and endpoint at 2016 ms on the clip; total VAD processing ~76 ms.

### 2. Metrics, replay evaluation and real quiet/noise tests

- `src/voice/metrics.ts` collects counters (calls, VAD starts/ends, false
  starts, barge-ins, false barge-ins, PTT, retries/fallbacks, errors) and
  histograms (speech-end→ASR-final, final→turn, turn→first-text/audio/chunk,
  VAD inference, semantic wait) with P50/P95. Calls log structured
  `voice turn timing`, `voice call ended` (including VAD/isolation stats) and
  `voice metrics`; `GET /api/voice/metrics` exposes the process snapshot.
- Replay CLI: `pnpm exec tsx scripts/eval-voice-vad.ts --max-clips 3 [--out file]`
  measures normal, -20/-30/-40 dB quiet speech and a mixed background-human
  case, comparing Silero v6 and TEN VAD on local `*-user.wav` clips (no
  recordings leave the machine). Windows + Termux runs confirmed quiet speech
  is detected down to -40 dB and background human speech is detected by BOTH
  detectors (Silero cannot identify the target speaker; see isolation below).
  Example Windows results (clip 1): normal Silero speech ratio ~0.51 / mean
  prob ~0.53, quiet -30 dB ~0.41/0.44, quiet -40 dB ~0.36/0.37, background
  human ~0.52/0.52; TEN VAD was ~0.86 ms/frame on Windows and ~0.17–0.37 ms on
  Termux (Silero native ~0.27–0.32 ms/frame on Termux). On Termux, quiet
  -20/-30/-40 dB remained detectable (speech ratio ~0.19–0.22 vs 0.30 normal
  on the 1.7 s sample) while background human speech stayed ~0.30.
- **TEN VAD comparison:** `ten-vad-lib@1.0.0` (dev dependency) is loaded in
  Node by `scripts/eval-voice-vad.ts`; it is a useful lightweight comparison
  but Silero v6 native remains the production VAD. TEN's 7B turn detector was
  not installed (too heavy for Termux); its semantic-turn idea is approximated
  by the lightweight detector below.

### 3. Target-speaker isolation + push-to-talk fallback

- `voice.isolation` (schema/example; enabled + `provider: alkove`,
  `location: server` in the deployed configs) runs **Alkove Focus + Cue**
  (`alkove@0.6.4`, Apache-2.0) on the gateway BEFORE VAD and STT. Only the
  server implementation exists; `isolation.location: client` is rejected by
  config validation and `/api/voice/status` never advertises it (reports
  `off` instead). The vendored
  assets live under `assets/voice/alkove/` (focus/cue/timbre `.alk`, ~4.5 MB;
  `NOTICE`/`LICENSE` included), so production never calls Hugging Face. The
  WASM fallback is removed: the native addon is required. Termux builds the
  upstream Rust `alkove-node` crate on the device with
  `scripts/build-alkove-node.mjs` and stages `@alkove/node-android-arm64` for
  the SDK; desktop packages use the prebuilt `@alkove/node-<os>-<arch>`
  package via `scripts/ensure-alkove-native.mjs`. The loader reports
  `backend: native`; Termux staging and the desktop sidecar also prune the
  SDK's bundled `alkove-engine.wasm`, so a missing native addon fails with an
  explicit error instead of silently loading WebAssembly. If models fail to
  load, the call logs `isolation_unavailable` and proceeds with raw PCM.
- Isolation is push-based (`src/voice/isolation/alkove.ts`): raw PCM chunks go
  in, processed PCM16 chunks come out in order; `VoiceCallSession` feeds the
  isolated stream to both server VAD and STT and falls back to raw audio on
  stream failure. The degradation bound is 320 ms of model-output backlog
  (`isolation.options.backlogMs`, 80–1000): transient spikes (cold start,
  focus+print verification windows, CPU contention) are absorbed and the
  stream restarts itself (up to twice per session, emitting only ~1 frame raw
  during a restart); a model that is sustained slower than realtime (RTF > 1)
  still degrades at the bound to ordered raw passthrough
  (`degradeReason: backlog`). The former 80 ms bound was tighter than the
  engine's own lookahead plus scheduler jitter and degraded every
  focus+print session to raw, which is why isolation previously never
  actually isolated. `close()` is bounded to ~1 s before forwarding any
  remaining tail. Termux test on the same 1.84 s clip produced 47 output
  chunks with identical byte count in ~**331 ms** warm with the native addon
  (the pre-native WASM path took ~798 ms; Windows ~1.26 s including
  first-load) — usable for a single call but materially heavier than VAD, so
  it remains optional and PTT is the low-cost noisy-room fallback.
  `isolation.strength` defaults to **1** — Alkove's own default (full
  separation); the previous 0.5 default suppressed only half of the other
  voices. `isolation.whispers` defaults to **true** and forwards Alkove Focus's
  `focus.whispers`: a whisper of ≥0.5 s passes as raw microphone audio instead
  of being discarded as noise by Focus, until the user speaks aloud again.
  (`options.focus.whispers` still overrides the session setting.) Whispered
  speech is unvoiced and cannot match an enrolled normal Timbre print. While
  `isolation.whispers` is on and a whisper voiceprint is enrolled, any utterance
  whose pre-emphasized pitch-periodicity check confirms it is unvoiced is
  verified against the whisper-domain print regardless of microphone gain: a
  pure whisper is checked as one trimmed active-speech clip (internal pauses are
  kept, so they never split or cut it), and a non-owner / non-matching whisper
  is rejected. Only when no whisper print is enrolled does the gate fall back
  to the acoustic bypass that skips verification for quiet utterances (≤ −26
  dBFS RMS); louder unvoiced audio still goes through the normal gate. Alkove's
  `speech.whisper` diag is logged for diagnostics but is not required: it can
  lag or stay active across other voices. Loud or voiced distant speech stays
  gated and rejected as before.
  Feed granularity matters: ≥1-frame (32 ms) input packets keep the engine's
  lookahead inside the backlog bound.
- **Owner voiceprint (off by default):** `voice.isolation.voiceprint` enables
  owner-only transcription using Alkove's already-vendored `Timbre` model
  (`alkove-timbre-1.alk`, 0.8 MB — no extra download or sherpa model on Termux).
  The owner records 8 s in Settings → Integrations → Realtime Voice (or uploads
  a 16-bit PCM WAV); `POST /api/voice/voiceprint/enroll` decodes/resamples to
  16 kHz and stores only the `VoiceprintJSON` embedding in SQLite
  (`voiceprint_profiles`, migration v49); raw enrollment audio is never kept.
  `GET /api/voice/voiceprint` returns metadata only and `DELETE` clears it.
  A separate whisper-domain print can be enrolled with `?kind=whisper` (stored
  under `owner-whisper`, Settings shows a second recording card); active
  windows are verified against the whisper print first (then the normal print)
  without an absolute loudness ceiling, while silent windows (≤ −50 dBFS RMS)
  are skipped instead of being counted as owner mismatches. Quiet windows
  (≤ −32 dBFS RMS, which Bluetooth/ANC headsets routinely produce because
  their mic DSP attenuates speech by 10–25 dB) fall back from `balanced` to
  the model's own `lenient` threshold when `balanced` rejects them; loud
  windows never relax, and an explicit `lenient`/`strict` config is respected
  unchanged. Pure whisper utterances are verified as a single trimmed clip
  against the whisper print; a quiet pure whisper may fall back to the normal
  print at lenient (a headset mic response can resemble the enrollment device
  better than the whisper print), while loud pure whispers stay
  whisper-print-only. Only deployments without a whisper print keep the
  acoustic bypass. The late replay final also never flushes/truncates the
  next utterance's captured audio. This keeps a mixed utterance's owner spans
  and cuts an interloper's normal speech without losing quiet headset speech,
  high-gain microphone whispers or trailing pauses.
  When enabled with a profile, `VoiceCallSession` passes the print through
  `focus.voiceprint` so Alkove Focus keeps that voice instead of the nearest/
  loudest, and a fallback gate (`voice.isolation.voiceprintVerify`, level
  `voiceprintVerifyLevel`) verifies utterances before committing STT (this
  also covers Focus falling back to raw PCM when overloaded or unavailable).
  The gate is **window-level** (`src/voice/voiceprint/window-gate.ts`,
  `voice.isolation.voiceprintVerifyWindowMs`, default 1000 ms; 0 = whole
  utterance): short windows are verified in parallel against the enrolled
  print, and a mixed utterance (owner + interloper) keeps only the
  verified-owner spans — the in-flight STT utterance is cancelled and only
  the owner spans are replayed as a fresh utterance (`voiceprintReplays`
  metric; replay is faster than realtime, so the added latency is one STT
  decode). Only an utterance with **no** matching window is dropped whole
  (`cancelUtterance()`, `voiceprint_rejected`); window kept/cut counts are
  `voiceprintWindowsKept`/`voiceprintWindowsCut`. A print embedded by a
  different Timbre model version fails loudly now ("re-enroll the owner
  voice") instead of silently running Focus without a print. Model errors
  fail open (the user's speech is never dropped by a harness fault).
- **Diarization-anchored gate windows (optional):**
  `voice.isolation.diarize.{enabled,baseUrl,timeoutMs,numSpeakers}` posts each
  gated utterance to the sherpa-voice sidecar's `POST /diarize` and anchors
  the gate windows at speaker-change boundaries instead of a fixed grid (each
  span is still verified with Timbre — cluster labels cannot name the owner).
  The sidecar endpoint (`native/sherpa-voice/sherpa-voice-sidecar.c`) runs
  sherpa-onnx offline speaker diarization (pyannote segmentation + speaker
  embedding + fast clustering) when `SHERPA_DIAR_SEGMENTATION_DIR` (dir with
  `model.onnx`) and `SHERPA_DIAR_EMBEDDING` (path to the embedding `.onnx`)
  are set; `/health` reports `"diarize":true` and requests fail fast
  otherwise, so the gate falls back to the fixed grid. Models (Termux):
  `sherpa-onnx-pyannote-segmentation-3-0` +
  `3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx` under
  `$SHERPA_HOME/models-dl/`. Evaluate the whole stack on local recordings with
  `pnpm exec tsx scripts/eval-voice-isolation.ts` (scenarios: owner-only,
  alternating, overlap; variants: strength × print; reports ground-truth
  retention/leakage, `--dump` writes WAVs for listening).
- **PTT:** server protocol accepts `ptt.start`/`ptt.end`; the UI adds a
  hold-to-talk toggle and accessible hold button (pointer/touch + Space/Enter).
  While held, PTT is authoritative (not gated by local VAD/state), streams
  pre-roll + live frames, barges in if speaking, and finalizes on release;
  VAD transitions are ignored while PTT is held and the detector resets after
  release. It works in both server and client VAD modes. Muting abandons an
  in-flight utterance without emitting a final.

### 4. Semantic endpoint / interruption policy

- `src/voice/turn-detector.ts` implements a deterministic lightweight policy
  (no extra model/remote call): incomplete trailing connectors/trailing
  punctuation/short fragments delay the STT endpoint up to
  `turnDetection.maxEndpointSilenceMs` (default 1500 ms) while allowing new
  speech to cancel the wait; terminal punctuation/question particles and
  control commands finalize immediately. Pure backchannels (`嗯`, `好的`, `ok`,
  ...) are never accepted as barge-ins; server VAD uses stricter
  `bargeInThreshold`/`bargeInMinSpeechMs` (350 ms) while speaking; a
  backchannel final arriving within `falseInterruptionTimeoutMs` of a barge-in
  is ignored as `falseBargeIns` instead of steering/starting a turn; explicit
  stop commands still abort. Changing a turn's connection while waiting
  preserves the open utterance.
- Config: `voice.turnDetection.{semantic, maxEndpointSilenceMs,
minSpeechChars, minSpeechWords, interruptionMinDurationMs,
interruptionMinChars, falseInterruptionTimeoutMs, adaptiveInterruption}`;
  defaults are enabled (`adaptiveInterruption` schema default false, opt-in in
  production).

### 5. Latency and reliability

- **Runtime warm-up:** `AgentService.prewarm()` runs on `call.start` when
  `voice.latency.prewarmRuntime` is true: waits bounded MCP ready, loads cold
  history/compression seed (no user row, no turn) and builds the runtime;
  `execute()` awaits an in-flight prewarm and reuses the warmed history/tools.
- **ASR partial prefetch + speculative turn:** each stable ASR partial
  (≥5 chars, 400 ms throttle) calls `AgentService.prefetch()` to warm the same
  grouped memory-recall cache the turn's transform reads (config:
  `voice.latency.prefetchOnPartial`). Separately, a partial whose normalized
  text stays identical over `speculativeDebounceMs` (default 500 ms) and
  reaches `speculativeMinChars` (default 5) starts a speculative Agent turn
  via `src/voice/speculative-turn.ts`; events/TTS are buffered until the ASR
  final. Equivalent finals (punctuation/whitespace/particle/numeral trivial
  variants) adopt and flush once; materially changed, empty, control,
  stop/backchannel finals discard/abort the speculative turn and clean up its
  provisional `speculative` user row/hub events before routing normally.
  Config: `voice.latency.speculativeTurn` (default false). **Opt-in risk:** a
  speculative turn executes real Agent tools before the ASR final is known;
  discarding it rolls back provisional message rows/runtime context, not
  external side effects (file/shell/network/MCP/computer-use/tool effects).
  Enable only for trusted, read-safe workloads. For `sherpa-local`, the adapter
  re-emits an unchanged partial on every tick (a heartbeat; the session dedupes
  `asr.partial` frames and the `asrPartials` counter, but feeds the stability
  window). Measured on the Termux device with `prefix` at 400 ms and 500 ms
  debounce, this starts a speculative turn after only ~7 stable chars about 2 s
  into a 7 s utterance, then discards it ~5 s later (`reason: changed`): local
  prefix stability means "no new chars decoded in two ticks", not "the user
  finished", so speculative turns stay off for the local stack.
- **Filler prewarm:** on `call.start` the session synthesizes one cached clip
  per enabled filler key (thinking, tool_search/tool_shell/tool_screen/
  tool_generic, progress, retry) with the call's effective TTS voice
  (`call.start.voice` or `voice.tts.voice`), so the first filler of each
  category avoids a TTS handshake; failures fall back to live synthesis. The
  cache is call-scoped and refreshed on the next call, so a changed speaker
  applies automatically without stale clips. Config:
  `voice.latency.prewarmFillers`.
- **Provider fallback/retry:** `src/voice/provider-fallback.ts` wraps streaming
  STT (open retry once → optional `sttFallback`; runtime error reconnects once
  with a bounded replay queue, buffers audio while reopening) and TTS (retry
  once before first audio → optional `ttsFallback`; replays recorded clauses;
  never repeats already-yielded audio after a mid-stream error). Metrics count
  `asrRetries`/`asrFallbacks`/`ttsRetries`/`ttsFallbacks`.
- **Admission limits:** `src/voice/rate-limit.ts` enforces per-IP connection
  attempt windows, per-IP accepted-call windows and `maxConcurrentCalls`
  before `/ws/voice` upgrade/open; rejects with protocol error frame +
  close code 4429/4503 (HTTP 429/503 for non-WebSocket callers). Config:
  `voice.rateLimit.*`. Behind a reverse proxy (Tailscale serve / Cloudflare
  Tunnel / local nginx) the client IP is resolved from the left-most valid
  `X-Forwarded-For` entry (matching the Fastify `trustProxy: true` server
  semantics), but only when the socket peer is a trusted local reverse proxy
  (loopback — tailscale serve / cloudflared / local nginx run on the same
  device); direct public, tailnet or LAN peers cannot spoof their rate-limit
  bucket. IPv4-mapped IPv6 addresses (`::ffff:…`) are normalized. The limiter
  prunes fully expired windows before evicting anything at
  `MAX_RATE_LIMIT_IPS` and evicts the least-recently-seen key rather than
  insertion-order (FIFO), so spoofed-IP churn cannot reset active clients'
  counters easily.

### 6. Safari / iPhone PWA lifecycle

- Server VAD removes the client WASM/model burden, but iOS WebAudio/WebSocket
  limits remain. The hook now listens for `AudioContext` `statechange`
  (`interrupted`/`suspended`), exposes `audioInterrupted` + `resumeAudio()`,
  listens for `visibilitychange` (foreground warning; auto-resume/wake-lock on
  return), requests a Screen Wake Lock best-effort, releases it on teardown,
  tracks uploaded bytes, and treats unexpected socket close as recoverable
  `connection_lost` with a **Reconnect** action (`reconnect()`); `pagehide`/
  `beforeunload` still tear down and send `call.end`. UI surfaces warn that
  the page must stay foreground; iOS lock/background does not promise a live
  call. Real-device iPhone testing remains an operator step over HTTPS/WSS
  (Tailscale/Cloudflare); the build is deployed for that test.

### 7. Item 8 evaluation (S2S / LiveKit / transport replacement)

Provider fallback + per-IP/global limits above complete the reliability item.
S2S dual-brain mode and LiveKit/Pipecat/WebRTC/SIP transport replacement were
re-evaluated against the project constraints and remain **intentionally
deferred**: the cascade path now has server VAD, isolation, PTT, semantic
endpoints, warmup/prefetch and fallback on a single WebSocket PCM transport;
adding S2S needs a provider capability spike (tool calling/cancel/async tool
result support) and a separate adapter, and LiveKit/Pipecat brings an extra
service that only pays off for public weak-mobile/telephony/large-room needs.
Revisit when production metrics show the cascade ceiling is the bottleneck.

### 8. Deployment and verification

- **Termux:** `scripts/deploy-termux.sh` now runs
  `pkg install -y onnxruntime` and `scripts/build-silero-addon.sh` before the
  TypeScript build (native addon built at
  `native/silero-vad/build/silero_addon.node`; the deployment fails if the
  native addon cannot be built — there is no WASM fallback). It also runs
  `node scripts/build-alkove-node.mjs` (installing Termux `rust` if needed,
  compiling `alkove-node` from the pinned upstream tag into
  `native/alkove-node/build/@alkove/node-android-arm64` and staging it beside
  the installed `alkove` SDK and pruning `alkove/dist/alkove-engine.wasm`; an
  existing build whose manifest/hash match and which loads under the current
  Node is reused without recompiling, and only the runtime copy is refreshed)
  and verifies the compiled loader selects the native backend with
  `node scripts/verify-alkove-native.mjs`. Deployed config sets
  `vad.location: server`,
  `uplinkMode: continuous`, `isolation.enabled: true (alkove, server)`,
  semantic/PWA/prewarm/fallback/rate-limit defaults. Verified after deploy:
  `/api/health` OK, `/api/voice/status` reports server/continuous/PTT/isolation,
  native worker test detects speech start/end with 0 native frames errors.
- **Windows / macOS / Linux:** `desktop-release.yml` builds the native Silero
  addon on each matrix runner before `pnpm build`, verifies that the compiled
  addon loads and runs one frame (`Verify native Silero VAD addon`), and
  `bundle-deps.cjs` refuses to package a sidecar without the target platform's
  addon + ONNX Runtime library. Local desktop builds (`desktop/scripts/build.ps1`)
  run the same addon build before packaging. Users of the released installers
  do not need a compiler; developer `pnpm dev` can build the host addon once
  with `node scripts/build-silero-addon.mjs`; without it voice VAD fails with
  an explicit error (no WASM fallback).
  Alkove Focus/voiceprint uses the SDK's prebuilt `@alkove/node-<os>-<arch>`
  package on desktop and the locally built `@alkove/node-android-arm64` package
  on Termux; there is no WASM fallback. `desktop/scripts/bundle-deps.cjs` runs
  `scripts/ensure-alkove-native.mjs` for the target platform, copies only that
  prebuilt package into the sidecar `node_modules` (reusing pnpm's copy or
  downloading the pinned tarball when absent), verifies `alkove.node`, and
  prunes `alkove/dist/alkove-engine.wasm` from the sidecar; the build fails if
  the target native package is missing. No compilation or npm install is
  needed on user desktop machines.
  The Tauri shell's WebView media allowlist
  (`desktop/src-tauri/src/media_permission.rs`) grants microphone/camera only
  to the configured sidecar origin (`http://127.0.0.1:{server_port}` /
  `http://localhost:{server_port}`) and the configured remote gateway origin in
  remote mode; there is no wildcard loopback-port allowance, so control API /
  chooser / updater / splash origins and unrelated localhost services are
  denied media capture.
- Commands: `pnpm exec vitest run tests/voice` (195+ server/voice tests incl.
  server VAD, PTT, semantic detector, fallback, rate limit, metrics, native
  worker, Alkove isolation), `pnpm -C ui exec vitest run src/lib/voice
src/components/voice`, `pnpm typecheck`, `pnpm typecheck:tests`, `pnpm lint`
  and `pnpm format:check`.

Framework references: LiveKit Agents turn detection/tuning and noise & echo
cancellation docs (`docs.livekit.io/agents/logic/turns/`,
`docs.livekit.io/transport/media/noise-cancellation`), Pipecat speech input /
turn detection and audio filters (`docs.pipecat.ai/pipecat/learn/speech-input`,
`docs.pipecat.ai/api-reference/server/services/audio-filters`), Alkove
(`github.com/alkove-ai/alkove`, `alkove.ai/docs`), and TEN VAD / TEN Turn
Detection (`github.com/TEN-framework/ten-vad`,
`github.com/TEN-framework/ten-turn-detection`).

### 9. Local stack (Termux sidecar) measurement — inputs for the streaming decision

The on-device stack: `sherpa-local` STT takes its authoritative final from
SenseVoice (`POST /stt`) and can optionally emit partials (`stt.partialMode`):
`none` (default), `prefix` (re-decode the growing buffer every
`prefixPartialIntervalMs`, default 600 ms, capped at `prefixMaxAudioMs`), or
`stream` (PCM deltas to the sidecar's online zipformer at `/stt/stream` every
`streamPartialIntervalMs`, with `finalFrom: sensevoice` two-pass or
`finalFrom: stream`). `sherpa-local` TTS streams PCM chunks per clause over
chunked HTTP (`deliveryProfile: 'burst'`). The sidecar has separate TTS, ASR and
streaming-recognizer mutexes (an ASR decode no longer waits behind a TTS clause)
and per-engine threads (`SHERPA_TTS_THREADS`, `SHERPA_ASR_THREADS`,
`SHERPA_STREAM_THREADS`, `SHERPA_STREAM_DIR`). Phone CPU and memory are the
binding constraint, so measure before/after changes:

```bash
pnpm exec tsx scripts/eval-voice-local-stack.ts \
  --sidecar http://127.0.0.1:8788 --gateway http://127.0.0.1:9191 \
  --rounds 3 --max-clips 3 --out ~/voice-bench/local-stack.json
```

What it reports (timings, byte counts and character counts only — never audio or
transcripts):

- `environment`: CPU count, `/proc/meminfo` headroom, loadavg, sidecar RSS and
  peak (VmHWM), idle CPU %, optional gateway RSS (`--gateway-pid`) and
  `ticksPerSecond` (CLK_TCK, default 100). `/proc` metrics are omitted on Windows.
- `tts`: per clause (2/5/8/14/24 chars) first-chunk latency, total, audio
  duration, RTF, chunk count and max chunk gap (burstiness), sidecar CPU and RSS.
- `asr`: SenseVoice decode latency/RTF at 0.5/1/2/4/8 s utterances.
- `pseudoPartial`: cost of SenseVoice "fake streaming" (re-decoding growing
  prefixes at 400 ms / 600 ms); `loadFactor > 1` means more than realtime CPU.
- `contention`: an ASR request fired while a TTS clause is synthesizing —
  measures the residual CPU contention (before the mutex split this was a ~25×
  serialization; now ~2–3× under a 3-thread TTS).
- `gateway`: `GET /api/voice/status` plus `/api/voice/metrics` histograms
  (`speechEndToAsrFinalMs`, `asrFinalToTurnStartMs`, `turnStartToFirstTextMs`,
  `turnStartToFirstAnswerChunkMs`, `speechEndToFirstAnswerChunkMs`).
- `signals`: heuristic flags using the thresholds in the script
  (`memoryHeadroomOk` ≥ 512 MB free, `tts/asrHeadroomOk` RTF ≤ 0.5,
  `mutexContention` ratio ≥ 1.5, `pseudoStreamAffordable` loadFactor ≤ 1).

`scripts/eval-voice-asr-stream.ts` compares the partial strategies on the same
recorded speech at real-time pace (`full`, `prefix`, `stream`, `stream-final`):
first-partial latency, partial update count, endpoint→final latency, device CPU
time/load factor, RSS and character-error rate against the SenseVoice final:

```bash
pnpm exec tsx scripts/eval-voice-asr-stream.ts --max-clips 3 --out /tmp/asr-stream.json
```

Measured on the SM8350 Termux device (2026-12): TTS RTF ≈ 0.67 with 4 threads
(~390 % CPU), ≈ 0.74 with 3 threads (~293 % CPU); SenseVoice decode RTF
0.04–0.15 with 4 threads (~320–360 % CPU during decode; `full` 6 s final 299 ms
vs 411 ms with 2 threads); sidecar RSS ≈ 566 MB with the 14 M streaming model
loaded (+38 MB; climbs to ~690 MB after repeated benchmark sessions).
Splitting the mutex cut ASR-under-TTS from 2586 ms to ~296 ms (TTS 3 threads +
ASR 4 threads; baseline 118 ms, ratio ~2.5–2.6×; TTS 3 + ASR 2 measured 323–346 ms
under TTS with delta 170–205 ms). Partial strategies: `prefix` gives the best
partial text (last-partial CER ≈ 0.14 vs final with ASR 4), `stream` two-pass
is lighter (~0.44 loadFactor) but coarser (CER ≈ 0.20); `stream-final` finalizes
in ~30 ms but its own final is ~17 % CER away from SenseVoice, so SenseVoice
stays the authoritative final. Per-engine threads: TTS 3, ASR 4, stream 2.
`prefix` cadence: at 400 ms first partial ≈ 0.5 s, 13 updates, final ≈ 261 ms,
CPU loadFactor 1.47; at 600 ms first partial ≈ 0.71 s, 9 updates, final ≈
269 ms, loadFactor 1.01 (end-to-end `speechEnd→asrFinal` ≈ 410–450 ms).
Speculative turns with the 400 ms heartbeat fire prematurely and discard (see
§6), so `latency.speculativeTurn` stays false. `output.firstClauseMaxChars`
shortens the first TTS clause (measured 2 chars first-audio 0.4 s vs 13 chars
1.5 s).

`scripts/voice-call-sim.ts` drives real `/ws/voice` calls with recorded PCM so
end-to-end histograms can be collected without a human speaker: it creates a
throwaway WebUI session (deleted afterwards unless `--keep-session`), streams a
compacted speech clip in real time plus trailing silence, waits for the reply
and hangs up; only timings and character counts are recorded.

```bash
WEBUI_TOKEN=... pnpm exec tsx scripts/voice-call-sim.ts --calls 3 --out /tmp/call-sim.json
```

## Tests

```bash
pnpm exec vitest run tests/voice          # server/voice pipeline, VAD, PTT, isolation, fallback, rate limit
pnpm -C ui exec vitest run src/lib/voice src/components/voice  # frontend protocol/hook/audio/UI
pnpm typecheck
pnpm typecheck:tests
pnpm lint
pnpm format:check

# Replay evaluation (uses local recordings; override --clips for any WAV dir)
pnpm exec tsx scripts/eval-voice-vad.ts --max-clips 3 --out /tmp/vad-eval.json

# Local stack benchmark (Termux sidecar engines + live gateway voice metrics)
pnpm exec tsx scripts/eval-voice-local-stack.ts --max-clips 3 --out /tmp/local-stack.json

# Local ASR partial-strategy comparison (full / prefix / stream / stream-final)
pnpm exec tsx scripts/eval-voice-asr-stream.ts --max-clips 3 --out /tmp/asr-stream.json

# Voiceprint embedding/verify latency + same/cross-clip scores (local only)
pnpm exec tsx scripts/eval-voice-voiceprint.ts --clips ~/voice-samples --max-clips 3 --out /tmp/voiceprint.json
```

Manual E2E needs a real provider key and a browser with HTTPS/localhost:
start a call, speak a question, barge in during a long answer, exercise a tool
call (filler + silent progress), hang up and verify the chat history. The voice
call logs per-turn `voice turn timing` and the final `voice call ended`
JSON summaries for latency tuning; see `MyDocs/REALTIME_VOICE_DIALOGUE_PLAN.md` for the full
design and configuration defaults.

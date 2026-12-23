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
  connection opens lazily only after a provider error or cancel.
- The `qwen` TTS adapter uses `mode: "commit"`, sends one
  `input_text_buffer.append` + `input_text_buffer.commit` per text clause, and
  streams `response.audio.delta` base64 PCM into the existing TTS queue until
  `session.finish` → `session.finished`. `voice` is required by Qwen TTS;
  `languageType` maps to `language_type` (`Auto` by default).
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
(reload the WebUI page to refresh the voice button visibility). With no
`voice:` section the subsystem is inert: no provider connection is created and
`/ws/voice` refuses upgrades.

### Two-layer timeouts for realtime speech-to-speech providers

Realtime speech-to-speech APIs (OpenAI Realtime, Gemini Live, Doubao realtime,
…) keep one long-lived provider session per call and synthesize a response
turn internally. The provider-neutral `RealtimeTimeoutGuard`
(`src/voice/realtime/timeouts.ts`) implements the usual two timeout layers and
is safe to wire into every such adapter:

- **Session layer (outer):** `connectMs` bounds WebSocket open + session ready;
  `idleMs` closes a connected session after no user/provider activity (reset
  with `touchActivity()`); `maxSessionMs` is a hard cap that activity never
  resets (provider session limits / runaway cost).
- **Response layer (inner):** `firstResponseMs` bounds the wait from
  `startResponse(turnId)` to the first audio delta (`markFirstAudio()`); if it
  fires, cancel the provider response and recover. `responseMs` bounds the
  entire response turn even if audio chunks keep arriving; `cancelResponse()` /
  `endResponse()` clear both. Stale turn ids are ignored.

Defaults live in `voice.realtimeTimeouts` (connectMs 10s, idleMs 120s,
maxSessionMs 30min, firstResponseMs 8s, responseMs 30s; `0` or explicit
`undefined` disables a timer). The guard itself never touches the socket: the
adapter maps its callbacks to `close()` / `response.cancel` and logs or reports
the timeout reason. The cascade session keeps its own equivalent call-level
watchdogs (`start_timeout`, `idleTimeoutSec`, `maxCallSeconds`,
provider open/finish timeouts and the new deferred `audio.start`).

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
- **Local VAD-gated uplink.** The browser keeps only a short pre-roll ring of
  16k PCM frames (`voice.uplinkPrerollMs`, default 320 ms) and uploads
  **nothing during silence**. When local VAD reports speech onset it sends
  `speech.start`, then the pre-roll plus live speech frames, and stops on
  `speech.end`; the Agent still runs exactly one turn per ASR final. The
  pre-roll is kept locally while the agent is playing audio / server state is
  still `speaking`. On barge-in the client sends `barge_in` + `speech.start`
  immediately (in that order) and flushes the pre-roll plus live frames without
  waiting for the server's `listening` state, so the first part of an
  interrupting utterance is not dropped; this also keeps the gateway's capture
  pre-roll + archive clip continuous without billing silent audio. Set
  `uplinkPrerollMs: 0` to disable it.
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
  `GET /api/voice/audio?sessionId=&turnId=&role=` route serves them (with byte
  ranges and token-in-query for `<audio>`). Partial ASR, filler audio, captions
  and tool narration are never stored; no new table or schema migration was
  added (clips are cleaned up when the session is deleted).
- **Transport.** The browser talks only to the gateway's own `/ws/voice`
  WebSocket (token auth via query, one call per session, 256 KiB payload cap,
  binary PCM frames); provider secrets stay server-side. WebRTC/LiveKit/Pipecat
  are intentionally not part of this MVP.

### Latency and audio quality tuning

- **Voice model / thinking**: `voice.voiceModelRef` selects an optional
  voice-only chat model without changing typed chat; an explicit
  `voice.reasoningLevel` (`off | minimal | low | medium | high | xhigh | max |
auto`) becomes the thinking policy for spoken turns (it wins over a session
  pin). A fast flash model with `low` thinking gives a much shorter first-token
  latency than a slow reasoning model.
- **Endpointing**: `voice.endpointSilenceMs` (client VAD trailing silence before
  `speech.end`, default 500, tuned example 400) trades endpoint latency against
  cutting off a speaker who pauses mid-sentence. `voice.minSpeechMs` (onset
  confirmation before `speech.start`, default 200) filters short clicks; for
  faster turn-taking use 120–150 ms. `voice.uplinkPrerollMs` (default 320 ms)
  is the local pre-roll uploaded when an utterance starts; silence before/after
  is not uploaded. STT finalization after `speech.end` adds the remaining ASR
  time. With the Qwen realtime provider this is typically 130–300 ms, while the
  dominant perceived delay is usually the chat model's first token (1.8–3.5 s)
  plus TTS first chunk (0.3–0.8 s); enable `filler.kinds.thinking` and/or a
  faster `voiceModelRef` if that gap feels long.
- **Fillers**: `voice.output.filler.firstDelayMs` (default 500) controls when a
  short "hold on" clip starts while the Agent is still thinking. Right after
  `ready`, the server pre-synthesizes the first thinking filler in the
  background and caches its PCM for the call (skipped when `kinds.thinking` is
  false), so the first filler sound starts without paying another TTS WebSocket
  handshake/synthesis; `TtsQueue` streams cached PCM directly and still
  serializes it with answer audio. Per-type switches live under
  `voice.output.filler.kinds` (`thinking`, `tool`, `progress`, `retry`, all
  default `true`); set `thinking: false` to keep tool/progress fillers while
  removing "嗯，我想一下".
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
  so pino/Fastify loggers expose the fields.

## Tests

```bash
pnpm exec vitest run tests/voice          # voice pipeline + gateway/server
pnpm -C ui exec vitest run src/lib/voice  # pure frontend audio/protocol/VAD
pnpm typecheck
pnpm lint
```

Manual E2E needs a real provider key and a browser with HTTPS/localhost:
start a call, speak a question, barge in during a long answer, exercise a tool
call (filler + silent progress), hang up and verify the chat history. The voice
call logs per-turn `voice turn timing` and the final `voice call ended`
JSON summaries for latency tuning; see `MyDocs/REALTIME_VOICE_DIALOGUE_PLAN.md` for the full
design and configuration defaults.

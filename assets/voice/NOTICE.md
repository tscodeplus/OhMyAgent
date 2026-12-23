# Voice model assets

## `silero_vad_v6.onnx`

- Source: Silero VAD v6 ONNX model, redistributed in
  [`@ricky0123/vad-web@0.0.31`](https://www.npmjs.com/package/@ricky0123/vad-web)
  (`dist/silero_vad_v6.onnx`), which is ISC-licensed; the Silero VAD model and
  code are published under the MIT license by the Silero team
  (<https://github.com/snakers4/silero-vad>).
- SHA-256: `1a153a22f4509e292a94e67d6f9b85e8deb25b4988682b7e174c65279d8788e3`
- Used by `src/voice/vad/` for server-side speech activity detection. Keep this
  notice (and the upstream license terms) when packaging or redistributing.

## `alkove-*.alk` and `alkove-engine.wasm`

- Source: [Alkove](https://github.com/alkove-ai/alkove) v0.6.4 (Apache-2.0),
  models pinned by that release on Hugging Face `alkove-ai`:
  - `alkove-focus-1.alk` (rev `bb6db3ecd63f322565c1b625635c762b1a5797cd`, sha256 `25028c1f…`)
  - `alkove-cue-1.alk` (rev `0b404bbf29f3480ad7539de8bcbf36ea4b89a5b5`, sha256 `b5b7b3e2…`)
  - `alkove-timbre-1.alk` (rev `c4770d4575c7e37306708351b18b39fb211b2c14`, sha256 `fc94dfff…`)
  - `alkove-engine.wasm` from the `alkove@0.6.4` npm package.
- See `alkove/LICENSE` and `alkove/NOTICE` in this directory for the upstream
  Apache-2.0 terms. Used optionally as target-speaker isolation before VAD/STT
  (`voice.isolation.provider: alkove`, `location: server`); missing/failed
  models cleanly fall back to raw PCM.

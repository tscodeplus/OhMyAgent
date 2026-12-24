#!/data/data/com.termux/files/usr/bin/bash
# Build the sherpa-voice sidecar on Termux against the sherpa-onnx prebuilt.
# The running service is ~/voice-bench/bin/sherpa-voice-sidecar under runit
# (see sherpa-voice.run); after a rebuild, `sv restart sherpa-voice`.
#
# Usage (on the device, from the deployed repo root ~/.ohmyagent):
#   bash native/sherpa-voice/build-termux.sh
set -euo pipefail

export PREFIX="${PREFIX:-/data/data/com.termux/files/usr}"
HOME_DIR="${HOME:-/data/data/com.termux/files/home}"
B="$HOME_DIR/voice-bench"
V1="$B/lib/sherpa-v1/sherpa-onnx-v1.13.8-android-aarch64-termux-shared"
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/sherpa-voice-sidecar.c"
OUT="$B/bin/sherpa-voice-sidecar"

if [ ! -f "$V1/include/sherpa-onnx/c-api/c-api.h" ]; then
  echo "missing sherpa-onnx headers under $V1" >&2
  exit 1
fi

mkdir -p "$B/bin"
clang -O2 -Wno-deprecated-declarations -I"$V1/include" "$SRC" -o "$OUT" \
  -L"$V1/lib" -lsherpa-onnx-c-api \
  -Wl,-rpath,"$V1/lib" -Wl,-rpath-link,"$V1/lib" -Wl,-rpath-link,"$B/shim" \
  -Wl,--allow-shlib-undefined

echo "built $OUT"

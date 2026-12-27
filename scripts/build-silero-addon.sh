#!/usr/bin/env bash
# Build the Termux native ONNX Runtime C++ addon used by the shared Silero VAD
# worker. Requires: pkg install clang onnxruntime (headers + libonnxruntime.so).
# Windows/macOS/Linux use scripts/build-silero-addon.mjs instead (downloads the
# official ONNX Runtime SDK and stages the runtime library next to the addon).
#
# The build is incremental: a stamp records the source, this script, the Node
# ABI, the ONNX Runtime headers/library fingerprint and the compiler. When all
# of them are unchanged and the .node artifact already exists, the compile is
# skipped. Pass --force to rebuild unconditionally.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="$ROOT/native/silero-vad/silero_addon.cpp"
OUT_DIR="$ROOT/native/silero-vad/build"
OUT="$OUT_DIR/silero_addon.node"
STAMP="$OUT_DIR/.build-stamp"
PREFIX="${PREFIX:-/data/data/com.termux/files/usr}"
CXX="${CXX:-clang++}"
FORCE=false

for arg in "$@"; do
  case "$arg" in
    --force|-f) FORCE=true ;;
    *) echo "[silero-addon] unknown option: $arg" >&2; exit 2 ;;
  esac
done

if [ ! -f "$PREFIX/include/onnxruntime/onnxruntime_cxx_api.h" ]; then
  echo "[silero-addon] missing $PREFIX/include/onnxruntime/onnxruntime_cxx_api.h" >&2
  echo "[silero-addon] install with: pkg install clang onnxruntime" >&2
  exit 1
fi
if [ ! -f "$PREFIX/include/node/node_api.h" ]; then
  echo "[silero-addon] missing $PREFIX/include/node/node_api.h" >&2
  exit 1
fi

hash_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    cksum "$1" | awk '{print $1 ":" $2}'
  fi
}

NODE_ABI="$(node -p "process.versions.modules" 2>/dev/null || echo unknown)"
HEADER="$PREFIX/include/onnxruntime/onnxruntime_cxx_api.h"
LIB_PATH="$(readlink -f "$PREFIX/lib/libonnxruntime.so" 2>/dev/null || echo "$PREFIX/lib/libonnxruntime.so")"
LIB_FINGERPRINT="$(stat -c '%s:%Y' "$LIB_PATH" 2>/dev/null || echo missing)"
STAMP_VALUE="v1 prefix=$PREFIX src=$(hash_file "$SRC") script=$(hash_file "${BASH_SOURCE[0]}") abi=$NODE_ABI header=$(hash_file "$HEADER") lib=$LIB_PATH:$LIB_FINGERPRINT cxx=$CXX"

if [ "$FORCE" != true ] && [ -s "$OUT" ] && [ -f "$STAMP" ] && [ "$(cat "$STAMP")" = "$STAMP_VALUE" ]; then
  echo "[silero-addon] up to date — skipping build: $OUT"
  exit 0
fi

mkdir -p "$OUT_DIR"
TMP_OUT="$OUT.tmp.$$"
TMP_STAMP="$STAMP.tmp.$$"
trap 'rm -f "$TMP_OUT" "$TMP_STAMP"' EXIT
"$CXX" -shared -fPIC -std=c++17 -O2 \
  -DNODE_GYP_MODULE_NAME=silero_addon \
  -I"$PREFIX/include" \
  -I"$PREFIX/include/node" \
  -I"$PREFIX/include/onnxruntime" \
  "$SRC" \
  -L"$PREFIX/lib" -lonnxruntime \
  -Wl,-rpath,"$PREFIX/lib" \
  -o "$TMP_OUT"
chmod 755 "$TMP_OUT"
mv -f "$TMP_OUT" "$OUT"
printf '%s\n' "$STAMP_VALUE" > "$TMP_STAMP"
mv -f "$TMP_STAMP" "$STAMP"
trap - EXIT
echo "[silero-addon] built $OUT"

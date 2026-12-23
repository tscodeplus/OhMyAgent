#!/usr/bin/env bash
# Build the Termux native ONNX Runtime C++ addon used by the shared Silero VAD
# worker. Requires: pkg install clang onnxruntime (headers + libonnxruntime.so).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="$ROOT/native/silero-vad/silero_addon.cpp"
OUT_DIR="$ROOT/native/silero-vad/build"
OUT="$OUT_DIR/silero_addon.node"
PREFIX="${PREFIX:-/data/data/com.termux/files/usr}"
CXX="${CXX:-clang++}"

if [ ! -f "$PREFIX/include/onnxruntime/onnxruntime_cxx_api.h" ]; then
  echo "[silero-addon] missing $PREFIX/include/onnxruntime/onnxruntime_cxx_api.h" >&2
  echo "[silero-addon] install with: pkg install clang onnxruntime" >&2
  exit 1
fi
if [ ! -f "$PREFIX/include/node/node_api.h" ]; then
  echo "[silero-addon] missing $PREFIX/include/node/node_api.h" >&2
  exit 1
fi

mkdir -p "$OUT_DIR"
"$CXX" -shared -fPIC -std=c++17 -O2 \
  -DNODE_GYP_MODULE_NAME=silero_addon \
  -I"$PREFIX/include" \
  -I"$PREFIX/include/node" \
  -I"$PREFIX/include/onnxruntime" \
  "$SRC" \
  -L"$PREFIX/lib" -lonnxruntime \
  -Wl,-rpath,"$PREFIX/lib" \
  -o "$OUT"
echo "[silero-addon] built $OUT"

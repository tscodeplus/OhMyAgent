#!/bin/bash
# Precompile the macOS AX helper into the desktop app bundle and re-seal the
# signature. Run on macOS after the Tauri build, before installing the app.
#
# NOTE: builds produced by `tauri build` (desktop/scripts/build.ps1 and the CI
# release workflow) already bundle the helper — tauri's beforeBuildCommand runs
# desktop/scripts/build-mac-ax-helper.mjs, so the helper is signed together
# with the app and notarization stays valid. This script is for an .app that
# was built without it; it re-seals the whole app afterwards (--deep), which
# invalidates an existing notarization ticket.
#
# The sidecar prefers Contents/Resources/ax/oma-ax-<hash> over compiling the
# embedded Swift source at runtime. A helper that ships inside the bundle and
# is signed together with the app is attributed to the app by TCC; a binary
# compiled into Application Support is its own TCC client, which is why AX
# calls from the desktop app were rejected with kAXErrorAPIDisabled.
#
# Usage: prepare-mac-ax-helper.sh <path/to/OhMyAgent.app> [codesign identity]
# The identity defaults to ad-hoc ("-"); pass e.g. "Developer ID Application:
# ..." to keep a real signature. Re-signing changes the cdhash, so macOS TCC
# permissions must be granted again afterwards.
set -euo pipefail

APP="${1:?usage: prepare-mac-ax-helper.sh <path/to/OhMyAgent.app> [codesign identity]}"
IDENTITY="${2:--}"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# Extract the exact Swift source and the bundled file name from the built
# sidecar code, so the helper name always matches what darwinAxPaths expects.
node - "$ROOT" "$TMP" <<'NODE'
const path = require('path');
const fs = require('fs');
const root = process.argv[2];
const tmp = process.argv[3];
const swift = require(path.join(root, 'dist/src/computer-use/ssh-actions-darwin.js'));
const { darwinAxPaths } = require(path.join(root, 'dist/src/computer-use/darwin-ax-client.js'));
const paths = darwinAxPaths(swift.SWIFT_AX_TOOL_SOURCE, undefined, 'BUNDLE_AX');
fs.writeFileSync(path.join(tmp, 'ax.swift'), swift.SWIFT_AX_TOOL_SOURCE);
fs.writeFileSync(path.join(tmp, 'ax.name'), path.basename(paths.bundled));
NODE

AX_DIR="$APP/Contents/Resources/ax"
NAME="$(cat "$TMP/ax.name")"
mkdir -p "$AX_DIR"
swiftc -O "$TMP/ax.swift" -o "$AX_DIR/$NAME"
codesign --force -s - "$AX_DIR/$NAME"
codesign --force --deep -s "$IDENTITY" "$APP"
echo "AX helper installed: $AX_DIR/$NAME"

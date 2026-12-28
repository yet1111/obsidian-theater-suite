#!/usr/bin/env bash
# Run Swift Testing suite cleanly under macOS Command Line Tools.
# Notes:
# 1. CLT ships TestingMacros under host/plugins/testing/libTestingMacros.dylib (not auto-loaded).
# 2. CLT MacOSX27.2.sdk declares @State as SwiftUIMacros.StateMacro without bundling SwiftUIMacros;
#    when full Xcode is absent and MacOSX26.5.sdk is present, prefer MacOSX26.5.sdk automatically.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PLUGIN="/Library/Developer/CommandLineTools/usr/lib/swift/host/plugins/testing/libTestingMacros.dylib"
CLT_SDK26="/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk"

if [[ ( -z "${SDKROOT:-}" || "$SDKROOT" == "/Library/Developer/CommandLineTools/SDKs/MacOSX.sdk" ) && "$(xcode-select -p 2>/dev/null || true)" == "/Library/Developer/CommandLineTools" && -d "$CLT_SDK26" ]]; then
  export SDKROOT="$CLT_SDK26"
fi

if [[ -f "$PLUGIN" ]]; then
  exec swift test --package-path "$ROOT" \
    -Xswiftc -load-plugin-library -Xswiftc "$PLUGIN" "$@"
else
  exec swift test --package-path "$ROOT" "$@"
fi

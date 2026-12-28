#!/usr/bin/env bash
# Build, bundle, ad-hoc sign, and optionally install pure-native 指尖剧场.app (macOS arm64)
set -euo pipefail

INSTALL_APP=0
if [[ "${1:-}" == "--install" ]]; then
  INSTALL_APP=1
elif [[ -n "${1:-}" ]]; then
  echo "Usage: $0 [--install]" >&2
  exit 2
fi

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CLT_SDK26="/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk"
if [[ ( -z "${SDKROOT:-}" || "$SDKROOT" == "/Library/Developer/CommandLineTools/SDKs/MacOSX.sdk" ) && "$(xcode-select -p 2>/dev/null || true)" == "/Library/Developer/CommandLineTools" && -d "$CLT_SDK26" ]]; then
  export SDKROOT="$CLT_SDK26"
fi
APP_NAME="指尖剧场"
BUNDLE_ID="com.ye.zhijiantheater.macos"
APP_VERSION="1.0.0"
BUILD_NUMBER="1"
DIST_DIR="$ROOT/dist"
APP_BUNDLE="$DIST_DIR/${APP_NAME}.app"
ICON_SRC="${ICON_SRC:-$ROOT/../gateway/icons/icon-512.png}"
if [[ ! -f "$ICON_SRC" ]]; then
  ICON_SRC="$HOME/Library/Application Support/AntigravityPhone/icons/icon-512.png"
fi

echo "=== 1. Running Swift Testing suite ==="
bash "$ROOT/scripts/run_tests.sh"

echo "=== 2. Building Release binary (arm64) ==="
swift build -c release --package-path "$ROOT"
BIN_PATH="$(swift build -c release --package-path "$ROOT" --show-bin-path)/ZhijianTheaterApp"
if [[ ! -x "$BIN_PATH" ]]; then
  echo "ERROR: Release binary not found at $BIN_PATH" >&2
  exit 1
fi

echo "=== 3. Assembling ${APP_NAME}.app bundle ==="
rm -rf "$APP_BUNDLE"
mkdir -p "$APP_BUNDLE/Contents/MacOS" "$APP_BUNDLE/Contents/Resources"
cp -f "$BIN_PATH" "$APP_BUNDLE/Contents/MacOS/ZhijianTheaterApp"
chmod +x "$APP_BUNDLE/Contents/MacOS/ZhijianTheaterApp"

if [[ -f "$ICON_SRC" ]]; then
  TMP_ICONSET="$(mktemp -d)/AppIcon.iconset"
  mkdir -p "$TMP_ICONSET"
  trap 'rm -rf "$(dirname "$TMP_ICONSET")"' EXIT
  for sz in 16 32 128 256 512; do
    sips -z "$sz" "$sz" "$ICON_SRC" --out "$TMP_ICONSET/icon_${sz}x${sz}.png" >/dev/null
    sz2=$((sz * 2))
    if [[ "$sz2" -le 512 ]]; then
      sips -z "$sz2" "$sz2" "$ICON_SRC" --out "$TMP_ICONSET/icon_${sz}x${sz}@2x.png" >/dev/null
    else
      cp -f "$ICON_SRC" "$TMP_ICONSET/icon_${sz}x${sz}@2x.png"
    fi
  done
  iconutil -c icns "$TMP_ICONSET" -o "$APP_BUNDLE/Contents/Resources/AppIcon.icns"
fi

cat > "$APP_BUNDLE/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>zh_CN</string>
  <key>CFBundleDisplayName</key>
  <string>${APP_NAME}</string>
  <key>CFBundleExecutable</key>
  <string>ZhijianTheaterApp</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleIdentifier</key>
  <string>${BUNDLE_ID}</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>${APP_NAME}</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${APP_VERSION}</string>
  <key>CFBundleVersion</key>
  <string>${BUILD_NUMBER}</string>
  <key>LSApplicationCategoryType</key>
  <string>public.app-category.entertainment</string>
  <key>LSMinimumSystemVersion</key>
  <string>14.0</string>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsLocalNetworking</key>
    <true/>
  </dict>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSPrincipalClass</key>
  <string>NSApplication</string>
</dict>
</plist>
EOF

echo "=== 4. Ad-hoc signing ${APP_NAME}.app ==="
codesign --force --deep --sign - "$APP_BUNDLE"
codesign --verify --deep --strict "$APP_BUNDLE"
echo "Built & signed: $APP_BUNDLE"

if [[ "$INSTALL_APP" -eq 1 ]]; then
  echo "=== 5. Installing to /Applications/${APP_NAME}.app ==="
  rm -rf "/Applications/${APP_NAME}.app"
  ditto "$APP_BUNDLE" "/Applications/${APP_NAME}.app"
  echo "Installed: /Applications/${APP_NAME}.app"
fi

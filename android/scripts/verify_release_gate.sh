#!/usr/bin/env bash
# Serialized release gate. Official modes print their verified runId on stdout.
# Dedicated instrumentation uses plain adb. AGP connected*AndroidTest can wipe the main app.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
REPORTS="$ROOT/app/build/reports"
MANIFEST_OUT="$REPORTS/release-gate-verified.json"
VERIFIER="$ROOT/scripts/resolve_verified_apk.py"
DEVICE_HELPER="$ROOT/scripts/instrument_gate_helper.py"
exec 3>&1 1>&2
# The shell holds the directory lock across invalidation, builds, device cleanup and publication.
exec 9<"$ROOT"
python3 -c 'import fcntl; fcntl.flock(9, fcntl.LOCK_EX)'
for parent in "$ROOT/app" "$ROOT/app/build" "$REPORTS"; do
  if [[ -L "$parent" ]]; then
    printf 'ERROR: Symlinked gate report ancestor: %s\n' "$parent"
    exit 2
  fi
done
rm -f "$MANIFEST_OUT"

usage() {
  printf 'Usage: %s [--unsigned-audit|--device|--r8-device]\n' "$0"
  exit 2
}
if [[ $# -eq 0 ]]; then
  MODE=release
elif [[ $# -eq 1 ]]; then
  case "$1" in
    --unsigned-audit|--device|--r8-device) MODE="$1" ;;
    *) usage ;;
  esac
else
  usage
fi

if [[ "$MODE" != --unsigned-audit && "${ALLOW_UNSIGNED_AUDIT:-0}" == 1 ]]; then
  printf 'ERROR: Official gate requires signed APKs. Use --unsigned-audit for development.\n'
  exit 2
fi
if [[ -z "${JAVA_HOME:-}" && -d "$HOME/Library/Android/jdk17/Contents/Home" ]]; then
  export JAVA_HOME="$HOME/Library/Android/jdk17/Contents/Home"
fi
if [[ -z "${ANDROID_HOME:-}" && -d "$HOME/Library/Android/sdk" ]]; then
  export ANDROID_HOME="$HOME/Library/Android/sdk"
fi
if [[ ! -d "${ANDROID_HOME:-}" ]]; then
  printf 'ERROR: ANDROID_HOME is required and must exist.\n'
  exit 2
fi

cd "$ROOT"
GRADLE="${GRADLE_BIN:-./gradlew}"
if [[ -z "${GRADLE_BIN:-}" && ! -x "$GRADLE" ]]; then
  GRADLE="$(command -v gradle || printf '%s' "$HOME/Library/Android/gradle/gradle-8.10.2/bin/gradle")"
fi
ADB_BIN="${ADB_BIN:-$ANDROID_HOME/platform-tools/adb}"
readonly BUILTIN_DAILY_DEVICE_SERIALS=""
APP_PKG=com.ye.zhijiantheater
TEST_PKG="$APP_PKG.test"
DEVICE_ID=""
TEST_PKG_INSTALLED=0
ACTIVE_RESTORE_APK=""
ORIGINAL_SHA=""
STAGE=""

is_daily_serial() {
  local list=",$BUILTIN_DAILY_DEVICE_SERIALS,${DAILY_DEVICE_SERIALS:-},${EXTRA_DAILY_DEVICE_SERIALS:-},"
  list="${list//[[:space:]]/,}"
  [[ "$list" == *",$1,"* ]]
}

run_adb() {
  "$ADB_BIN" -s "${ADB_SERIAL:?ADB_SERIAL required}" "$@" 9<&-
}

require_dedicated_test_device() {
  local state id
  if [[ -z "${ADB_SERIAL:-}" || "${DEDICATED_TEST_SERIAL:-}" != "$ADB_SERIAL" ]] || is_daily_serial "$ADB_SERIAL"; then
    printf 'ERROR: Dedicated transport serial is missing, mismatched or a daily-use device.\n'
    return 2
  fi
  if [[ "${CONFIRM_OVERWRITE_AUTHOR_TARGET_ON_DEDICATED_DEVICE:-0}" != 1 ]]; then
    printf 'ERROR: Dedicated-device author package overwrite requires explicit confirmation.\n'
    return 2
  fi
  if ! state="$(run_adb get-state)" || [[ "${state%$'\r'}" != device ]]; then
    printf 'ERROR: Dedicated transport is offline or adb get-state failed.\n'
    return 2
  fi
  if ! id="$(run_adb shell getprop ro.serialno)"; then
    printf 'ERROR: Cannot read ro.serialno on the dedicated transport.\n'
    return 2
  fi
  id="${id%$'\r'}"
  case "$id" in ""|unknown|null|0|*[!a-zA-Z0-9._:-]*) printf 'ERROR: Unconfirmed ro.serialno.\n'; return 2 ;; esac
  if is_daily_serial "$id" || [[ "$id" != "$DEDICATED_TEST_SERIAL" || -n "$DEVICE_ID" && "$id" != "$DEVICE_ID" ]]; then
    printf 'ERROR: Physical device identity is daily-use, unexpected or changed.\n'
    return 2
  fi
  DEVICE_ID="$id"
}

device_helper() {
  python3 -B "$DEVICE_HELPER" "$@" 9<&-
}

snapshot_installed() {
  device_helper snapshot-installed --adb "$ADB_BIN" --serial "$ADB_SERIAL" --package "$APP_PKG" --output "$1"
}

if [[ "$MODE" == --device || "$MODE" == --r8-device ]]; then
  require_dedicated_test_device
  if [[ -n "${RESTORE_APP_APK:-}" && ( ! -f "$RESTORE_APP_APK" || -L "$RESTORE_APP_APK" ) ]]; then
    printf 'ERROR: Explicit restore APK is missing or a symlink.\n'
    exit 2
  fi
fi

restore_original() {
  local digest restored
  if [[ ! -f "$ACTIVE_RESTORE_APK" || -L "$ACTIVE_RESTORE_APK" ]]; then
    printf 'ERROR: Registered restore APK is missing or a symlink: %s\n' "$ACTIVE_RESTORE_APK"
    return 1
  fi
  digest="$(shasum -a 256 < "$ACTIVE_RESTORE_APK")" || return 1
  [[ "${digest%% *}" == "$ORIGINAL_SHA" ]] || return 1
  require_dedicated_test_device && run_adb install -r -g "$ACTIVE_RESTORE_APK" || return 1
  require_dedicated_test_device && restored="$(snapshot_installed "$STAGE/restored.apk")" || return 1
  [[ "$restored" == "$ORIGINAL_SHA" ]]
}

finish_gate() {
  local exit_code=$? cleanup_rc=0
  trap - EXIT
  set +e
  if [[ "$TEST_PKG_INSTALLED" == 1 ]]; then
    if ! require_dedicated_test_device || ! run_adb uninstall "$TEST_PKG"; then
      printf 'ERROR: Failed to remove instrumentation package.\n'
      cleanup_rc=1
    fi
  fi
  if [[ -n "$ACTIVE_RESTORE_APK" ]] && ! restore_original; then
    printf 'ERROR: Failed to restore and verify the original installed APK.\n'
    cleanup_rc=1
  fi
  if [[ "$exit_code" == 0 && "$cleanup_rc" == 0 && "$MODE" != --unsigned-audit ]]; then
    python3 -B - "$ROOT" "$STAGE/verified.json" >&3 <<'PY' || cleanup_rc=1
import sys
from pathlib import Path

root, staged = map(Path, sys.argv[1:])
sys.path.insert(0, str(root / "scripts"))
from resolve_verified_apk import publish_gate_manifest

print(publish_gate_manifest(root, staged))
PY
  fi
  rm -rf "$STAGE" || cleanup_rc=1
  if [[ "$cleanup_rc" != 0 ]]; then
    rm -f "$MANIFEST_OUT"
    exit "$cleanup_rc"
  fi
  exit "$exit_code"
}

mkdir -p "$REPORTS"
STAGE="$(mktemp -d "$REPORTS/.release-gate.XXXXXXXX")"
trap finish_gate EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

run_gradle() {
  "$GRADLE" --no-daemon --max-workers="${GRADLE_MAX_WORKERS:-1}" "$@" 9<&-
}

echo "==> [1/4] Dual-flavor unit tests"
run_gradle testAuthorDebugUnitTest testPublicDebugUnitTest
echo "==> [2/4] Four lint variants"
run_gradle lintAuthorDebug lintPublicDebug lintAuthorRelease lintPublicRelease
echo "==> [3/4] Author release R8"
run_gradle assembleAuthorRelease
echo "==> [4/4] Public release R8"
run_gradle assemblePublicRelease

audit_release() {
  python3 -B "$VERIFIER" audit-release --root "$ROOT" --sdk "$ANDROID_HOME" "$@"
}

if [[ "$MODE" == --unsigned-audit ]]; then
  audit_release --dev-unsigned-audit
  exit 0
fi
audit_release --write-manifest "$STAGE/verified.json"

resolve_apk() {
  python3 -B "$VERIFIER" resolve --root "$ROOT" --sdk "$ANDROID_HOME" \
    --apk-dir "app/build/outputs/apk/$1" --app-id "$2" --variant "$3"
}

run_instrument_safely() {
  local build_type="$1" variant="$2" report="$REPORTS/device-instrument-$3.txt"
  local app test original="" restore=""
  app="$(resolve_apk "author/$build_type" "$APP_PKG" "$variant")"
  test="$(resolve_apk "androidTest/author/$build_type" "$TEST_PKG" "${variant}AndroidTest")"
  require_dedicated_test_device
  ORIGINAL_SHA="$(snapshot_installed "$STAGE/original.apk")" || return 2
  if [[ -n "$ORIGINAL_SHA" ]]; then
    original="$STAGE/original.apk"
    restore="${RESTORE_APP_APK:-$original}"
  fi
  device_helper check-instrument-apks --sdk "$ANDROID_HOME" --app-apk "$app" --test-apk "$test" \
    --reject-target "$APP_PKG" --allow-target --original-apk "$original" --restore-apk "$restore" || return 2
  require_dedicated_test_device
  run_adb install -r -g "$app"
  ACTIVE_RESTORE_APK="$restore"
  require_dedicated_test_device
  run_adb install -r -g "$test"
  TEST_PKG_INSTALLED=1
  run_adb shell am instrument -w -r "$TEST_PKG/androidx.test.runner.AndroidJUnitRunner" 2>&1 | tee "$report"
  device_helper parse-instrument --file "$report"
}

case "$MODE" in
  --device)
    run_gradle assembleAuthorDebug assembleAuthorDebugAndroidTest
    run_instrument_safely debug authorDebug debug
    ;;
  --r8-device)
    run_gradle -PtestBuildType=minifiedTest assembleAuthorMinifiedTest assembleAuthorMinifiedTestAndroidTest
    run_instrument_safely minifiedTest authorMinifiedTest r8
    ;;
esac

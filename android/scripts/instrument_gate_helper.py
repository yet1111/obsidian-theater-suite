#!/usr/bin/env python3
"""Check instrumentation bundles, reversible device installs and AndroidJUnitRunner status records."""
from __future__ import annotations

import argparse
import re
import subprocess
import sys
from pathlib import Path

from resolve_verified_apk import build_tool, fail, find_sdk, parse_manifest_info, run_aapt2_dump, sha256_file, verify_apk_signature


def installed_snapshot(args: argparse.Namespace) -> int:
    """Print the installed base APK digest, or nothing for an authoritative package-list miss."""
    adb = [args.adb, "-s", args.serial]

    def run(*command: str) -> str:
        result = subprocess.run(adb + list(command), capture_output=True, text=True)
        if result.returncode or (command[0] == "shell" and result.stderr.strip()):
            fail(f"adb {command[0]} failed while inspecting {args.package}")
        return result.stdout.strip()

    packages = run("shell", "pm", "list", "packages", args.package).splitlines()
    if any(not re.fullmatch(r"package:[\w.]+", line) for line in packages):
        fail(f"Indeterminate package inventory for {args.package}")
    if f"package:{args.package}" not in packages:
        return 0
    paths = run("shell", "pm", "path", args.package).splitlines()
    if len(paths) != 1 or not re.fullmatch(r"package:/[^\s]+\.apk", paths[0]):
        fail(f"Installed {args.package} is split or its base APK is unknown")
    run("pull", paths[0][len("package:"):], args.output)
    print(sha256_file(Path(args.output)))
    return 0


def apk_manifest(aapt2: Path, path: Path) -> dict:
    if path.is_symlink() or not path.is_file():
        fail(f"Missing or symlinked APK: {path}")
    return parse_manifest_info(run_aapt2_dump(aapt2, path, "xmltree", "--file", "AndroidManifest.xml"))


def cmd_check_instrument_apks(args: argparse.Namespace) -> int:
    sdk = find_sdk(args.sdk)
    aapt2 = build_tool(sdk, "aapt2")
    app = apk_manifest(aapt2, Path(args.app_apk))
    test = apk_manifest(aapt2, Path(args.test_apk))
    pkg = app["package"]
    if not pkg or test["targetPackage"] != pkg or test["package"] != pkg + ".test":
        fail("App, test package or instrumentation target mismatch")
    if args.reject_target == pkg and not args.allow_target:
        fail(f"Dedicated-device overwrite is not authorized for {pkg}")
    if args.original_apk and not args.restore_apk:
        fail("An installed package requires its verified restore APK")
    if args.restore_apk:
        restore = Path(args.restore_apk)
        info = apk_manifest(aapt2, restore)
        if info["package"] != pkg or info["versionCode"] is None:
            fail("Restore APK package or versionCode is invalid")
        if args.original_apk:
            original = Path(args.original_apk)
            installed = apk_manifest(aapt2, original)
            if installed["package"] != pkg or installed["versionCode"] != info["versionCode"]:
                fail("Restore APK package or versionCode differs from the installed APK")
            signer = build_tool(sdk, "apksigner")
            _, certs = verify_apk_signature(signer, original)
            if original != restore:
                _, restore_certs = verify_apk_signature(signer, restore)
                if certs != restore_certs or sha256_file(original) != sha256_file(restore):
                    fail("Restore APK certificate or SHA-256 differs from the installed APK")
            _, app_certs = verify_apk_signature(signer, Path(args.app_apk))
            if app_certs != certs or app["versionCode"] != installed["versionCode"]:
                fail("Round-trip adb install -r -g requires compatible signers and versionCode")
    print(f"Instrumentation target verified: {test['package']} -> {pkg}")
    return 0


def parse_am_instrument_raw(output: str) -> tuple[bool, str]:
    if re.search(r"INSTRUMENTATION_ABORTED|INSTRUMENTATION_FAILED|Process crashed|FAILURES!!!", output, re.I):
        return False, "failure, abort or crash marker"
    lines = output.rstrip().splitlines()
    if not lines or not re.fullmatch(r"INSTRUMENTATION_CODE:\s*-1", lines[-1]):
        return False, "missing final INSTRUMENTATION_CODE: -1"

    fields = {}
    started = set()
    passed = set()
    declarations = set()
    result_seen = in_stream = False
    summary = None
    for line in lines[:-1]:
        if line.startswith("INSTRUMENTATION_CODE:"):
            return False, "premature or duplicate terminal code"
        if line.startswith("INSTRUMENTATION_STATUS:"):
            if result_seen:
                return False, "test status after final result"
            key, sep, value = line.partition(":")[2].lstrip().partition("=")
            if not sep:
                return False, "malformed status field"
            if key in ("class", "test", "numtests"):
                if key in fields or not value.strip():
                    return False, f"empty or duplicate status field: {key}"
                fields[key] = value.strip()
            continue
        if line.startswith("INSTRUMENTATION_STATUS_CODE:"):
            code = line.partition(":")[2].strip()
            identity = (fields.get("class"), fields.get("test"))
            if result_seen or not all(identity):
                return False, "missing class/test or out-of-order status"
            count = fields.get("numtests")
            if count is not None:
                declarations.add(count)
            fields.clear()
            if code == "1" and identity not in started and identity not in passed:
                started.add(identity)
            elif code == "0" and identity in started:
                started.remove(identity)
                passed.add(identity)
            else:
                return False, f"failed, duplicate or unmatched status for {identity}: {code}"
            continue
        if line.startswith("INSTRUMENTATION_RESULT:"):
            if started or fields:
                return False, "unfinished test at result boundary"
            result_seen = True
            key, sep, value = line.partition(":")[2].lstrip().partition("=")
            if not sep or key in ("shortMsg", "longMsg"):
                return False, "runner error or malformed result"
            if key == "numtests":
                declarations.add(value.strip())
            in_stream = key == "stream"
            line = value
        if in_stream and line.strip():
            if summary is not None:
                return False, "content after final OK summary"
            match = re.fullmatch(r"OK \(([1-9]\d*) tests?\)", line.strip())
            if match:
                summary = int(match[1])

    if not passed or started or fields or summary != len(passed) or declarations - {str(summary)}:
        return False, "started, completed, declared and summary counts disagree"
    return True, f"OK ({summary} tests, INSTRUMENTATION_CODE=-1)"


def cmd_parse_instrument(args: argparse.Namespace) -> int:
    output = Path(args.file).read_text(encoding="utf-8") if args.file else sys.stdin.read()
    ok, detail = parse_am_instrument_raw(output)
    if not ok:
        fail(f"Instrumentation verification failed: {detail}")
    print(detail)
    return 0


def add_commands(sub) -> None:
    check = sub.add_parser("check-instrument-apks")
    check.add_argument("--app-apk", required=True)
    check.add_argument("--test-apk", required=True)
    check.add_argument("--sdk")
    check.add_argument("--reject-target", default="com.ye.zhijiantheater")
    check.add_argument("--allow-target", action="store_true")
    check.add_argument("--original-apk")
    check.add_argument("--restore-apk")
    check.set_defaults(func=cmd_check_instrument_apks)
    raw = sub.add_parser("parse-instrument")
    raw.add_argument("--file")
    raw.set_defaults(func=cmd_parse_instrument)
    device = sub.add_parser("snapshot-installed")
    device.add_argument("--adb", required=True)
    device.add_argument("--serial", required=True)
    device.add_argument("--package", required=True)
    device.add_argument("--output", required=True)
    device.set_defaults(func=installed_snapshot)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    add_commands(parser.add_subparsers(dest="command", required=True))
    args = parser.parse_args()
    try:
        raise SystemExit(args.func(args))
    except (OSError, ValueError) as exc:
        fail(str(exc))

#!/usr/bin/env python3
"""Verify Android release outputs and archive artifacts bound to a successful gate run."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import uuid
import xml.etree.ElementTree as ET
from pathlib import Path
from zipfile import BadZipFile, ZipFile

DEFAULT_PUBLIC_CERT_SHA256 = "12764490ead9a85b109c02482b78c7d5383d8cd5a15944290086d1e3dc457444"
DEFAULT_AUTHOR_CERT_SHA256 = "dfc5bce783b794170794e9e1b618dcd4f65376ca3b90c230762365282b03163b"
RELEASES = {
    "authorRelease": ("author", "com.ye.zhijiantheater", DEFAULT_AUTHOR_CERT_SHA256),
    "publicRelease": ("public", "com.ye.zhijiantheater.reader", DEFAULT_PUBLIC_CERT_SHA256),
}
APK_OUTPUTS = Path("app/build/outputs/apk")
GATE_MANIFEST = Path("app/build/reports/release-gate-verified.json")


def fail(msg: str) -> None:
    sys.stderr.write(f"ERROR: {msg}\n")
    raise SystemExit(1)


def find_sdk(explicit: str | None = None) -> Path:
    sdk = Path(explicit or os.environ.get("ANDROID_HOME") or os.environ.get("ANDROID_SDK_ROOT") or Path.home() / "Library/Android/sdk")
    if not sdk.is_dir():
        fail(f"Android SDK directory not found: {sdk}")
    return sdk


def build_tool(sdk: Path, name: str) -> Path:
    candidates = list((sdk / "build-tools").glob("*/" + name))
    if not candidates:
        fail(f"Missing Android SDK build-tools/{name}")
    return max(candidates, key=lambda p: tuple(map(int, re.findall(r"\d+", p.parent.name))))


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def checked_path(root: Path, path: Path, directory: bool = False) -> Path:
    """Walk lexical components before resolving anything below the trusted checkout."""
    root = root.absolute()
    candidate = root / path
    try:
        parts = candidate.relative_to(root).parts
    except ValueError:
        fail(f"Path outside checkout {root}: {candidate}")
    if ".." in parts or root.is_symlink() or not root.is_dir():
        fail(f"Invalid checkout or relative path: {candidate}")
    cur = root
    for part in parts:
        cur = cur / part
        if cur.is_symlink():
            fail(f"Symbolic link in output path: {cur}")
    if not (cur.is_dir() if directory else cur.is_file()):
        fail(f"Missing or invalid {'directory' if directory else 'file'}: {cur}")
    return cur


def read_object(path: Path) -> dict:
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        fail(f"Expected a JSON object in {path}")
    return data


def run_aapt2_dump(aapt2: Path, apk: Path, kind: str, *extra: str) -> str:
    result = subprocess.run([str(aapt2), "dump", kind, str(apk), *extra], capture_output=True, text=True)
    if result.returncode:
        fail(f"aapt2 dump {kind} failed for {apk.name}: {result.stderr.strip()[:240]}")
    return result.stdout


def xml_root(tree: str) -> ET.Element:
    roots = []
    stack = []
    for line in tree.expandtabs().splitlines():
        content = line.lstrip()
        indent = len(line) - len(content)
        if content.startswith("E: "):
            while stack and stack[-1][0] >= indent:
                stack.pop()
            node = ET.Element(content.split()[1])
            if stack:
                stack[-1][1].append(node)
            else:
                roots.append(node)
            stack.append((indent, node))
            continue
        if content.startswith("A: "):
            match = re.fullmatch(r"A: ([^\s(=]+)(?:\([^)]*\))?=(.+)", content)
            if not match or not stack or indent <= stack[-1][0]:
                fail("Malformed attribute or indentation in aapt2 XML tree")
            key, value = match.groups()
            key = key.replace("http://schemas.android.com/apk/res/android:", "android:", 1)
            node = stack[-1][1]
            if key in node.attrib:
                fail(f"Duplicate XML attribute: {key}")
            node.set(key, value.partition(" (Raw: ")[0].strip())
            continue
        if content and not content.startswith("N: "):
            fail("Unrecognized entry in aapt2 XML tree")
    if len(roots) != 1:
        fail("Expected one root element in compiled XML")
    return roots[0]


def false_value(value: str) -> bool:
    return re.fullmatch(r"(?:\(type 0x12\))?(?:false|0|0x0+)", value, re.I) is not None


def xml_string(value: str) -> str:
    return value[1:-1] if len(value) >= 2 and value[0] == value[-1] == '"' else ""


def parse_manifest_info(manifest_tree: str) -> dict:
    manifest = xml_root(manifest_tree)
    apps = manifest.findall("application")
    runners = manifest.findall("instrumentation")
    if manifest.tag != "manifest" or len(apps) != 1 or len(runners) > 1:
        fail("Ambiguous or missing manifest/application/instrumentation node")
    app = apps[0]
    vc = manifest.get("android:versionCode", "")
    res_id = app.get("android:networkSecurityConfig", "")
    return {
        "package": xml_string(manifest.get("package", "")),
        "versionCode": int(vc, 0) if re.fullmatch(r"(?:0x[\da-fA-F]+|[0-9]+)", vc) else None,
        "versionName": xml_string(manifest.get("android:versionName", "")),
        "debuggable": not false_value(app.get("android:debuggable", "false")),
        "cleartext": not false_value(app.get("android:usesCleartextTraffic", "false")),
        "networkSecurityConfigResId": res_id[1:].lower() if re.fullmatch(r"@0x[\da-fA-F]+", res_id) else "",
        "targetPackage": xml_string(runners[0].get("android:targetPackage", "")) if runners else "",
    }


def resolve_metadata_apk(apk_dir: Path, expected_app_id: str, expected_variant: str, aapt2: Path,
                         require_non_debuggable: bool = False, *, root: Path = Path(".")) -> dict:
    apk_dir = checked_path(root, apk_dir, directory=True)
    meta = read_object(checked_path(root, apk_dir / "output-metadata.json"))
    if meta.get("applicationId") != expected_app_id or meta.get("variantName") != expected_variant:
        fail(f"Metadata package or variant mismatch: {apk_dir}")
    elems = meta.get("elements")
    if not isinstance(elems, list) or len(elems) != 1 or not isinstance(elems[0], dict):
        fail(f"Expected exactly one APK element: {apk_dir}")
    elem = elems[0]
    if elem.get("type") != "SINGLE" or elem.get("filters") not in ([], None):
        fail(f"Refusing filtered or non-SINGLE APK: {apk_dir}")
    name = elem.get("outputFile")
    if not isinstance(name, str) or not name.endswith(".apk") or any(ch in name for ch in ("/", "\\", "\x00")):
        fail(f"Invalid outputFile: {name!r}")
    apk = checked_path(root, apk_dir / name)
    tree = run_aapt2_dump(aapt2, apk, "xmltree", "--file", "AndroidManifest.xml")
    info = parse_manifest_info(tree)
    code = elem.get("versionCode")
    test_zero = expected_variant.endswith("AndroidTest") and code == 0 and info["versionCode"] is None
    if info["package"] != expected_app_id or type(code) is not int or (code != info["versionCode"] and not test_zero):
        fail(f"Manifest package or versionCode disagrees with metadata: {apk}")
    if require_non_debuggable and info["debuggable"]:
        fail(f"Refusing debuggable or unresolved debuggable flag: {apk}")
    if elem.get("versionName") and elem["versionName"] != info["versionName"]:
        fail(f"Manifest versionName disagrees with metadata: {apk}")
    return {"path": apk, "name": apk.name, "sha256": sha256_file(apk), "manifestTree": tree, "manifestInfo": info,
            "applicationId": expected_app_id, "variantName": expected_variant, "debuggable": info["debuggable"],
            "versionCode": info["versionCode"], "versionName": info["versionName"]}


def tool_env() -> dict[str, str]:
    env = os.environ.copy()
    jdk = Path.home() / "Library/Android/jdk17/Contents/Home"
    if not env.get("JAVA_HOME") and jdk.is_dir():
        env["JAVA_HOME"] = str(jdk)
    if env.get("JAVA_HOME"):
        env["PATH"] = f"{env['JAVA_HOME']}/bin:{env.get('PATH', '')}"
    return env


def required_pin(value: str) -> str:
    if not isinstance(value, str) or not re.fullmatch(r"[0-9a-f]{64}", value):
        fail("Release certificate pin must be exactly 64 lowercase hexadecimal characters")
    return value


def release_pin(variant: str) -> str:
    if variant not in RELEASES:
        fail(f"No approved release signer for {variant!r}")
    flavor, _, default = RELEASES[variant]
    return required_pin(os.environ.get(f"EXPECTED_{flavor.upper()}_CERT_SHA256", default))


def verify_apk_signature(signer: Path, apk_path: Path, expected_cert_sha256: str | None = None,
                         reject_debug_cert: bool = False) -> tuple[str, set[str]]:
    if apk_path.name.endswith("-unsigned.apk"):
        fail(f"Refusing unsigned APK: {apk_path.name}")
    try:
        report = subprocess.check_output([str(signer), "verify", "--print-certs", str(apk_path)],
                                         text=True, stderr=subprocess.STDOUT, env=tool_env())
    except subprocess.CalledProcessError:
        fail(f"apksigner verify failed for {apk_path.name}")
    digests = {d.lower() for d in re.findall(r"^Signer #\d+ certificate SHA-256 digest: ([0-9a-f]{64})$", report, re.I | re.M)}
    if not digests or (expected_cert_sha256 is not None and digests != {required_pin(expected_cert_sha256)}):
        fail(f"Missing or unapproved signer for {apk_path.name}")
    if reject_debug_cert and re.search(r"^Signer #\d+ certificate DN: .*?\bCN\s*=\s*Android Debug(?:\s*[,;]|\s*$)", report, re.I | re.M):
        fail(f"Refusing Android Debug certificate: {apk_path.name}")
    return report, digests


def check_no_legacy_flavorless_dirs(outputs_dir: Path) -> None:
    for parent, allowed in ((outputs_dir, {"author", "public", "androidTest"}), (outputs_dir / "androidTest", {"author", "public"})):
        if parent.is_symlink():
            fail(f"Symlink in APK output directory: {parent}")
        if parent.exists():
            for child in parent.iterdir():
                if child.is_symlink() or (child.is_dir() and child.name not in allowed):
                    fail(f"Unexpected flavorless APK output directory or symlink: {child}")


def check_network_policy(tree: str, path: str) -> None:
    root = xml_root(tree)
    configs = root.findall("base-config") + root.findall("domain-config")
    if root.tag != "network-security-config" or not configs:
        fail(f"Missing network-security-config root or explicit configuration: {path}")
    if any(not false_value(n.get("cleartextTrafficPermitted", "false")) for n in root.iter()):
        fail(f"Insecure cleartext policy: {path}")
    pending = list(configs)
    anchors = []
    while pending:
        config = pending.pop()
        anchors.extend(config.findall("trust-anchors/certificates"))
        pending.extend(config.findall("domain-config"))
    if not anchors:
        fail(f"Missing explicit certificate trust anchors: {path}")
    if any(xml_string(c.get("src", "")) != "system" for c in root.iter("certificates")):
        fail(f"Network policy accepts non-system trust anchors: {path}")


def audit_public_apk_security(root: Path, aapt2: Path, public_info: dict) -> None:
    apk = public_info["path"]
    manifest = public_info["manifestTree"]
    info = public_info["manifestInfo"]
    ca_file = root / "app/src/author/res/raw/gateway_ca.crt"
    ca_sha = sha256_file(ca_file) if ca_file.is_file() else ""
    xml_files = set()
    with ZipFile(apk) as archive:
        for entry in archive.infolist():
            if entry.is_dir():
                continue
            with archive.open(entry) as stream:
                digest = hashlib.sha256()
                for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                    digest.update(chunk)
            if "gateway_ca" in entry.filename.lower() or (ca_sha and digest.hexdigest() == ca_sha):
                fail(f"Public APK contains the author CA: {entry.filename}")
            if re.fullmatch(r"res/xml(?:-[^/]+)?/[^/]+\.xml", entry.filename):
                xml_files.add(entry.filename)
    if re.search(r'CHANGE_WIFI_MULTICAST_STATE|ACCESS_WIFI_STATE|:scheme(?:\([^)]*\))?="zhijiantheater"', manifest) or info["cleartext"]:
        fail("Public manifest exposes author permissions, pairing scheme or cleartext traffic")
    res_id = info["networkSecurityConfigResId"]
    policies = set()
    current_id = resource_type = ""
    for line in run_aapt2_dump(aapt2, apk, "resources").splitlines():
        entry = re.match(r"\s*resource (0x[\da-fA-F]+) (\S+)", line)
        if entry:
            current_id, name = entry.groups()
            current_id = current_id.lower()
            resource_type = name.split("/")[0]
            if "gateway_ca" in name.lower():
                fail(f"Public APK contains author resource: {name}")
        elif line.lstrip().startswith("("):
            path = re.search(r"\(file\) (\S+) type=XML\b", line)
            if resource_type == "xml" and path:
                xml_files.add(path[1])
            if res_id and current_id == res_id:
                if resource_type != "xml" or not path:
                    fail("Unresolved networkSecurityConfig resource configuration")
                policies.add(path[1])
    if not policies:
        fail("Missing application networkSecurityConfig or unresolved XML")
    for path in sorted(xml_files):
        tree = run_aapt2_dump(aapt2, apk, "xmltree", "--file", path)
        if re.search(r"cleartextTrafficPermitted(?:\([^)]*\))?\s*=\s*(?:true\b|(?:\(type 0x12\))?0xffffffff\b)|gateway_ca", tree, re.I):
            fail(f"Insecure public XML: {path}")
        if path in policies:
            check_network_policy(tree, path)


def apk_entry(root: Path, info: dict, certs: set[str]) -> dict:
    entry = {k: info[k] for k in ("applicationId", "variantName", "versionName", "versionCode", "sha256")}
    return dict(entry, relativePath=str(info["path"].relative_to(root)), certSha256=sorted(certs))


def mapping_path(root: Path, variant: str) -> Path:
    return checked_path(root, Path("app/build/outputs/mapping") / variant / "mapping.txt")


def release_info(root: Path, variant: str, aapt2: Path) -> dict:
    flavor, app_id, _ = RELEASES[variant]
    return resolve_metadata_apk(APK_OUTPUTS / flavor / "release", app_id, variant, aapt2, True, root=root)


def write_json_atomic(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as tmp:
        name = Path(tmp.name)
    try:
        name.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
        os.replace(name, path)
    finally:
        name.unlink(missing_ok=True)


def cmd_audit_release(args: argparse.Namespace) -> int:
    root = Path(args.root).absolute()
    sdk = find_sdk(args.sdk)
    aapt2 = build_tool(sdk, "aapt2")
    check_no_legacy_flavorless_dirs(checked_path(root, APK_OUTPUTS, directory=True))
    manifest = {"runId": uuid.uuid4().hex, "verifiedAt": int(time.time())}
    signers = set()
    for variant in RELEASES:
        info = release_info(root, variant, aapt2)
        if variant == "publicRelease":
            audit_public_apk_security(root, aapt2, info)
        if args.dev_unsigned_audit and info["path"].name.endswith("-unsigned.apk"):
            print(f"{variant}: {info['name']} sha256={info['sha256']} (unsigned development audit)")
            continue
        _, certs = verify_apk_signature(build_tool(sdk, "apksigner"), info["path"], release_pin(variant), variant == "publicRelease")
        print(f"{variant}: {info['name']} sha256={info['sha256']} cert={','.join(sorted(certs))}")
        if signers & certs:
            fail("Author and public release signing certificates overlap")
        signers.update(certs)
        if args.write_manifest and not args.dev_unsigned_audit:
            mapping = mapping_path(root, variant)
            manifest[variant] = dict(apk_entry(root, info, certs), mappingPath=str(mapping.relative_to(root)),
                                     mappingSha256=sha256_file(mapping))
    if args.dev_unsigned_audit:
        print("[DEV-AUDIT ONLY · NOT RELEASABLE] APK audit passed")
    else:
        if args.write_manifest:
            out = Path(args.write_manifest)
            if out.resolve() == (root / GATE_MANIFEST).resolve():
                fail("Only verify_release_gate.sh may publish the completed gate manifest")
            head = subprocess.run(["git", "-C", str(root), "rev-parse", "HEAD"], capture_output=True, text=True)
            manifest["gitHead"] = head.stdout.strip() if head.returncode == 0 else ""
            write_json_atomic(out, manifest)
        print("Public and author signed release APK audit passed")
    return 0


def publish_gate_manifest(root: Path, staged: Path) -> str:
    manifest = read_object(checked_path(root, staged))
    for variant in RELEASES:
        entry = manifest[variant]
        apk = checked_path(root, Path(entry["relativePath"]))
        if sha256_file(apk) != entry["sha256"] or sha256_file(mapping_path(root, variant)) != entry["mappingSha256"]:
            fail(f"{variant} APK or R8 mapping changed before gate publication")
    os.replace(staged, root / GATE_MANIFEST)
    return manifest["runId"]


def gate_entry(root: Path, manifest_path: Path, expected_id: str | None, info: dict, certs: set[str]) -> tuple[str, dict]:
    manifest = read_object(checked_path(root, manifest_path))
    run_id = manifest.get("runId")
    if not isinstance(run_id, str) or not re.fullmatch(r"[0-9a-f]{32}", run_id) or (expected_id is not None and run_id != expected_id):
        fail("Missing or mismatched gate runId")
    entry = manifest.get(info["variantName"])
    if not isinstance(entry, dict) or any(entry.get(k) != v for k, v in apk_entry(root, info, certs).items()):
        fail("APK identity, signer or SHA-256 differs from the verified gate manifest")
    return run_id, entry


def cmd_resolve(args: argparse.Namespace) -> int:
    root = Path(args.root).absolute()
    sdk = find_sdk(args.sdk)
    signed = args.require_signed or args.verify_gate_manifest is not None or args.expected_run_id is not None
    release = args.variant.endswith("Release") and signed
    info = resolve_metadata_apk(Path(args.apk_dir), args.app_id, args.variant, build_tool(sdk, "aapt2"),
                                args.require_non_debuggable or release, root=root)
    certs = set()
    if signed:
        pin = release_pin(args.variant) if release else args.expected_cert_sha256
        if release and (args.app_id != RELEASES[args.variant][1] or args.expected_cert_sha256 not in (None, pin)):
            fail("Requested package or certificate conflicts with release policy")
        _, certs = verify_apk_signature(build_tool(sdk, "apksigner"), info["path"], pin, args.variant == "publicRelease")
    if args.verify_gate_manifest is not None or args.expected_run_id is not None:
        gate_entry(root, Path(args.verify_gate_manifest or GATE_MANIFEST), args.expected_run_id, info, certs)
    if args.expected_sha256 and info["sha256"] != args.expected_sha256.strip().lower():
        fail("APK SHA-256 mismatch")
    result = {k: info[k] for k in ("applicationId", "variantName", "versionCode", "sha256")}
    print(json.dumps(dict(result, path=str(info["path"]))) if args.format == "json" else info["path"])
    return 0


def check_archive(dest: Path, record: dict, apk_name: str) -> None:
    archived = read_object(checked_path(dest, Path("archive-manifest.json")))
    # Identical bytes from a later run can reuse the archive with its original provenance.
    same_content = all(archived.get(k) == v for k, v in record.items() if k != "runId")
    if not re.fullmatch(r"[0-9a-f]{32}", str(archived.get("runId"))) or not same_content:
        fail(f"Conflicting archive record: {dest}")
    for name, key in ((apk_name, "sha256"), ("mapping.txt", "mappingSha256")):
        if sha256_file(checked_path(dest, Path(name))) != record[key]:
            fail(f"Archive SHA-256 mismatch: {dest / name}")


def cmd_archive_release(args: argparse.Namespace) -> int:
    root = Path(args.root).absolute()
    sdk = find_sdk(args.sdk)
    info = release_info(root, args.variant, build_tool(sdk, "aapt2"))
    apk = info["path"]
    _, certs = verify_apk_signature(build_tool(sdk, "apksigner"), apk, release_pin(args.variant), args.variant == "publicRelease")
    run_id, entry = gate_entry(root, Path(args.verify_gate_manifest), args.expected_run_id, info, certs)
    mapping = mapping_path(root, args.variant)
    if entry.get("mappingPath") != str(mapping.relative_to(root)) or entry.get("mappingSha256") != sha256_file(mapping):
        fail("R8 mapping differs from the audited gate run")
    version = info["versionName"]
    if not version or not re.fullmatch(r"[^/\\\x00]+", version):
        fail("Invalid manifest versionName for archive")
    archive = Path(args.archive_root).absolute()
    if archive.is_symlink():
        fail(f"Symlinked archive root: {archive}")
    archive.mkdir(parents=True, exist_ok=True)
    dest = archive / f"{version}-code{info['versionCode']}-{info['sha256'][:12]}"
    record = dict(entry, runId=run_id, apkFile=apk.name, mappingFile="mapping.txt")
    if not dest.exists():
        with tempfile.TemporaryDirectory(dir=archive) as tmp:
            stage = Path(tmp) / "entry"
            stage.mkdir()
            shutil.copyfile(apk, stage / apk.name)
            shutil.copyfile(mapping, stage / "mapping.txt")
            write_json_atomic(stage / "archive-manifest.json", record)
            check_archive(stage, record, apk.name)
            try:
                stage.rename(dest)
            except OSError:
                if not dest.is_dir():
                    raise
    check_archive(dest, record, apk.name)
    print(dest)
    return 0


def main() -> int:
    from instrument_gate_helper import add_commands

    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    audit = sub.add_parser("audit-release")
    audit.add_argument("--root", required=True)
    audit.add_argument("--sdk")
    audit.add_argument("--dev-unsigned-audit", action="store_true")
    audit.add_argument("--write-manifest")
    audit.set_defaults(func=cmd_audit_release)
    resolve = sub.add_parser("resolve")
    resolve.add_argument("--root", default=".")
    resolve.add_argument("--apk-dir", required=True)
    resolve.add_argument("--app-id", required=True)
    resolve.add_argument("--variant", required=True)
    resolve.add_argument("--sdk")
    resolve.add_argument("--require-non-debuggable", action="store_true")
    resolve.add_argument("--require-signed", action="store_true")
    resolve.add_argument("--expected-cert-sha256")
    resolve.add_argument("--expected-sha256")
    resolve.add_argument("--verify-gate-manifest")
    resolve.add_argument("--expected-run-id")
    resolve.add_argument("--format", choices=("path", "json"), default="path")
    resolve.set_defaults(func=cmd_resolve)
    archive = sub.add_parser("archive-release")
    archive.add_argument("--root", default=".")
    archive.add_argument("--sdk")
    archive.add_argument("--variant", choices=RELEASES, required=True)
    archive.add_argument("--archive-root", required=True)
    archive.add_argument("--verify-gate-manifest", default=str(GATE_MANIFEST))
    archive.add_argument("--expected-run-id", required=True)
    archive.set_defaults(func=cmd_archive_release)
    add_commands(sub)
    args = parser.parse_args()
    try:
        return args.func(args)
    except (OSError, ValueError, BadZipFile) as exc:
        fail(str(exc))


if __name__ == "__main__":
    raise SystemExit(main())

#!/usr/bin/env bash
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
required=0
while (($#)); do
  case $1 in
    --root) root=${2:?--root requires a directory}; shift 2 ;;
    --require-manifests) required=1; shift ;;
    --self-test)
      tmp=$(mktemp -d)
      trap 'rm -rf -- "$tmp"' EXIT
      printf '[package]\nname = "canicode-native"\nversion = "0.1.0"\n[dependencies]\ntransport = { package = "piying", version = "0.3.1", features = ["remote-quic"] }\n' > "$tmp/Cargo.toml"
      status=0
      output=$(bash "$0" --root "$tmp" --require-manifests 2>&1) || status=$?
      printf '%s\n' "$output"
      [[ $status == 1 && $output == *'dependencies.transport.features: remote-quic'* ]]
      printf 'piying-features: self-test PASS\n'
      exit ;;
    *) printf 'piying-features: unknown option %s\n' "$1" >&2; exit 2 ;;
  esac
done

python3 - "$root" "$required" <<'PY'
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tomllib

root = Path(sys.argv[1]).resolve(strict=True)
if not root.is_dir():
    sys.exit(f"piying-features: not a directory: {root}")
targets = {"canicode-native", "canicode-desktop"}
banned = {"libp2p-mdns", "hickory-proto", "libp2p-kad", "kademlia", "remote-quic", "remote-registry"}
failed = False
native = False
cargo_workspaces = set()


def report(path, key, value):
    global failed
    failed = True
    print(f"{path.relative_to(root)}:{key}: {value}", file=sys.stderr)


def features(path, key, values):
    for value in values:
        feature = value.rsplit("/", 1)[-1].removeprefix("dep:")
        if feature in banned or feature in {"mdns", "kad"}:
            report(path, key, value)


def manifest(path, table, keys=()):
    for key, value in table.items():
        location = ".".join((*keys, key))
        if key in {"dependencies", "build-dependencies", "dev-dependencies", "replace"} or keys == ("patch",):
            for alias, dependency in value.items():
                options = dependency if isinstance(dependency, dict) else {}
                crate = options.get("package", alias)
                if crate in banned:
                    report(path, f"{location}.{alias}", crate)
                features(path, f"{location}.{alias}.features", options.get("features", []))
        elif key == "features" and isinstance(value, dict):
            for feature, includes in value.items():
                if feature in banned or feature in {"mdns", "kad"}:
                    report(path, f"{location}.{feature}", feature)
                features(path, f"{location}.{feature}", includes)
        elif isinstance(value, dict):
            manifest(path, value, (*keys, key))


def walk_error(error):
    raise error


for folder, dirs, files in os.walk(root, onerror=walk_error):
    dirs[:] = sorted(d for d in dirs if d not in {".git", "node_modules", ".repos", ".work", "target"})
    for name in sorted(set(files) & {"Cargo.toml", "Cargo.lock"}):
        path = Path(folder) / name
        with path.open("rb") as stream:
            table = tomllib.load(stream)
        if name == "Cargo.toml":
            native |= table.get("package", {}).get("name") == "canicode-native"
            manifest(path, table)
            if table.get("package", {}).get("name") in targets:
                for parent in path.parents:
                    if (parent / "Cargo.lock").is_file():
                        cargo_workspaces.add(parent)
                        break
                    if parent == root:
                        break
        else:
            for package in table.get("package", []):
                if package["name"] in banned:
                    report(path, "package", package["name"])

if not native:
    print("piying-features: canicode-native manifest not present", file=sys.stderr)
    failed |= sys.argv[2] == "1"

if not failed and cargo_workspaces and shutil.which("cargo"):
    for workspace in sorted(cargo_workspaces):
        # --workspace also covers feature unification across native and desktop in the shipped lock.
        tree = subprocess.run(
            ["cargo", "tree", "--locked", "--offline", "--workspace", "--target", "all", "-e", "features"],
            cwd=workspace, check=True, text=True, stdout=subprocess.PIPE,
        ).stdout
        for line in tree.splitlines():
            parts = line.replace('"', ' ').split()
            if banned.intersection(parts) or ("libp2p" in parts and {"mdns", "kad"}.intersection(parts)):
                report(workspace / "Cargo.lock", "cargo tree", line.strip())
    print("piying-features: checked locked Cargo feature trees")
else:
    print("piying-features: manifest/lock scan only (requires clean inputs, Cargo, and a native workspace lock for cargo tree)")

if failed:
    sys.exit("piying-features: FAIL")
print("piying-features: PASS")
PY

#!/usr/bin/env bash
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
zig="${GHOSTTY_ZIG:-zig}"
if [[ "$("$zig" version)" != 0.17.0 ]]; then
  echo 'Building ghostty-write-pty.wasm requires Zig 0.17.0' >&2
  exit 1
fi

build="$(mktemp -d)"
trap 'rm -rf "$build"' EXIT
"$zig" build-exe "$here/ghostty-write-pty.zig" \
  -target wasm32-freestanding \
  -O ReleaseSmall \
  -fno-entry \
  -rdynamic \
  -femit-bin="$build/ghostty-write-pty.wasm"
install -m 0644 "$build/ghostty-write-pty.wasm" "${1:-$here/../assets/ghostty-write-pty.wasm}"

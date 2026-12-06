#!/usr/bin/env bash
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
if (($#)); then
  if [[ $# != 2 || $1 != --root ]]; then
    printf 'usage: %s [--root DIR]\n' "$0" >&2
    exit 2
  fi
  root=$2
fi
cd -- "$root"
status=0
rg --no-config --hidden --no-ignore --line-number --with-filename --color never \
  --glob '**/{package.json,pnpm-workspace.yaml,pnpm-lock.yaml}' \
  --glob '!**/{node_modules,.git,.repos}/**' \
  --ignore-case -e "(^|[[:space:]\"'])(node-pty|electron|electron-builder|node-gyp)($|[[:space:]\"':@/])" -- . || status=$?
case $status in
  0) printf 'zero-bloat: FAIL: legacy native build or Electron references found\n' >&2; exit 1 ;;
  1) printf 'zero-bloat: PASS\n' ;;
  *) printf 'zero-bloat: FAIL: ripgrep exited %s\n' "$status" >&2; exit "$status" ;;
esac

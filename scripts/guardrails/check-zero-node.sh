#!/usr/bin/env bash
set -euo pipefail

repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
root=$repo
if [[ ${1-} == --root ]]; then
  root=${2:?--root requires a directory}
  shift 2
fi

case ${1-} in
  '') exec python3 "$repo/nix/zero-node.py" source "$root" ;;
  --build|--runtime|--artifact)
    mode=${1#--}
    shift
    if [[ ${1-} == -- ]]; then shift; fi
    exec python3 "$repo/nix/zero-node.py" "$mode" "$@" ;;
  *) printf 'usage: %s [--root DIR] | --build DRV... | --runtime STORE-PATHS | --artifact PATH...\n' "$0" >&2; exit 2 ;;
esac

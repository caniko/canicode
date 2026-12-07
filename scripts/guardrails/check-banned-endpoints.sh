#!/usr/bin/env bash
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
paths=()
artifact=0
while (($#)); do
  case $1 in
    --root) root=${2:?--root requires a directory}; shift 2 ;;
    --artifact) artifact=1; shift ;;
    --) shift; paths+=("$@"); break ;;
    -*) printf 'banned-endpoints: unknown option %s\n' "$1" >&2; exit 2 ;;
    *) paths+=("$1"); shift ;;
  esac
done
cd -- "$root"
root=$PWD
if ((${#paths[@]} == 0)); then paths=(apps/server apps/web apps/desktop apps/mobile apps/mobile-nitro packages native); fi

pattern='(?:[a-z0-9-]+\.)*clerk\.(?:dev|com|accounts\.dev)(?:[^a-z0-9.-]|$)|https?://(?:[a-z0-9-]+\.)*clerk\.[a-z][a-z0-9.-]*|(?:[a-z0-9-]+\.)*clerk\.[a-z0-9-]+\.[a-z]{2,}(?:[^a-z0-9.(-]|$)|clerk\.browser\.js|\bposthog\b|axiom\.co|/api/oauth/usage|t3\.codes|kcode\.agentbox\.io\.vn'

allowed() {
  case /${1#./} in
    */docs/*|*/scripts/guardrails/*|*/__tests__/*|*/fixtures/*|*/.git/*) return 0 ;;
    */LICENSE|*/NOTICE.md|*/MERGE_INVENTORY.md|*/UPSTREAM_SYNC.md|*.test.*|*.spec.*|*.tsbuildinfo) return 0 ;;
    */apps/server/schema/expo.graphql|*/issue-tracker-linear/schema/linear.graphql) return 0 ;;
    # Third-party @cursor/sdk MCP domain catalog lists "posthog.com" alongside linear.app/notion.com/prisma.io.
    */node_modules/@cursor/sdk/dist/*/977.js) return 0 ;;
    # ACP integration test fixture, launched by AcpAdapterV2.test.ts.
    */apps/server/scripts/acp-mock-agent.ts) return 0 ;;
  esac
  return 1
}

scan() {
  local status=0
  rg --no-config -i -a -n -o -H -e "$pattern" "$@" || status=$?
  case $status in
    0) touch "$failed" ;;
    1) ;;
    *) return "$status" ;;
  esac
}

scan_member() {
  local member=$1
  if allowed "$member"; then cat >/dev/null; return; fi
  printf '.\n' >> "$count"
  scan - | while IFS= read -r match; do printf '%s:%s:%s\n' "$archive" "$member" "${match#<stdin>:}"; done
}
export -f allowed scan scan_member
export pattern

scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
export count=$scratch/count failed=$scratch/failed
: > "$count"

for target in "${paths[@]}"; do
  if [[ ! -e $target ]]; then
    printf 'banned-endpoints: target does not exist: %s\n' "$target" >&2; exit 2
  fi
  target=${target#./}
  skip_deps=0
  if ((artifact == 0)); then
    case /${target#"$root"/}/ in
      */node_modules/*|*/dist/*|*/release/*|*/artifacts/*) ;;
      /apps/server/*|/apps/web/*|/apps/desktop/*|/apps/mobile/*|/apps/mobile-nitro/*|/packages/*|/native/*) skip_deps=1 ;;
    esac
  fi
  if allowed "$target"; then continue; fi
  if [[ -d $target ]]; then
    globs=(--glob '!**/{.git,.gradle,.expo,docs,__tests__,fixtures}/**' --glob '!**/scripts/guardrails/**')
    if ((skip_deps)); then
      globs+=(--glob '!**/{node_modules,target,dist,release,artifacts,deps}/**' --glob '!**/*.{tgz,tar.gz,zip,apk,aab,ipa}')
    fi
    rc=0
    rg --no-config --files --hidden --no-ignore --follow -0 "${globs[@]}" -- "$target" > "$scratch/files" || rc=$?
    ((rc <= 1)) || exit "$rc"
  else
    printf '%s\0' "$target" > "$scratch/files"
  fi
  while IFS= read -r -d '' path; do
    if allowed "$path"; then continue; fi
    export archive=$path
    case ${path,,} in
      *.zip|*.apk|*.aab|*.ipa)
        unzip -Z -1 "$path" > "$scratch/members"
        while IFS= read -r member; do
          [[ $member == */ ]] && continue
          escaped=${member//\[/[[]}
          escaped=${escaped//\*/\\*}
          escaped=${escaped//\?/\\?}
          unzip -p "$path" "$escaped" | scan_member "$member" >&3
        done < "$scratch/members"
        ;;
      *.tar|*.tgz|*.tbz|*.tbz2|*.txz|*.tzst|*.tar.gz|*.tar.bz2|*.tar.xz|*.tar.zst)
        tar --extract --file "$path" --to-command="$BASH -o pipefail -c 'scan_member \"\$TAR_FILENAME\"'" >&3
        ;;
      *) printf '%s\0' "$path" ;;
    esac
  done 3>&1 < "$scratch/files" > "$scratch/regular"
  if [[ -s $scratch/regular ]]; then
    printf '.\n' >> "$count"
    xargs -0 "$BASH" -c 'scan -- "$@"' scan-files < "$scratch/regular"
  fi
done

if [[ ! -s $count ]]; then
  printf 'banned-endpoints: FAIL: no source or artifact files scanned\n' >&2; exit 2
fi
if [[ -e $failed ]]; then
  printf 'banned-endpoints: FAIL: banned endpoint or identifier found\n' >&2; exit 1
fi
printf 'banned-endpoints: PASS\n'

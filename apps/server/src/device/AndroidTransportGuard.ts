// agent-device 0.21.41 launches adb [-P port] -s serial on the daemon host.
// A console port can be reused between the last inventory read and this exec.
// Preserve discovery and unleased targets; never retry a missing transport by serial.
export const androidTransportGuard = `#!/bin/sh
set -eu
PATH=$CANICODE_ADB_PATH
export PATH
dir=\${0%/*}
port=
if [ "\${1-}" = -P ]; then port=$2; shift 2; fi
if [ "\${1-}" = -s ]; then
  case "$2" in */*) exit 1 ;; esac
  pin="$dir/pin-$2"
  if [ -e "$pin" ]; then
    read -r transport owner < "$pin"
    case "$transport" in ''|*[!0-9]*) exit 1 ;; esac
    shift 2
    set -- -t "$transport" "$@"
  fi
fi
if [ -n "$port" ]; then set -- -P "$port" "$@"; fi
exec adb "$@"
`;

// Executed through the selected host's runner. A stale teardown must never
// remove another binding's pin. The Fragpipe claim spans both operations.
export const transportPin = `set -eu
cd "$1"
[ -x ./adb ]
case "$2" in ''|*/*) exit 1 ;; esac
file="pin-$2"
if [ "$5" = bind ]; then
  umask 077
  printf '%s %s\\n' "$3" "$4" > "$file.$$"
  mv -f "$file.$$" "$file"
else
  read -r transport owner < "$file"
  [ "$owner" = "$4" ] && [ "$transport" = "$3" ] || exit 1
  rm "$file"
fi`;

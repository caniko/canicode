#!/usr/bin/env bash
# Use a fresh, disposable graphical login per case, with jq, curl and an X11 clipboard (xclip) or macOS.
# CANICODE_DISPOSABLE=1 bash verify-installers.sh clean NEW
# CANICODE_DISPOSABLE=1 bash verify-installers.sh upgrade NEW TAURI TAURI_VERSION TAURI_SHA256
# For Nix use local store paths and the hex SHA-256 of the baseline NAR. For Tauri provide
# TAURI_SERVER_BIN if the matching baseline CLI is not already on PATH.
set -euo pipefail
fail() { echo "installer verification: $*" >&2; exit 1; }
repo=$(cd "$(dirname "$0")/../.." && pwd)
notices() {
  local name source=$repo/assets/notices
  for name in APACHE-2.0.txt MIT.txt THIRD_PARTY_NOTICES.md GPUI-Kit-LICENSE-APACHE GPUI-LICENSE-APACHE \
    Inter-LICENSE.txt FiraMono-LICENSE SIL-OFL-1.1.txt Lucide-LICENSE Provider-Icons-sources.json \
    AccessKit-LICENSE-APACHE AccessKit-LICENSE-MIT AccessKit-LICENSE.chromium AccessKit-SOURCE \
    PIERRE-LICENSE PIERRE-NOTICE.md Unicode-3.0.txt libp2p-swarm-LICENSE-MIT \
    KaTeX-fonts-NOTICE.txt RaTeX-MIT.txt Pelago-MIT.txt Ghostty-LICENSE Ghostty-VERSION Wasmtime-LICENSE; do
    [[ -s $source/$name ]] || fail "missing notice: $name"
  done
  diff -r "$source" "$1" || fail 'notices differ'
}
if [[ ${1:-} == notices ]]; then notices "${2:?}"; exit 0; fi

mode=${1:-}
new=${2:-}
old=${3:-}
previous=${4:-}
digest=${5:-}
stable='^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'
case $mode in
  clean) [[ $# == 2 ]] || fail 'clean NEW' ;;
  upgrade)
    [[ $# == 5 && -n $old && $previous =~ $stable && $digest =~ ^[a-f0-9]{64}$ ]] ||
      fail 'upgrade requires NEW TAURI TAURI_VERSION TAURI_SHA256 from the trusted baseline release'
    [[ $old != "$new" && -e $old ]] || fail 'missing or identical baseline' ;;
  *) fail 'expected clean or upgrade' ;;
esac
[[ -e $new ]] || fail 'missing candidate'
family() {
  case $1 in
    *.deb) echo deb ;; *.rpm) echo rpm ;; *.AppImage) echo image ;;
    *.dmg|*.app.zip) echo mac ;; /nix/store/*-canicode-desktop-*) echo nix ;;
    *) fail 'unsupported installer' ;;
  esac
}
kind=$(family "$new")
if [[ $mode == upgrade ]]; then
  [[ $(family "$old") == "$kind" ]] || fail 'not a same-family upgrade'
  if [[ $kind == nix ]]; then hash=$(nix hash path --base16 "$old"); else hash=$(shasum -a 256 < "$old"); fi
  [[ ${hash%% *} == "$digest" ]] || fail 'wrong Tauri baseline digest'
fi
case "$(uname -sm):$kind" in
  'Linux x86_64:deb'|'Linux x86_64:rpm'|'Linux x86_64:image'|'Linux aarch64:nix')
    [[ -n ${DISPLAY:-} && -n ${DBUS_SESSION_BUS_ADDRESS:-} ]] || fail 'need a graphical Linux login' ;;
  'Darwin arm64:mac') [[ $(stat -f %Su /dev/console) == "$(id -un)" ]] || fail 'need the console login' ;;
  *) fail 'wrong native session' ;;
esac
[[ ${CANICODE_DISPOSABLE:-} == 1 && $EUID != 0 && -t 0 ]] || fail 'requires an attended disposable login'
profile=$HOME/.canicode-v2
data=$profile/userdata
app=$HOME/Applications/Canicode.app
image=$HOME/Applications/Canicode.AppImage
entry=$HOME/.local/share/applications/Canicode.desktop
for path in "$profile" "$app" /Applications/Canicode.app "$image" "$entry" /usr/bin/canicode-desktop; do
  [[ ! -e $path && ! -L $path ]] || fail "not a clean login: $path"
done
unset CANICODE_HOME CANICODE_SERVER_BIN CANICODE_NATIVE_BIN
work=$(mktemp -d)
mount=$work/mount
cleanup() {
  if [[ $kind == mac && -d $mount/Canicode.app ]]; then hdiutil detach "$mount"; fi
  rm -rf "$work"
}
trap cleanup EXIT

# Version comes from the payload, never the download filename. Tauri AppImages have no
# mandatory version field, so the trusted digest binds their release version above.
prepare() {
  local file=$1 role=$2 dest=$work/$2 plist scheme
  mkdir "$dest"
  case $kind in
    deb)
      [[ $(dpkg-deb -f "$file" Package) == canicode && $(dpkg-deb -f "$file" Architecture) == amd64 ]] || fail 'deb identity'
      version=$(dpkg-deb -f "$file" Version) ;;
    rpm)
      [[ $(rpm -qp --qf '%{NAME}:%{ARCH}:%{EPOCHNUM}' "$file") == canicode:x86_64:0 ]] || fail 'rpm identity'
      version=$(rpm -qp --qf '%{VERSION}' "$file") ;;
    mac)
      if [[ $file == *.dmg ]]; then
        hdiutil attach -readonly -nobrowse -mountpoint "$mount" "$file"
        ditto "$mount/Canicode.app" "$dest/Canicode.app"
        hdiutil detach "$mount"
      else
        ditto -x -k "$file" "$dest"
      fi
      plist=$dest/Canicode.app/Contents/Info.plist
      [[ $(plutil -extract CFBundleIdentifier raw "$plist") == dev.canicode.desktop ]] || fail 'bundle ID'
      version=$(plutil -extract CFBundleShortVersionString raw "$plist")
      [[ $(plutil -extract CFBundleVersion raw "$plist") == "$version" ]] || fail 'bundle version'
      for scheme in canicode t3code; do
        plutil -extract CFBundleURLTypes json -o - "$plist" | jq -e --arg s "$scheme" 'any(.[].CFBundleURLSchemes[]; . == $s)' >/dev/null
      done ;;
    image)
      install -m755 "$file" "$dest/Canicode.AppImage"
      (cd "$dest" && ./Canicode.AppImage --appimage-extract >/dev/null)
      prefix=$dest/squashfs-root/usr
      [[ -x $prefix/bin/canicode-desktop ]] || fail 'AppImage executable'
      if [[ $role == baseline ]]; then version=$previous; else version=$(<"$prefix/share/canicode-desktop/version"); fi ;;
    nix)
      [[ -d $file && $file =~ ^/nix/store/[a-z0-9]{32}-canicode-desktop-[0-9.]+$ ]] || fail 'not a desktop store path'
      nix-store -q --hash "$file" >/dev/null
      version=${file##*-canicode-desktop-} ;;
  esac
  [[ $version =~ $stable ]] || fail 'missing or invalid release version'
}
prepare "$new" candidate
candidate=$version
if [[ $mode == upgrade ]]; then
  prepare "$old" baseline
  [[ $version == "$previous" ]] || fail 'Tauri version mismatch'
  awk -v a="$previous" -v b="$candidate" 'BEGIN {split(a,x,"[.]"); split(b,y,"[.]");
    for (i=1;i<=3;i++) if (x[i]+0 != y[i]+0) exit !(x[i]+0 < y[i]+0); exit 1}' || fail 'not a newer version'
fi

install_release() {
  local file=$1 role=$2
  prefix=/usr
  case $kind in
    deb)
      sudo dpkg -i -- "$file"
      [[ $(dpkg-query -W -f='${Version}' canicode) == "$version" ]] || fail 'installed deb version' ;;
    rpm)
      sudo rpm -U -- "$file"
      [[ $(rpm -q --qf '%{VERSION}' canicode) == "$version" ]] || fail 'installed rpm version' ;;
    mac)
      mkdir -p "$HOME/Applications"
      if [[ -d $app ]]; then mv "$app" "$work/replaced"; fi
      mv "$work/$role/Canicode.app" "$app"
      prefix=$app/Contents/Resources
      [[ $(lipo -archs "$app/Contents/MacOS/canicode-desktop") == arm64 ]] || fail 'app architecture' ;;
    image)
      mkdir -p "$HOME/Applications"
      install -m755 "$work/$role/Canicode.AppImage" "$image"
      prefix=$work/$role/squashfs-root/usr ;;
    nix)
      nix-env -p "$work/profile" -i "$file"
      prefix=$work/profile
      [[ $prefix/bin/canicode-desktop -ef $file/bin/canicode-desktop ]] || fail 'Nix profile did not switch' ;;
  esac
  if [[ $role == candidate && ( $kind == image || $kind == nix ) ]]; then
    mkdir -p "$(dirname "$entry")"
    if [[ $kind == image ]]; then
      sed "s|^Exec=canicode-desktop |Exec=\"$image\" |" "$work/$role/squashfs-root/Canicode.desktop" > "$entry"
    else
      sed "s|^Exec=canicode-desktop |Exec=\"$prefix/bin/canicode-desktop\" |" "$prefix/share/applications/canicode-desktop.desktop" > "$entry"
    fi
    update-desktop-database "$(dirname "$entry")"
  fi
  if [[ $role == candidate ]]; then
    notices "$prefix/share/doc/canicode-desktop"
    if [[ $kind == mac ]]; then
      for exe in canicode canicode-native; do
        [[ $(lipo -archs "$app/Contents/MacOS/$exe") == arm64 ]] || fail "$exe architecture"
      done
      codesign --verify --deep --strict "$app"
    else
      [[ -x $prefix/bin/canicode-native && -x $prefix/bin/canicode-server ]] || fail 'missing server or helper'
      [[ $(<"$prefix/share/canicode-desktop/version") == "$candidate" ]] || fail 'installed version'
      for scheme in canicode t3code; do
        [[ $(xdg-mime query default "x-scheme-handler/$scheme") == Canicode.desktop ]] || fail "wrong $scheme handler"
      done
    fi
  fi
}

confirm() {
  local reply
  read -r -p "$1 [type yes] " reply
  [[ $reply == yes ]] || fail "$1"
}
app_pid() {
  # Linux comm truncates at 15 bytes; makeWrapper runs .canicode-desktop-wrapped.
  ps -axww -o pid=,comm= | awk '/(^|[ /])(canicode-deskto(p)?|[.]canicode-deskt(op-wrapped)?)$/ {print $1}'
}
connected() {
  local origin id
  origin=$(jq -er 'select(.host == "127.0.0.1" and (.port | type == "number")) | "http://127.0.0.1:\(.port)"' "$data/server.json")
  id=$(<"$data/environment-id")
  [[ -n $id ]] || fail 'empty environment ID'
  curl -fsS --noproxy '*' --max-time 5 "$origin/.well-known/t3/environment" |
    jq -e --arg v "$version" --arg id "$id" '.serverVersion == $v and .environmentId == $id' >/dev/null
}
launch() {
  [[ -z $(app_pid) ]] || fail 'existing desktop process'
  case $kind in
    mac)
      if [[ -n ${CANICODE_SERVER_BIN:-} ]]; then
        open --env "CANICODE_SERVER_BIN=$CANICODE_SERVER_BIN" "$app"
      else
        open "$app"
      fi ;;
    image) "$image" >"$work/desktop.log" 2>&1 & ;;
    *) "$prefix/bin/canicode-desktop" >"$work/desktop.log" 2>&1 & ;;
  esac
  confirm "Canicode $version rendered a usable, connected workspace?"
  pid=$(app_pid)
  [[ $pid =~ ^[0-9]+$ ]] || fail 'expected exactly one desktop process'
  connected
}
quit_app() {
  confirm 'Quit Canicode completely (not just hide its window). Has it exited?'
  [[ -z $(app_pid) ]] || fail 'desktop still running'
}
seed() {
  confirm 'Create a thread, enter a draft, then copy its thread link. Done?'
  read -r -p 'Paste the thread link: ' link
  [[ $link =~ ^(canicode|t3code)://threads/[^/?#[:space:]]+/[^/?#[:space:]]+$ ]] || fail 'expected a thread link'
  [[ -O $profile && -O $data && -O $profile/.product-identity && $(<"$profile/.product-identity") == canicode ]] || fail 'profile ownership'
  cp "$data/environment-id" "$work/identity"
  printf 'installer-%s\n' "$RANDOM" > "$work/seed"
  cp "$work/seed" "$data/installer-seed"
}
preserved() {
  [[ -O $profile && -O $data && -O $profile/.product-identity && -O $data/statev2.sqlite && -s $data/statev2.sqlite ]] || fail 'profile or database ownership'
  printf 'canicode\n' | cmp - "$profile/.product-identity"
  cmp "$work/identity" "$data/environment-id"
  cmp "$work/seed" "$data/installer-seed"
}

case $kind in
  deb) if dpkg-query -W canicode >/dev/null 2>&1; then fail 'existing deb'; fi ;;
  rpm) if rpm -q canicode >/dev/null; then fail 'existing rpm'; fi ;;
esac
if [[ $mode == upgrade ]]; then
  install_release "$old" baseline
  if [[ -n ${TAURI_SERVER_BIN:-} ]]; then export CANICODE_SERVER_BIN=$TAURI_SERVER_BIN; fi
  launch
  seed
  quit_app
  unset CANICODE_SERVER_BIN
  preserved
fi
version=$candidate
install_release "$new" candidate
launch
if [[ $mode == clean ]]; then seed; else confirm 'The Tauri thread and draft survived the upgrade?'; fi
preserved
nonce=canicode-$RANDOM-$RANDOM
confirm "Type $nonce in the composer, verify the rendered text, select just that text and copy it. Done?"
if [[ $kind == mac ]]; then copied=$(pbpaste); else copied=$(xclip -selection clipboard -o); fi
[[ $copied == "$nonce" ]] || fail 'typed text did not round-trip'
for scheme in canicode t3code; do
  confirm 'Switch to another thread before URL handoff. Ready?'
  url=$scheme://${link#*://}
  if [[ $kind == mac ]]; then open "$url"; else xdg-open "$url"; fi
  confirm "$scheme opened the seeded thread in the original window without a second instance?"
  [[ $(app_pid) == "$pid" ]] || fail 'URL handoff changed the running instance'
  connected
done
quit_app
launch
confirm 'The same thread and user data rendered after relaunch?'
quit_app
preserved
shasum -a 256 "$data/statev2.sqlite" > "$work/database.sha256"
case $kind in
  deb) sudo dpkg --remove canicode ;;
  rpm) sudo rpm -e canicode ;;
  mac) rm -r "$app" ;;
  image) rm "$image" "$entry" ;;
  nix) nix-env -p "$work/profile" -e canicode-desktop; rm "$entry" ;;
esac
if [[ $kind == image || $kind == nix ]]; then update-desktop-database "$(dirname "$entry")"; fi
case $kind in
  mac) [[ ! -e $app ]] || fail 'app remains' ;;
  image) [[ ! -e $image && ! -e $entry ]] || fail 'AppImage remains' ;;
  nix) [[ ! -e $entry && ! -e $prefix/share/applications/canicode-desktop.desktop && ! -e $prefix/bin/canicode-desktop && ! -e $prefix/bin/canicode-server && ! -e $prefix/bin/canicode-native ]] || fail 'profile files remain' ;;
  *) [[ ! -e $prefix/bin/canicode-desktop && ! -e $prefix/bin/canicode-server && ! -e $prefix/bin/canicode-native && ! -e $prefix/share/applications/Canicode.desktop ]] || fail 'package files remain' ;;
esac
preserved
shasum -a 256 -c "$work/database.sha256"
echo "PASS: $kind $mode $candidate (profile retained)"

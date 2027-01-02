#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../../.."
umask 022
export LC_ALL=C
[[ $(uname -s) == Linux ]] || exit 1
[[ ${APP_VERSION:?} =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] || exit 1

stage() {
  local bin=$1 prefix=$2 size
  local server_bin=$bin/canicode-server
  if [[ ! -x $server_bin && -x $bin/canicode ]]; then server_bin=$bin/canicode; fi
  install -Dm755 "$bin/canicode-gpui" "$prefix/bin/canicode-desktop"
  install -m755 "$bin/canicode-native" "$prefix/bin/canicode-native"
  install -m755 "$server_bin" "$prefix/bin/canicode-server"
  mkdir -p "$prefix/share/"{applications,doc/canicode-desktop,canicode-desktop}
  printf '%s\n' "$APP_VERSION" > "$prefix/share/canicode-desktop/version"
  cp -R assets/notices/. "$prefix/share/doc/canicode-desktop/"
  chmod -R a+rX "$prefix/share/doc/canicode-desktop"
  bash packaging/desktop/verify-installers.sh notices "$prefix/share/doc/canicode-desktop"
  for size in 32 128 256 512; do
    install -Dm644 "assets/brand/generated/icon-$size.png" \
      "$prefix/share/icons/hicolor/${size}x$size/apps/canicode-desktop.png"
  done
  # Tauri uses the product name for the desktop file and its kebab case for both package names.
  cat > "$prefix/share/applications/Canicode.desktop" <<'ENTRY'
[Desktop Entry]
Type=Application
Name=Canicode
Exec=canicode-desktop %U
Icon=canicode-desktop
Terminal=false
Categories=Development;
MimeType=x-scheme-handler/canicode;x-scheme-handler/t3code;
X-AppImage-Name=Canicode
X-Canicode-BundleId=dev.canicode.desktop
ENTRY
  desktop-file-validate "$prefix/share/applications/Canicode.desktop"
}

case "$(uname -m):${1:-installers}" in
  aarch64:nix)
    store=$(nix build --no-update-lock-file --no-link --print-out-paths .#candidate-canicode-desktop)
    "$store/bin/canicode-server" --version | awk -v v="$APP_VERSION" 'END { exit ($NF != v && $NF != "v" v) }'
    bash packaging/desktop/verify-installers.sh notices "$store/share/doc/canicode-desktop"
    mkdir -p release-desktop
    printf '%s\n' "$store" > release-desktop/aarch64-linux.store-path
    nix copy --to "file://$PWD/release-desktop/cache" "$store"
    exit 0 ;;
  x86_64:installers) ;;
  *) echo 'Expected native x86_64 installers or aarch64 Nix' >&2; exit 1 ;;
esac

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
root=$work/AppDir
prefix=$root/usr
release=$PWD/release-desktop
mkdir -p "$release"
stage "${CANICODE_BIN_DIR:-target/x86_64-unknown-linux-gnu/release}" "$prefix"
for exe in "$prefix"/bin/*; do
  readelf -h "$exe" | grep -F 'Advanced Micro Devices X86-64' >/dev/null
  if ldd "$exe" | grep 'not found'; then exit 1; fi
done

mkdir "$root/DEBIAN"
cat > "$root/DEBIAN/control" <<EOF
Package: canicode
Version: $APP_VERSION
Architecture: amd64
Maintainer: Canicode <noreply@canicode.dev>
Section: devel
Priority: optional
Depends: libc6 (>= 2.39), libgcc-s1, libstdc++6, libx11-6, libxcb1, libxkbcommon-x11-0, libfontconfig1, libvulkan1, libgtk-3-0t64, libayatana-appindicator3-1, libssl3t64, libasound2t64, libdbus-1-3, xdg-utils
Description: Canicode native desktop, server and helper
EOF
dpkg-deb --root-owner-group --build "$root" "$release/Canicode_${APP_VERSION}_amd64.deb"
rm "$root/DEBIAN/control"
rmdir "$root/DEBIAN"

cat > "$work/canicode.spec" <<'SPEC'
Name: canicode
Version: %{app_version}
Release: 1
Summary: Canicode native desktop, server and helper
License: MIT
Requires: libxkbcommon-x11, vulkan-loader, xdg-utils
%global debug_package %{nil}
%global __brp_compress %{nil}
%description
Canicode native desktop, server and helper
%install
mkdir -p "%{buildroot}"
cp -a "%{_topdir}/AppDir/usr" "%{buildroot}/"
%files
%defattr(-,root,root,-)
/usr/bin/canicode-desktop
/usr/bin/canicode-native
/usr/bin/canicode-server
/usr/share/applications/Canicode.desktop
/usr/share/icons/hicolor/*/apps/canicode-desktop.png
/usr/share/canicode-desktop
/usr/share/doc/canicode-desktop
SPEC
rpmbuild -bb --define "_topdir $work" --define "_dbpath $work/rpmdb" --define "app_version $APP_VERSION" "$work/canicode.spec"
cp "$work/RPMS/x86_64/canicode-$APP_VERSION-1.x86_64.rpm" "$release/"

cp "$prefix/share/applications/Canicode.desktop" "$root/Canicode.desktop"
cp "$prefix/share/icons/hicolor/512x512/apps/canicode-desktop.png" "$root/canicode-desktop.png"
ln -s canicode-desktop.png "$root/.DirIcon"
cat > "$root/AppRun" <<'RUN'
#!/bin/sh
set -eu
export CANICODE_SERVER_BIN="$APPDIR/usr/bin/canicode-server"
export CANICODE_NATIVE_BIN="$APPDIR/usr/bin/canicode-native"
exec "$APPDIR/usr/bin/canicode-desktop" "$@"
RUN
chmod 755 "$root/AppRun"
curl -fsSL --retry 3 https://github.com/AppImage/type2-runtime/releases/download/20251108/runtime-x86_64 -o "$work/runtime"
echo "2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d  $work/runtime" | sha256sum -c -
mksquashfs "$root" "$work/image" -root-owned -noappend -no-progress -comp zstd
image=$release/Canicode-$APP_VERSION-x86_64.AppImage
cat "$work/runtime" "$work/image" > "$image"
chmod 755 "$image"
unsquashfs -o "$(stat -c %s "$work/runtime")" -d "$work/squashfs-root" "$image" usr/share/doc >/dev/null
bash packaging/desktop/verify-installers.sh notices "$work/squashfs-root/usr/share/doc/canicode-desktop"

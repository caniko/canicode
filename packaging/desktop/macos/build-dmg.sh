#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../../.."
umask 022
[[ $(uname -s) == Darwin && $(uname -m) == arm64 ]] || { echo 'Apple Silicon required' >&2; exit 1; }
[[ ${APP_VERSION:?} =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] || exit 1
mode=${1:-unsigned}
[[ $mode == unsigned || $mode == sign ]] || exit 1
bin=${CANICODE_BIN_DIR:-target/aarch64-apple-darwin/release}
work=$(mktemp -d)
image=$work/image
app=$image/Canicode.app
mac=$app/Contents/MacOS
out=$app/Contents/Resources
keychain=$work/signing.keychain-db
cleanup() {
  if [[ -f $keychain ]]; then security delete-keychain "$keychain"; fi
  rm -rf "$work"
}
trap cleanup EXIT
mkdir -p "$mac" "$out/share/doc/canicode-desktop" release-desktop
install -m755 "$bin/canicode-gpui" "$mac/canicode-desktop"
install -m755 "$bin/canicode" "$mac/canicode"
install -m755 "$bin/canicode-native" "$mac/canicode-native"
for exe in "$mac"/*; do
  [[ $(lipo -archs "$exe") == arm64 ]] || { echo "Not arm64: $exe" >&2; exit 1; }
done
ln -s canicode "$mac/canicode-server"
install -m644 assets/brand/generated/canicode.icns "$out/icon.icns"
cp -R assets/notices/. "$out/share/doc/canicode-desktop/"
chmod -R a+rX "$out/share/doc/canicode-desktop"
bash packaging/desktop/verify-installers.sh notices "$out/share/doc/canicode-desktop"
sed "s/@VERSION@/$APP_VERSION/g" packaging/desktop/macos/Info.plist > "$app/Contents/Info.plist"
plutil -lint "$app/Contents/Info.plist"
ln -s /Applications "$image/Applications"

sign() {
  codesign --force --keychain "$keychain" --sign "$APPLE_SIGNING_IDENTITY" --timestamp --options runtime "$1"
}
notarize() {
  xcrun notarytool submit "$1" --apple-id "$APPLE_ID" --password "$APPLE_PASSWORD" \
    --team-id "$APPLE_TEAM_ID" --wait --output-format json | jq -e '.status == "Accepted"'
  xcrun stapler staple "$2"
  xcrun stapler validate "$2"
}
if [[ $mode == sign ]]; then
  : "${APPLE_CERTIFICATE:?}" "${APPLE_CERTIFICATE_PASSWORD:?}" "${APPLE_SIGNING_IDENTITY:?}"
  : "${APPLE_ID:?}" "${APPLE_PASSWORD:?}" "${APPLE_TEAM_ID:?}"
  password=$(openssl rand -hex 32)
  security create-keychain -p "$password" "$keychain"
  security unlock-keychain -p "$password" "$keychain"
  security set-keychain-settings -lut 3600 "$keychain"
  (umask 077; printf '%s' "$APPLE_CERTIFICATE" | base64 -D > "$work/signing.p12")
  security import "$work/signing.p12" -k "$keychain" -P "$APPLE_CERTIFICATE_PASSWORD" -T /usr/bin/codesign
  rm "$work/signing.p12"
  unset APPLE_CERTIFICATE APPLE_CERTIFICATE_PASSWORD
  security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$password" "$keychain" >/dev/null
  sign "$mac/canicode-native"
  sign "$mac/canicode"
  sign "$app"
  codesign --verify --deep --strict "$app"
  ditto -c -k --keepParent "$app" "$work/notary.zip"
  notarize "$work/notary.zip" "$app"
else
  codesign --force --sign - "$app"
fi
base=release-desktop/Canicode-$APP_VERSION-arm64
ditto -c -k --keepParent "$app" "$base.app.zip"
hdiutil create -ov -volname Canicode -srcfolder "$image" -format UDZO "$base.dmg"
if [[ $mode == sign ]]; then
  sign "$base.dmg"
  notarize "$base.dmg" "$base.dmg"
fi
hdiutil verify "$base.dmg"

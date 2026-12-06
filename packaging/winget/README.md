# WinGet manifests

The CLI release workflow uploads manifests for `Caniko.Canicode`. They describe the runnable Windows CLI ZIPs, not the standalone `canicode-native` downloads.

To regenerate the manifests from a release's `SHA256SUMS`:

```sh
node packaging/winget/generate-manifests.mjs --version 0.1.13 \
  --checksums release-cli/SHA256SUMS --output-dir winget-manifests
```

The manifests point to `canicode.exe` inside each ZIP's versioned directory. WinGet installs the extracted runtime together and exposes `canicode` as the command alias. To check the manifests on Windows, run `winget validate --manifest winget-manifests`.

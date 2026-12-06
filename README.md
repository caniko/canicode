# Canicode (C²)

<img src="./assets/brand/canicode-logo.svg" width="80" height="80" alt="Canicode C² logo" />

**Canicode is an independent, unofficial fork. It is not affiliated with, endorsed by, or maintained by T3 Tools, Inc.** See the [upstream trademark policy](./TRADEMARK.md) and [attribution notice](./NOTICE.md).

Canicode gives coding agents a shared interface for working in local Git repositories and connecting from another device. Its desktop architecture uses Tauri v2, native PTY sessions, and a WireGuard-bound transport for native remote connections.

## CLI

The npm package is `@canicode/cli`. It provides `canicode` and `c2` and keeps its default profile in `~/.canicode-v2`, separate from other installations. See [Canicode releases](https://github.com/caniko/canicode/releases) for available builds.

## Development

Use `nix develop` to enter the Harbor-based flake development shell. To regenerate app icons, see the [brand asset guide](./assets/README.md).

Source code is licensed under the [MIT License](./LICENSE).

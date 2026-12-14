# Canicode (C²)

<img src="./assets/brand/canicode-logo.svg" width="80" height="80" alt="Canicode C² logo" />

**Canicode is an independent, unofficial fork. It is not affiliated with, endorsed by, or maintained by T3 Tools, Inc.** See the [upstream trademark policy](./TRADEMARK.md) and [attribution notice](./NOTICE.md).

Canicode gives coding agents a shared interface for working in local Git repositories and connecting from another device. Its desktop architecture uses Tauri v2, native PTY sessions, and a WireGuard-bound transport for native remote connections.

## CLI

The npm package is `@canicode/cli`. It provides `canicode` and `c2` and keeps its default profile in `~/.canicode-v2`, separate from other installations. See [Canicode releases](https://github.com/caniko/canicode/releases) for available builds.

## Home Manager

Import `canicode.homeManagerModules.default` to publish an environment theme:

```nix
programs.canicode = {
  enable = true;
  themes.night = {
    name = "Night";
    appearance = "dark";
    canvas = "#111";
    accent = "#adf";
  };
  settings.defaultTheme = "night";
};
```

With `theme-broker.homeModules.default` and a broker selection, use
`themeBroker.targets.canicode.backend = "generated"` instead of declaring
`themes.night` and `settings.defaultTheme`. An explicit default wins.
Web and desktop clients adopt the default once per change. Restarting the
service leaves a later local choice alone.

Activation and service startup update writable preferences under `homeDir`
(default `~/.canicode-v2`). Use `settings`, `clientSettings` and `keybindings`
for non-secret preferences. `settingsFile` names a private JSON file outside
the Nix store whose values override `settings`. Removing a declaration stops
managing it without deleting existing data.

## Development

Use `nix develop` to enter the Harbor-based flake development shell. To regenerate app icons, see the [brand asset guide](./assets/README.md).

Source code is licensed under the [MIT License](./LICENSE).

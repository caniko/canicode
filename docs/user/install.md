# Install Canicode

Canicode runs coding agents on your computer or server. Install it on the machine where your agents will run, then connect from the desktop, web, or mobile app.

## Requirements

You need at least one authenticated coding agent before starting a thread. Set up providers from the [Welcome page](./welcome-page.md) or **Settings → Providers**.

## Command line

Install the `canicode` command with the script for your platform:

```bash
# macOS / Linux
curl -fsSL https://raw.githubusercontent.com/caniko/canicode/main/scripts/install.sh | sh
```

```powershell
# Windows (PowerShell)
irm https://raw.githubusercontent.com/caniko/canicode/main/scripts/install.ps1 | iex
```

Set `CANICODE_CHANNEL=nightly` for nightly builds or `CANICODE_VERSION=<version>` to pin a release. To try the CLI without installing it globally, run `npx @canicode/cli@latest` (requires Node.js).

| Task                          | Command                                                                      |
| ----------------------------- | ---------------------------------------------------------------------------- |
| Start server and open web app | `canicode` (or `canicode ./my-project`)                                        |
| Start server without browser  | `canicode serve`                                                              |
| Set up remote access          | `canicode up` ([Remote access](./remote-access.md))                            |
| Run in the background         | `canicode service install` ([Background service](./background-service.md))    |
| Update                        | `canicode update`                                                             |
| Reclaim database space        | `canicode doctor` ([Details](./background-service.md#reclaim-database-space))   |
| Uninstall                     | `canicode uninstall`                                                          |

If a server is already running, connect with `canicode pair` or pass a separate `--base-dir`. Run `canicode --help` for all commands.

## Desktop app

Download the build for your platform from [Canicode releases](https://github.com/caniko/canicode/releases). If you use Nix, the project flake provides `canicode-cli` and `canicode-desktop` packages.

## Mobile app

Get the Android APK from [Canicode releases](https://github.com/caniko/canicode/releases). The mobile app [connects to a server on another machine](./remote-access.md).

- If the mobile app crashes on launch, open **Settings → Diagnostics** on the next launch to copy recent startup crash reports.

## Providers

Open **Settings → Providers** (web or desktop), select the environment, and enable the providers you use. Installation and sign-in always happen on the **environment's machine**.

| Provider         | Install and authenticate                                                                                                 | Guide                                     |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------- |
| **Codex**        | Connect with ChatGPT in Settings, or install [Codex CLI](https://developers.openai.com/codex/cli) and run `codex login`. | [Codex](./providers-codex.md)             |
| **Claude**       | Install [Claude Code](https://claude.com/product/claude-code) and run `claude auth login`.                               | [Claude](./providers-claude.md)           |
| **Grok Build**   | Enable Grok Build and sign in in Settings, or set `CURSOR_API_KEY`.                                                      | [Grok Build](./providers-grok.md)         |
| **Antigravity**  | Install managed runtime and sign in with Google in Settings.                                                             | [Antigravity](./providers-antigravity.md) |
| **OpenCode**     | Install [OpenCode](https://opencode.ai) and run `opencode auth login`.                                                   | [OpenCode](./providers-opencode.md)       |
| **Kiro**         | Install [Kiro CLI](https://kiro.dev/docs/cli/) and run `kiro-cli login`.                                                 | [Kiro](./providers-kiro.md)               |
| **Pi**           | Install [Pi](./providers-pi.md) (Node.js 22.19+) and run `pi` → `/login`.                                                | [Pi](./providers-pi.md)                   |
| **Muse Code**    | Install [Muse Code](https://dev.meta.ai/docs/muse-code) and run `muse login`.                                            | [Muse Code](./providers-muse.md)          |
| **fx**           | Install [fx](https://fx.sh) and run `fx login`.                                                                          | [fx](./providers-fx.md)                   |
| **ACP Registry** | Add GitHub Copilot and other agents in **Settings → Providers → Add provider → Show more**.                              | [ACP](./providers-acp.md)                 |

- **Binary path**: If a CLI isn't on the server's `PATH` (common with version managers), set **Binary path** in the provider's settings.
- **Updates**: Click **Update now** on outdated provider cards (supports Homebrew, mise `latest`, npm/pnpm/Yarn/Bun/Volta/Vite+, or the CLI's own updater; update Nix, Chocolatey, or pinned mise installs manually).
- **Multiple instances**: Add extra provider instances for separate accounts, API keys, or custom endpoints (mark secret env vars as sensitive).

### Provider check timeouts

If a working CLI times out during Canicode's readiness check, increase its probe deadline (in milliseconds) in the server's environment (or systemd override / `service.env`) and restart:

```bash
T3CODE_CODEX_PROBE_TIMEOUT_MS=60000 T3CODE_CLAUDE_PROBE_TIMEOUT_MS=60000 canicode serve
```

| Provider     | Environment variable                   |
| ------------ | -------------------------------------- |
| Codex        | `T3CODE_CODEX_PROBE_TIMEOUT_MS`        |
| Claude       | `T3CODE_CLAUDE_PROBE_TIMEOUT_MS`       |
| Grok Build   | `T3CODE_CURSOR_PROBE_TIMEOUT_MS`       |
| Antigravity  | `T3CODE_ANTIGRAVITY_PROBE_TIMEOUT_MS`  |
| Kiro         | `T3CODE_KIRO_PROBE_TIMEOUT_MS`         |
| fx           | `T3CODE_FX_PROBE_TIMEOUT_MS`           |
| Pi           | `T3CODE_PI_PROBE_TIMEOUT_MS`           |
| Muse Code    | `T3CODE_MUSE_PROBE_TIMEOUT_MS`         |
| OpenCode     | `T3CODE_OPENCODE_PROBE_TIMEOUT_MS`     |
| ACP Registry | `T3CODE_ACP_REGISTRY_PROBE_TIMEOUT_MS` |

## Next steps

- [User guide index](./README.md): overview of the app.
- [Working with threads](./thread-sidebar.md): start tasks and organize parallel work.
- [Permission modes](./permission-modes.md): control when agents ask before acting.
- [Remote access](./remote-access.md): connect from another device.
- [Updates](./updating.md): keep apps, servers, and providers up to date.

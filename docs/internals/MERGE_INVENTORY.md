# Canicode (`C²`) Merge Inventory & Pinned Dependency Manifest

This document records the exact upstream base, fork extraction pins, and external `caniko` infrastructure pins used to assemble Canicode.

## 1. Upstream & Fork Git Pins

| Source | Repository | Ref / Tag | Exact Commit SHA | Effect Pin | Notes |
| --- | --- | --- | --- | --- | --- |
| **Upstream Base** | `https://github.com/pingdotgg/t3code.git` | `v0.1.14` | `c0eed7328db2609e5a535be704e90638aef1c111` | `4.2.0` | Latest stable release tag; matches TestFlight iOS client (`eb1265b8e58db14dbb8f050bb71321eb1da1382e`) Effect `4.2.0` catalog pin. |
| **Upstream Head (ref)** | `https://github.com/pingdotgg/t3code.git` | `upstream/main` | `840467d1e61d7736806bfcff16b2e595f571877b` | `4.2.0` | Reference only; Canicode aligns to stable tag `v0.1.14`. |
| **S2Code Foundation** | `https://github.com/shuv1337/s2code.git` | `s2code/main` | `07f100a40db03faf381d68427fb757b922be4b72` | `4.2.0` | Merge-base vs `v0.1.14`: `c0eed7328db2609e5a535be704e90638aef1c111`. Port isolated home/profile (`~/.canicode-v2`, `CANICODE_HOME`), persistent server lifecycle, and `@canicode/cli` packaging; exclude Electron launcher, Apple Watch (`watch*.ts`), `infra/relay`, `apps/mobile-nitro`, and devil-terminal branding. |
| **K-code (`omp` + UX)** | `https://github.com/zt-hky/k-code.git` | `kcode/main` | `6f8e65aabe9b04aa3ba354dd9b6f0b1cf648d302` | `4.2.0` | Merge-base vs `v0.1.14`: `29840822c24219eb497f8114f1ed68f2ccefaf62`. Key commits: `b41136cf6ff` (OMP, Agent Hub, Full Transcript Mode, local Settings Sync), `6343f4b6481` (Web Push, OMP transcripts), `9dc32bdaa21` (Loop Mode), `2267c322514` + `cfebbfb54c9` + `ec8402ef1a8` (ACP registry overlays, optional Cloudflare Access), `c1dc1a0727b` (`CLI_RELEASE_ARCHIVES`), `e119f52063c` (Ocean Blue theme only; isolate branding/defaults). |
| **M3Code (Android + `omp` fixes + Audit)** | `https://github.com/MiaAI-Lab/m3code.git` | `m3code/main` | `b04a1049af3a1d33ac37f7da6d01d90894575278` | `4.1.5` | Merge-base vs `v0.1.14`: `5d02075446d2058c8a12fedf4110ec1cc0234551`. Selective port only (keep `4.2.0` Effect contracts): `fix/omp-task-subagent-cards` (`7512e0641fc1b1ca4ff9df8c84ff4a5fc59e0f84`, `b0d67b1d1053508904c2862c714b70665cb1f915`, `37658dd2463122cced692fe73aed826bdfb0378b`), `.github/workflows/mobile-android-apk.yml` + Android pipeline, and `docs/user/network-calls.md`. |

### Explicit M3Code Exclusions (Local-Inference Gateway)

Do NOT port:
- `apps/server/src/inference/**`
- `apps/server/src/persistence/InferenceRequests*`
- `apps/server/src/persistence/Migrations/081_InferenceRequests.ts`
- `packages/contracts/src/inference.ts`
- `packages/provider-core/src/server/inferenceGateway.ts`
- Gateway provider adapters (`codexGateway*`, `gateway*`, `gatewayExtensionSource.ts`)
- Local-inference hunks in `server.ts`, `http.ts`, `ws.ts`, `Migrations.ts`, `McpSessionRegistry.ts`, `ProviderSessionManager.ts`, `clientRpcPermissions.ts`, `rpc.ts`, OpenCode V2 adapter, Pi `mcpInjection.ts`, and mobile `Stack.tsx` (commits `b71cbe71e97`, `8f69a3c4615`, `b6d4dde6596`, `3a80768120d`).

## 2. External `caniko` Infrastructure Pins

| Dependency | Canonical Source | Exact Pinned Revision | Key Verified Interfaces |
| --- | --- | --- | --- |
| **Harbor** | `git+https://github.com/caniko/harbor.git` (with submodules) | `198818eea03ed3d8817c0534fbc706bdc834ecbd` (`feat/canicode-helpers`) | `harbor.lib.rust.{mkToolchain,mkCross,mkCrossPackages,mkTauriNativeLibraries,mkTauriPackage,mkReleaseArchive,mkReleaseBundle}`; `harbor.lib.javascript.node.{mkNodeBinary,mkNodeDevShell,mkPnpmExePackage,readPnpmVersion,readPnpmHashes,mkPnpmDeps}`; `harbor.lib.android.{mkAndroidSdk,mkExpoAndroidApk}`; `harbor.lib.core.mkGuardrailCheck`; `harbor.lib.pins.macosSdk.storePath`; `harbor.devShells.${system}.ci`; `harbor.inputs.{nixpkgs,nixpkgs-darwin,treefmt-nix,git-hooks}`. |
| **Harbor Components** | Git submodules in the Harbor pin above | `harbor-js@a61e1f3c51`<br>`harbor-rs@8bc6651265`<br>`harbor-android@fe7cc6268c`<br>`harbor-meta@c3a9059165` | Canicode consumes these components through the `harbor` flake input. |
| **Simit** | Pinned in `harbor.devShells.${system}.ci` (`github:caniko/simit`) | `4c6841cce19327927ea8a8f6e856276dd5c878f0` (v0.21.0) | `simit init ci --platform github --check --diff`; schema keys `[ci]`, `[ci.nix_build]`, `[flake]`, `[release.artifacts]`, `[winget]`. |
| **Piying (`piying-rs`)** | `https://github.com/caniko/piying-rs` | `23ceb0d7b1338c4926083071c14e77bc65fcca6c` (`piying` `0.3.1`) | `default-features = false`, features `["macros", "tracing", "rkyv", "rkyv-codec", "remote"]`. **Important:** Do NOT enable `remote-quic` or `remote-registry` directly because `remote-quic` pulls `remote-tcp` -> `remote-registry` -> `libp2p/kad` (Kademlia DHT). Use `piying` `remote` + `rkyv-codec` (`PiyingRkyvCodec`) with a caller-owned WireGuard-bound `libp2p` QUIC swarm (`quic` + `tokio` + `request-response`, zero `kad`, zero `mdns`, zero `hickory-proto`) and explicit `PeerId` allowlist admission. |

## 3. Protocol & Compatibility Baseline

- Target Effect catalog version: `4.2.0` (`pnpm-workspace.yaml`).
- `packages/contracts` changes MUST be strictly additive against `c0eed7328db2609e5a535be704e90638aef1c111` (`v0.1.14`).
- Preserved wire endpoints for official T3 iOS app & Canicode Android APK: `server.getConfig`, `/pair#token=...`, `/oauth/token`, DPoP verification, and Ghostty PTY WebSocket framing.

## 4. Integration on `main`

| Workstream | Commit on `main` | Changes retained |
| --- | --- | --- |
| A | `c1dd1af2c093753d01b7caefdb7dc22be04be254` | Harbor, Simit, Canicode release coordinates and isolated runtime home. |
| B | `ac8366b4ec5acef60391926a45aac068a7935e6e` | Native sidecar, WireGuard route verification, peer links and Tauri. |
| C | `265074fe00d93c29d4da738804243088c1afe2f8` | Oh My Pi, Web Push, client settings and CLI release archives. |
| D | `2ffd34694407ff6bb450de70c537a66551d9f831` | Privacy defaults, SQLite retention and guardrails. Incoming head: `11260aa1b117895e53727f7aa3eecbcf81b0d689`. |

| Conflict | Resolution |
| --- | --- |
| `cli/install.ts` | Retained the standalone Canicode and `@canicode/cli` instructions. |
| `cloud/servicePreflight.ts` and `cloud/servicePreflight.test.ts` | Retained exact-version Canicode recovery instructions and home selection. |
| `persistence/Migrations.ts` | Web Push remains 131; deleted-thread cleanup ledgers are 132. The build head follows the manifest. |
| `server.ts` | Retained the Web Push notifier and native client layers alongside disabled hosted CloudLink and relay tracing and no-op analytics. |
| `apps/server/vite.config.ts` | Kept the Canicode build channel; removed hosted relay, auth and tracing defines. |
| `apps/web/src/branding.ts` | Canicode branding is unchanged; download links require explicit configuration. |
| `packages/ssh/src/tunnel.ts` | Kept Canicode archive and mirror recovery instructions. |

SQLite maintenance uses bounded native IPC when the sidecar advertises support.
The server fallback and the native hard-delete transaction share the same SQL
recipe so retention, replay, and resource-cleanup rules do not diverge.

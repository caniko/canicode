# Upstream sync

Use [MERGE_INVENTORY.md](./MERGE_INVENTORY.md) as the pin and exclusion list and [upstream-watch.json](./upstream-watch.json) as the machine-readable watch policy. The mobile compatibility baseline is upstream `v0.1.14` at `c0eed7328db2609e5a535be704e90638aef1c111`, with Effect `4.2.0`.

## Operating model (`policyVersion: 2`)

Canicode separates fork-unique maintenance from upstream `t3code` stable-tag upgrades into four ordered stages. Stages 1–3 run on a 4-day fork-sync cadence; Stage 4 runs strictly last so fork conflict resolutions are already settled before a `t3code` tag jump.

### Stages 1–3: Fork-Sync Cycle (`m3code -> k-code -> s2code`)

1. **Order and scope:** Process forks strictly in sequence — **Stage 1 `m3code` -> Stage 2 `k-code` -> Stage 3 `s2code`** — porting fork-unique commits only (never bulk-merging upstream `t3code` history through a fork).
2. **Cadence and PR shape:** Run every 4 days and land the batch in a single integration PR on `sync/forks-<YYYY-MM-DD>`.
3. **Exclusions:** Keep Effect at `4.2.0` (including the lockfile). Apply the [M3Code local-inference gateway exclusions](./MERGE_INVENTORY.md#explicit-m3code-exclusions-local-inference-gateway) and drop Apple Watch, `apps/mobile-nitro`, `infra/relay`, `apps/marketing`, Electron packaging/autoUpdater, hosted defaults, telemetry, and upstream `node-pty`.
4. **`deferred:needs-t3-<tag>` rule:** Only when a fork-unique `shuv1337/s2code` change fails solely because it depends on APIs or refactors introduced in a newer `t3code` stable tag, mark it `deferred:needs-t3-<tag>` instead of pulling partial upstream `main` commits into the fork batch. Revisit it during the Stage 4b wave for that tag.
5. **Range-receipt settlement:** Settle fork sync batches by recording range receipts (`<oldTip>..<newTip>`) rather than per-commit ticket churn once the `sync/forks-<YYYY-MM-DD>` PR merges.

### Stage 4a: `t3code` Security Fast Lane

- Triggered on a 4-hour GHSA/CVE interrupt loop for `pingdotgg/t3code` (and watched forks).
- Cherry-picks minimal security fixes directly onto Canicode without waiting for the next stable tag or Stage 1–3 cadence.
- Triggers `SEC` review automatically when changes touch `securityMandatoryPathGlobs` in [upstream-watch.json](./upstream-watch.json).

### Stage 4b: `t3code` Milestone Wave Lane

- **Stable release tags only:** Jump directly from the current baseline watermark to the latest stable `t3code` tag (for example `v0.1.14 -> v0.1.17`). Do not merge `upstream/main` or nightly tags.
- **Strictly last (Stage 4 Last Advantage):** Start a milestone wave only after Stages 1–3 (`m3code -> k-code -> s2code`) are settled. Because `s2code` and `m3code` often already resolved non-hosted and fork conflicts across the target tag range, their watch refs provide direct conflict-resolution hints.
- **Preflight work order:** Run [wave-preflight.ts](../../scripts/upstream/wave-preflight.ts) read-only before waking `software-lead` so the wave begins with a pre-bucketed, guardrail-checked work order instead of raw commits:

  ```bash
  pnpm tsx scripts/upstream/wave-preflight.ts \
    --base-tag v0.1.14 \
    --target-tag v0.1.17 \
    --canicode-ref origin/main \
    --s2code-ref refs/canicode-watch/s2code/main \
    --m3code-ref refs/canicode-watch/m3code/main \
    --json-out /tmp/wave-preflight-v0.1.17.json \
    --md-out /tmp/wave-preflight-v0.1.17.md
  ```

- **Auto-exclusion and guardrails:** The preflight analyzer bulk-skips `.repos/**`, `apps/watch/**`, `apps/mobile-nitro/**`, `infra/relay/**`, `apps/marketing/**`, Electron packaging/`autoUpdater`, M3 local-inference gateway paths, and iOS-only paths (`deferred: awaiting an iOS maintainer`), then checks:
  - Mobile contract compatibility against `packages/contracts/contract-snapshot.v0.1.14.json` and `scripts/guardrails/check-mobile-contract.ts` (additive changes need no snapshot refresh; breaking removals, renames, tighter request decoders, or closed-union additions require a compatibility path and explicit approval — never rewrite the old snapshot to turn CI green).
  - Effect `4.2.0` catalog/override/`package.json` pins.
  - SQLite migrations under `apps/server/src/persistence/Migrations/**`, direct migration ID collisions against Canicode's custom migrations, and SQLite retention overlays.
  - Zero-egress, auth, DPoP, secrets, telemetry, hosted relay, agent feedback, and voice-call surfaces.
  - Canix packaging, Tauri desktop, Rust/Piying sidecar, Harbor/Simit/Nix, Web Push, and OMP/ACP overlays.
  - Cross-company merge-gate preview (`securityReviewRequired` -> `SEC`, `platformReviewRequired` -> `CAN`) evaluated read-only from `docs/internals/upstream-watch.json`.
- **Subsystem packet dispatch:** Partition 100% of remaining active files into 6 packets (`server/orchestration`, `providers/acp/omp`, `web/ui`, `mobile/android`, `desktop/tauri`, `shared/tests`), ranked by Canicode divergence hotspots (`baseTag..canicodeHead`) and annotated with `s2code`/`m3code` hints. `software-lead` dispatches 3–6 `software-junior` packets targeting a single wave branch `sync/t3code-<tag>`.
- **Host custody CLI (`canicode-upstream-watch` / `scripts/upstream/integrate.ts`):** Thin host custody entrypoint supports `--migrate-v2` (one-time v1 ledger archival), `--manifest <path>` with optional `--skip-wave` (ingest and open bounded cycle/fast-lane tickets without bypassing private-mirror wave preflight), `--preflight-json <path>` (deliver verified `WavePreflightReport` snapshots), `--defer <candidateId> --needs-tag <vX.Y.Z>` (record a post-baseline `shuv1337/s2code` wave deferral), and `--integrate` (package and sign tested linked worktrees via `Ready-Worktree: <branch> <base-sha> <worktree-path>` or publish pre-signed `Ready: <branch> <full-head-sha>` branches, gate, merge, and settle consolidated `sync/forks-*` and `sync/t3code-*` PRs without per-commit `auto/canicode-*` synthesis).
- **Watermark advancement:** Advance the `canicodeBaseline` watermark in [upstream-watch.json](./upstream-watch.json) and record the new stable tag and commit in [MERGE_INVENTORY.md](./MERGE_INVENTORY.md) only inside the qualified `sync/t3code-<tag>` wave PR. To verify the original mobile baseline capture before any approved cutover, run `node scripts/guardrails/check-mobile-contract.ts --capture-baseline | diff -u packages/contracts/contract-snapshot.v0.1.14.json -`.

## Refresh infrastructure pins

- **Harbor:** Set the `github:caniko/harbor/<commit>` input to the reviewed SHA; run `nix flake update harbor`. Review the `flake.lock` diff for unexpected transitive changes and check the Harbor component interfaces listed in the inventory. Use its CI dev shell so Simit comes from the pinned input.
- **Piying:** Set the `caniko/piying-rs` dependency to the reviewed `rev` and refresh the owning workspace lock with `cargo update -p piying --manifest-path <workspace-Cargo.toml>`. Keep `default-features = false` and the inventory's `remote`/`rkyv-codec` transport setup. No `remote-quic`, `remote-registry`, mDNS, Kademlia (`kad`), or `hickory-proto`. QUIC stays on the caller-owned WireGuard-bound swarm with an explicit peer allowlist.
- **Simit:** From the pinned CI shell, run `simit init ci --platform github` and review the generated changes. Then run `simit init ci --platform github --check --diff`; commit the generator input and matching generated CI together. Keep the Nix check installables in the generated CI configuration, not handwritten workflow patches.

## Qualify the exact candidate

Run `nix flake check --no-update-lock-file` after the flake wires in `nix/checks.nix`. Pass the shipped package outputs to the check module and supply `packages.canicode-server` or `serverEntry` for the runtime gate. Run the same checks directly to diagnose failures:

```bash
scripts/guardrails/check-banned-endpoints.sh
scripts/guardrails/check-banned-endpoints.sh -- /path/to/unpacked-release
node scripts/guardrails/check-mobile-contract.ts
scripts/guardrails/check-piying-features.sh --require-manifests
scripts/guardrails/check-zero-bloat.sh
scripts/guardrails/check-zero-egress.sh --server-cmd /path/to/packaged/canicode
```

Scan unpacked release contents as well as source: searching an archive's compressed bytes is not a bundle scan. The scanner exempts documentation, test fixtures and the generated Expo schema; there are no blanket JSON or package-manifest exemptions. The Piying Nix check reads manifests and locks without fetching; run the direct check with Cargo and a populated offline cache to verify feature resolution. The egress smoke uses fresh state and a Node preload in the Nix sandbox. Outside Nix it also uses an isolated network namespace when available. Preload-only results cover Node network calls, not native subprocess networking.

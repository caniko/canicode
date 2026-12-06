# Upstream sync

Use [MERGE_INVENTORY.md](./MERGE_INVENTORY.md) as the pin and exclusion list. The mobile baseline is upstream `v0.1.14` at `c0eed7328db2609e5a535be704e90638aef1c111`, with Effect `4.2.0`.

## Port the next stable tag

1. Fetch the exact upstream release tag. Resolve and record its commit; do not merge `upstream/main`.

   ```bash
   tag=vX.Y.Z # replace with the next stable release
   git fetch https://github.com/pingdotgg/t3code.git "refs/tags/$tag:refs/tags/$tag"
   next=$(git rev-parse "$tag^{commit}")
   git diff --stat c0eed7328db2609e5a535be704e90638aef1c111 "$next"
   git diff c0eed7328db2609e5a535be704e90638aef1c111 "$next" -- pnpm-workspace.yaml packages/contracts
   ```

2. Port reviewed changes on a sync branch. Keep Effect at `4.2.0`, including the lockfile. The [M3Code local-inference gateway exclusions](./MERGE_INVENTORY.md#explicit-m3code-exclusions-local-inference-gateway) still apply to mixed hunks. Do not bring back hosted defaults, telemetry, Electron, or the upstream PTY package to resolve conflicts.
3. Run the existing mobile snapshot check before touching the baseline. Additive changes need no snapshot refresh. A removed or renamed key, a tighter decoder, or a changed wire method requires a compatibility path and approval for any client cutover; do not rewrite the old snapshot to turn CI green. To verify the original capture, run `node scripts/guardrails/check-mobile-contract.ts --capture-baseline | diff -u packages/contracts/contract-snapshot.v0.1.14.json -`. If a separately approved release establishes a new baseline, extract it from that release's immutable Git object and retain checks for supported older clients.
4. Record the new stable tag and commit in the inventory after qualification.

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

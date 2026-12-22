// @effect-diagnostics nodeBuiltinImport:off -- Use the scanner's POSIX glob semantics for PR paths.
import * as NodePath from "node:path";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import policy from "../../docs/internals/upstream-watch.json" with { type: "json" };
import type { WatchConfig } from "../upstream-watch.ts";
import { type Ledger, one } from "./ledger.ts";
import type { Wave } from "./paperclip.ts";
import { Commands, ensure, parse, repo, sha256 } from "./runtime.ts";

const gitCommand = Effect.fn("Port.git")(function* (args: string[]) {
  const cwd = yield* Config.String("CANICODE_CHECKOUT");
  const PATH = yield* Config.String("PATH");
  return yield* (yield* Commands).run(
    "git",
    [
      "--no-replace-objects",
      "-c",
      "maintenance.auto=false",
      "-c",
      "fetch.recurseSubmodules=false",
      ...args,
    ],
    {
      cwd,
      env: {
        PATH,
        GIT_TERMINAL_PROMPT: "0",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
      },
    },
  );
});
export const git = (...args: string[]) => gitCommand(args).pipe(Effect.map(({ output }) => output));
export const oid = Effect.fn("Port.oid")(function* (...args: string[]) {
  const value = (yield* git(...args)).toString().trim();
  yield* ensure(/^[a-f0-9]{40}$/.test(value), "expected a single Git object");
  return value;
});
const remote = `https://github.com/${repo}.git`;
export const fetchOrigin = (branch: string) =>
  git(
    "fetch",
    "--no-tags",
    "--no-write-fetch-head",
    "--no-prune",
    remote,
    `+refs/heads/${branch}:refs/remotes/origin/${branch}`,
  );
export const receiveBranch = Effect.fn("Port.receiveBranch")(function* (
  branch: string,
  head: string,
  base: string,
  config: WatchConfig,
  wave?: Wave,
) {
  const ref = `refs/heads/${branch}`;
  const hosted = (yield* git("ls-remote", "--refs", remote, ref)).toString().split("\t")[0];
  if (hosted === head) yield* fetchOrigin(branch);
  else {
    yield* ensure(
      (yield* oid("rev-parse", "--verify", ref)) === head,
      "junior handoff does not match local branch",
    );
  }
  yield* git("merge-base", "--is-ancestor", base, head);
  const required = yield* inspectDiff(base, head, config, wave);
  if (hosted !== head) {
    // Never force a hosted branch or publish a different local tip after review.
    yield* git("verify-commit", head);
    yield* git("-c", "credential.helper=!gh auth git-credential", "push", remote, `${head}:${ref}`);
    yield* fetchOrigin(branch);
  }
  yield* ensure(
    (yield* oid("rev-parse", `refs/remotes/origin/${branch}`)) === head,
    "hosted branch moved",
  );
  return required;
});

const policyPath = "docs/internals/upstream-watch.json";
const inventoryPath = "docs/internals/MERGE_INVENTORY.md";
const fixedPolicy = (config: WatchConfig) =>
  JSON.stringify({
    ...config,
    canicodeBaseline: { effectVersion: config.canicodeBaseline.effectVersion },
  });
export const inventory = Effect.fn("Port.inventory")(function* (
  db: Ledger,
  base: string,
  now: number,
) {
  yield* ensure(!one(db, "SELECT 1 FROM run_history_gap"), "incomplete scan history");
  yield* ensure(!one(db, "SELECT 1 FROM missing_artifacts LIMIT 1"), "missing scan artifacts");
  const scan = one<{ watermark: string }>(db, "SELECT watermark FROM last_scan");
  const age = now - Date.parse(scan?.watermark ?? "");
  yield* ensure(
    age >= 0 && age < policy.forkSyncCadenceDays * 86400000,
    "no recent successful scan",
  );
  const current = yield* parse<WatchConfig>(yield* git("show", `${base}:${policyPath}`));
  yield* ensure(
    fixedPolicy(current) === fixedPolicy(policy as WatchConfig),
    "upstream watch policy changed; qualify before publication",
  );
  return { cutoff: scan!.watermark, policy: current };
});

export function requiredIntakes(paths: string[], config: WatchConfig) {
  const match = (globs: string[]) =>
    paths.filter((p) => globs.some((g) => NodePath.posix.matchesGlob(p, g)));
  return {
    SEC: match(config.classificationRules.securityMandatoryPathGlobs),
    CAN: match(config.classificationRules.platformCoordinationPathGlobs),
  };
}

export const inspectDiff = Effect.fn("Port.inspectDiff")(function* (
  base: string,
  head: string,
  config: WatchConfig,
  wave?: Wave,
) {
  const paths = (yield* git("diff-tree", "-r", "--no-renames", "--name-only", "-z", base, head))
    .toString()
    .split("\0")
    .slice(0, -1);
  yield* ensure(
    paths.length &&
      !paths.some((p) =>
        config.hunkExclusions.some((r) =>
          r.pathGlobs.some((g) => NodePath.posix.matchesGlob(p, g)),
        ),
      ),
    "empty diff or excluded files in consolidated PR",
  );
  if (wave) {
    yield* ensure(
      paths.includes(policyPath) &&
        paths.includes(inventoryPath) &&
        config.canicodeBaseline.upstreamTag === wave.base_tag &&
        config.canicodeBaseline.upstreamCommit === wave.base_commit,
      "wave must update both baseline files from the settled base",
    );
    const next = yield* parse<WatchConfig>(yield* git("show", `${head}:${policyPath}`));
    yield* ensure(
      fixedPolicy(next) === fixedPolicy(config),
      "wave cannot change the approved watch policy",
    );
    const inventory = (yield* git("show", `${head}:${inventoryPath}`)).toString();
    const row = inventory
      .split("\n")
      .find((line) => /^\|\s*\*\*Upstream Base\*\*\s*\|/.test(line))
      ?.split("|");
    yield* ensure(
      next.canicodeBaseline.upstreamTag === wave.target_tag &&
        next.canicodeBaseline.upstreamCommit === wave.target_commit &&
        row?.[3]?.trim() === `\`${wave.target_tag}\`` &&
        row[4]?.trim() === `\`${wave.target_commit}\``,
      "incorrect wave baseline or inventory",
    );
    for (const [tag, sha] of [
      [wave.base_tag, wave.base_commit],
      [wave.target_tag, wave.target_commit],
    ] as const) {
      yield* ensure(
        (yield* oid("rev-parse", `refs/canicode-watch/t3code/tags/${tag}^{commit}`)) === sha,
        "wave tag moved",
      );
    }
  } else
    yield* ensure(
      !paths.includes(policyPath) && !paths.includes(inventoryPath),
      "fork cycle must not change the wave baseline",
    );
  return requiredIntakes(paths, config);
});

// Pin the hosted flake evaluation and the Linux builds of banned-endpoints,
// mobile-contract, piying-features, zero-bloat and zero-egress. Never evaluate
// a proposed flake on the custody host.
export const guardrails = Effect.fn("Port.guardrails")(function* (head: string) {
  const job = yield* git("show", `${head}:.github/workflows/canicode-guardrails.yml`);
  const matrix = yield* git("show", `${head}:.github/workflows/nix-builds.yaml`);
  const checks = yield* git("show", `${head}:nix/checks.nix`);
  yield* ensure(
    sha256(job) === "edea6e07a1439c40719f8188621fab9333492b51639712288bb53d8e82a93704" &&
      sha256(matrix) === "595dbd9d9e6765760836a4506e76386e2269be0af577cf6bdee7b59dfe1ec582" &&
      sha256(checks) === "8d74688dec433ae64319feb2e54ecbd97e59fea8e0a82781babfbe1227fa5a42",
    "hosted nix flake check guardrails changed; requalify before merging",
  );
});

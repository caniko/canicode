// @effect-diagnostics nodeBuiltinImport:off -- Use the scanner's POSIX glob semantics and lstat containment checks.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import policy from "../../docs/internals/upstream-watch.json" with { type: "json" };
import type { WatchConfig } from "../upstream-watch.ts";
import { type Ledger, one } from "./ledger.ts";
import type { Wave } from "./paperclip.ts";
import { Commands, ensure, failure, parse, repo, setting, sha256 } from "./runtime.ts";

const gitCommand = Effect.fn("Port.git")(function* (
  args: string[],
  extraEnv?: Record<string, string>,
) {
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
        ...extraEnv,
      },
    },
  );
});
export const git = (...args: string[]) => gitCommand(args).pipe(Effect.map(({ output }) => output));
const gpgEnv = Effect.fn("Port.gpgEnv")(function* () {
  const gnupgHome = yield* setting("CANICODE_AGENT_GNUPGHOME");
  return gnupgHome ? { GNUPGHOME: gnupgHome } : undefined;
});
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
    const verifyEnv = yield* gpgEnv();
    yield* gitCommand(["verify-commit", head], verifyEnv);
    const signingKey = yield* setting("CANICODE_AGENT_SIGNING_KEY");
    if (verifyEnv && signingKey) {
      const primary = (yield* gitCommand(["log", "-1", "--format=%GP", head], verifyEnv)).output
        .toString()
        .trim();
      yield* ensure(
        primary.toUpperCase() === signingKey.toUpperCase(),
        "commit signature fingerprint mismatch",
      );
    }
    yield* git("-c", "credential.helper=!gh auth git-credential", "push", remote, `${head}:${ref}`);
    yield* fetchOrigin(branch);
  }
  yield* ensure(
    (yield* oid("rev-parse", `refs/remotes/origin/${branch}`)) === head,
    "hosted branch moved",
  );
  return required;
});

const verifyWorktreeContainment = Effect.fn("Port.verifyWorktree")(function* (
  checkout: string,
  worktreeRoot: string,
  worktreePath: string,
) {
  yield* ensure(
    NodePath.isAbsolute(worktreePath) && NodePath.isAbsolute(worktreeRoot),
    "worktree handoff requires absolute worktree and root paths",
  );
  const real = (target: string, label: string) =>
    Effect.try({
      try: () => NodeFS.realpathSync(target),
      catch: () => failure(`invalid ${label}`),
    });
  const realCheckout = yield* real(checkout, "Canicode checkout");
  const realRoot = yield* real(worktreeRoot, "worktree root");
  const realWorktree = yield* real(worktreePath, "handoff worktree");
  yield* ensure(
    realWorktree === worktreePath &&
      NodePath.dirname(realWorktree) === realRoot &&
      realWorktree !== realCheckout,
    "handoff worktree is outside the isolated worktree root",
  );
  const commonRaw = (yield* gitCommand([
    "-C",
    realCheckout,
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  ])).output
    .toString()
    .trim();
  const common = yield* real(commonRaw, "Canicode common Git dir");
  const marker = NodePath.join(realWorktree, ".git");
  const markerStat = yield* Effect.try({
    try: () => NodeFS.lstatSync(marker),
    catch: () => failure("handoff worktree is missing .git marker"),
  });
  yield* ensure(markerStat.isFile(), "handoff worktree is not a linked worktree");
  const record = yield* Effect.try({
    try: () => NodeFS.readFileSync(marker, "utf8").trim(),
    catch: () => failure("unreadable worktree .git marker"),
  });
  yield* ensure(record.startsWith("gitdir: "), "invalid worktree .git marker");
  const gitdir = yield* real(record.slice("gitdir: ".length), "worktree gitdir");
  yield* ensure(
    NodePath.dirname(gitdir) === NodePath.join(common, "worktrees"),
    "worktree does not belong to Canicode checkout",
  );
  const backlink = yield* Effect.try({
    try: () => NodeFS.readFileSync(NodePath.join(gitdir, "gitdir"), "utf8").trim(),
    catch: () => failure("unreadable worktree backlink"),
  });
  yield* ensure(backlink === marker, "worktree backlink mismatch");
  const commondirRel = yield* Effect.try({
    try: () => NodeFS.readFileSync(NodePath.join(gitdir, "commondir"), "utf8").trim(),
    catch: () => failure("unreadable worktree commondir"),
  });
  const resolvedCommon = yield* real(NodePath.resolve(gitdir, commondirRel), "worktree commondir");
  yield* ensure(resolvedCommon === common, "worktree common Git directory mismatch");
  for (const stateFile of [
    "MERGE_HEAD",
    "REBASE_HEAD",
    "CHERRY_PICK_HEAD",
    "rebase-merge",
    "rebase-apply",
  ]) {
    yield* ensure(
      !NodeFS.existsSync(NodePath.join(gitdir, stateFile)),
      "worktree has an incomplete Git operation",
    );
  }
  return { realWorktree, gitdir };
});

const verifyAgentSignature = Effect.fn("Port.verifyAgentSignature")(function* (
  commitSha: string,
  gnupgHome: string,
  signingKey: string,
) {
  const env = { GNUPGHOME: gnupgHome };
  yield* gitCommand(["verify-commit", commitSha], env);
  const primary = (yield* gitCommand(["log", "-1", "--format=%GP", commitSha], env)).output
    .toString()
    .trim();
  yield* ensure(
    primary.toUpperCase() === signingKey.toUpperCase(),
    "commit signature fingerprint mismatch",
  );
});

export const stageWorktreeBranch = Effect.fn("Port.stageWorktreeBranch")(function* (
  branch: string,
  worktreePath: string,
  base: string,
  config: WatchConfig,
  wave?: Wave,
  folded: string[] = [],
) {
  const fs = yield* FileSystem.FileSystem;
  const checkout = yield* Config.String("CANICODE_CHECKOUT");
  const worktreeRoot = yield* setting("CANICODE_WORKTREE_ROOT");
  const gnupgHome = yield* setting("CANICODE_AGENT_GNUPGHOME");
  const signingKey = yield* setting("CANICODE_AGENT_SIGNING_KEY");
  const signingName = yield* setting("CANICODE_SIGNING_NAME");
  const signingEmail = yield* setting("CANICODE_SIGNING_EMAIL");
  yield* ensure(
    worktreeRoot &&
      gnupgHome &&
      /^[a-fA-F0-9]{40}$/.test(signingKey) &&
      signingName &&
      signingEmail &&
      !/[\r\n<>]/.test(signingName) &&
      !/[\r\n<>]/.test(signingEmail),
    "missing host worktree signing configuration",
  );
  const { realWorktree, gitdir } = yield* verifyWorktreeContainment(
    checkout,
    worktreeRoot,
    worktreePath,
  );
  yield* ensure(
    (yield* oid("--git-dir", gitdir, "rev-parse", "--verify", "HEAD")) === base,
    "worktree HEAD does not match origin/main",
  );
  const normalizedFolded = [...new Set(folded)].sort();
  for (const id of normalizedFolded) {
    yield* ensure(
      /^v2:shuv1337\/s2code:commit:[a-f0-9]{40}$/.test(id),
      "invalid Folded deferral candidate ID",
    );
  }
  const tmp = yield* fs.makeTempDirectoryScoped();
  const indexFile = NodePath.join(tmp, "index");
  const indexEnv = { GIT_INDEX_FILE: indexFile };
  yield* gitCommand(
    ["--git-dir", gitdir, "--work-tree", realWorktree, "read-tree", base],
    indexEnv,
  );
  yield* gitCommand(["--git-dir", gitdir, "--work-tree", realWorktree, "add", "-A"], indexEnv);
  const diffTokens = (yield* gitCommand(
    ["--git-dir", gitdir, "diff-index", "--cached", "--no-renames", "--name-status", "-z", base],
    indexEnv,
  )).output
    .toString()
    .split("\0")
    .slice(0, -1);
  yield* ensure(diffTokens.length > 0 && diffTokens.length % 2 === 0, "empty worktree diff");
  for (let i = 0; i < diffTokens.length; i += 2) {
    const status = diffTokens[i]!;
    const rel = diffTokens[i + 1]!;
    const segments = rel.split("/");
    yield* ensure(
      !rel.startsWith("/") && !segments.includes("..") && !segments.includes(".git"),
      "unsafe path in handoff worktree",
    );
    yield* ensure(
      !isProtectedCiPath(rel),
      "worktree handoff cannot modify GitHub workflows, actions, or pinned guardrail files",
    );
    if (status === "D") continue;
    const abs = NodePath.join(realWorktree, rel);
    const info = yield* Effect.try({
      try: () => NodeFS.lstatSync(abs),
      catch: () => failure("unreadable file in handoff worktree"),
    });
    if (info.isSymbolicLink()) {
      const target = yield* Effect.try({
        try: () => NodeFS.readlinkSync(abs),
        catch: () => failure("unreadable symlink in handoff worktree"),
      });
      const resolved = NodePath.resolve(NodePath.dirname(abs), target);
      yield* ensure(
        !NodePath.isAbsolute(target) &&
          (resolved === realWorktree || resolved.startsWith(`${realWorktree}${NodePath.sep}`)),
        "symlink escapes handoff worktree",
      );
    } else {
      yield* ensure(
        info.isFile() && info.nlink === 1,
        "shared or special file in handoff worktree",
      );
    }
  }
  const treeSha = (yield* gitCommand(["--git-dir", gitdir, "write-tree"], indexEnv)).output
    .toString()
    .trim();
  yield* ensure(/^[a-f0-9]{40}$/.test(treeSha), "failed to write worktree tree");
  yield* ensure(treeSha !== (yield* oid("rev-parse", `${base}^{tree}`)), "empty worktree diff");
  const ref = `refs/heads/${branch}`;
  const custodyRef = `refs/canicode-watch/custody/${branch}`;
  const hostedRaw = (yield* git("ls-remote", "--refs", remote, ref))
    .toString()
    .split("\t")[0]
    ?.trim();
  const hosted = hostedRaw && /^[a-f0-9]{40}$/.test(hostedRaw) ? hostedRaw : undefined;
  const trailersMatch = Effect.fn("Port.trailersMatch")(function* (commitSha: string) {
    if (!wave) return true;
    const marker = (yield* git(
      "log",
      "-1",
      "--format=%(trailers:key=Folded-Snapshot,valueonly)",
      commitSha,
    ))
      .toString()
      .trim();
    if (marker !== "exact") return false;
    const existing = [
      ...new Set(
        (yield* git("log", "-1", "--format=%(trailers:key=Folded,valueonly)", commitSha))
          .toString()
          .split("\n")
          .filter(Boolean),
      ),
    ].sort();
    return (
      existing.length === normalizedFolded.length &&
      existing.every((id, idx) => id === normalizedFolded[idx])
    );
  });
  let head: string | undefined;
  let parents = [base];
  if (hosted) {
    yield* fetchOrigin(branch);
    const baseInHosted = yield* Effect.result(git("merge-base", "--is-ancestor", base, hosted));
    if (
      baseInHosted._tag === "Success" &&
      (yield* oid("rev-parse", `${hosted}^{tree}`)) === treeSha &&
      (yield* trailersMatch(hosted))
    ) {
      head = hosted;
    } else if (baseInHosted._tag === "Success") {
      parents = [hosted];
    } else {
      // Incorporate an advanced origin/main while fast-forwarding the published branch.
      parents = [hosted, base];
    }
  } else {
    const local = yield* Effect.result(oid("rev-parse", "--verify", custodyRef));
    if (local._tag === "Success") {
      const ancestor = yield* Effect.result(
        git("merge-base", "--is-ancestor", base, local.success),
      );
      if (
        ancestor._tag === "Success" &&
        (yield* oid("rev-parse", `${local.success}^{tree}`)) === treeSha &&
        (yield* trailersMatch(local.success))
      ) {
        const verified = yield* Effect.result(
          verifyAgentSignature(local.success, gnupgHome, signingKey),
        );
        if (verified._tag === "Success") head = local.success;
      }
    }
  }
  if (!head) {
    const trailerLines = wave
      ? ["Folded-Snapshot: exact", ...normalizedFolded.map((id) => `Folded: ${id}`)]
      : [];
    const trailerBlock = trailerLines.length ? `\n\n${trailerLines.join("\n")}` : "";
    const message = `${wave ? "feat" : "chore"}(upstream): consolidate ${branch}${trailerBlock}`;
    const created = (yield* gitCommand(
      [
        "-c",
        "gpg.format=openpgp",
        "-c",
        `user.signingkey=${signingKey}`,
        "commit-tree",
        "-S",
        treeSha,
        ...parents.flatMap((p) => ["-p", p]),
        "-m",
        message,
      ],
      {
        GNUPGHOME: gnupgHome,
        GIT_AUTHOR_NAME: signingName,
        GIT_AUTHOR_EMAIL: signingEmail,
        GIT_COMMITTER_NAME: signingName,
        GIT_COMMITTER_EMAIL: signingEmail,
      },
    )).output
      .toString()
      .trim();
    yield* ensure(/^[a-f0-9]{40}$/.test(created), "failed to create signed integration commit");
    yield* verifyAgentSignature(created, gnupgHome, signingKey);
    head = created;
  }
  const required = yield* inspectDiff(base, head, config, wave);
  if (hosted !== head) {
    yield* git("update-ref", custodyRef, head);
    yield* git("-c", "credential.helper=!gh auth git-credential", "push", remote, `${head}:${ref}`);
    yield* fetchOrigin(branch);
  }
  yield* ensure(
    (yield* oid("rev-parse", `refs/remotes/origin/${branch}`)) === head,
    "hosted branch moved",
  );
  return { head, required };
}, Effect.scoped);

const isProtectedCiPath = (filePath: string) => {
  const lower = filePath.toLowerCase();
  return lower === ".github" || lower.startsWith(".github/") || filePath === "nix/checks.nix";
};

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
  yield* ensure(
    !paths.some(isProtectedCiPath),
    "consolidated PR cannot modify GitHub workflows, actions, or pinned guardrail files",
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

// @effect-diagnostics nodeBuiltinImport:off -- Exercises real local Git repositories and a bare mirror.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { assert, it } from "@effect/vitest";
import { scanUpstreams, type WatchConfig } from "./upstream-watch.ts";
import policy from "../docs/internals/upstream-watch.json" with { type: "json" };

const upstreamId = "pingdotgg/t3code";
const forkId = "MiaAI-Lab/m3code";
const main = "refs/heads/main";
const lifecyclePath = "apps/desktop/src/backend/DesktopLocalServerAttach.ts";
const gatewayPath = "packages/contracts/src/inference.ts";

function git(path: string, ...args: string[]) {
  return NodeChildProcess.execFileSync("git", ["-C", path, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function commit(path: string, subject: string, files: Record<string, string>) {
  for (const [file, content] of Object.entries(files)) {
    const target = NodePath.join(path, file);
    NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
    NodeFS.writeFileSync(target, `${content}\n`);
  }
  git(path, "add", "--all");
  git(path, "commit", "-m", subject);
  return git(path, "rev-parse", "HEAD");
}

function fixture() {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "upstream-watch-test-"));
  try {
    const upstream = NodePath.join(root, "upstream");
    const fork = NodePath.join(root, "fork");
    const cacheDir = NodePath.join(root, "cache");
    NodeFS.mkdirSync(upstream);
    git(upstream, "init", "-b", "main");
    function identity(path: string) {
      git(path, "config", "user.name", "Test User");
      git(path, "config", "user.email", "test@example.invalid");
      git(path, "config", "commit.gpgsign", "false");
      git(path, "config", "tag.gpgsign", "false");
      git(path, "config", "core.hooksPath", NodePath.join(root, "no-hooks"));
    }
    identity(upstream);
    const base = commit(upstream, "baseline", { [lifecyclePath]: "base" });
    git(upstream, "tag", "v0.1.14");
    git(root, "clone", upstream, fork);
    identity(fork);
    const config: WatchConfig = {
      schemaVersion: 1,
      policyVersion: policy.policyVersion,
      collectionOrder: [forkId, upstreamId],
      canicodeUrl: upstream,
      forkSyncCadenceDays: 4,
      waveTargetPolicy: "latest-stable-tag",
      canicodeBaseline: { ...policy.canicodeBaseline, upstreamCommit: base },
      hunkExclusions: policy.hunkExclusions,
      classificationRules: policy.classificationRules,
      repositories: {
        [upstreamId]: {
          ...policy.repositories[upstreamId],
          track: "upstream",
          url: upstream,
          initialCursors: { [main]: base },
          order: 2,
        },
        [forkId]: {
          ...policy.repositories[forkId],
          track: "android-omp-audit",
          url: fork,
          initialCursors: { [main]: base },
        },
      },
    };
    return {
      upstream,
      fork,
      cacheDir,
      base,
      config,
      [Symbol.dispose]: () => NodeFS.rmSync(root, { recursive: true, force: true }),
    };
  } catch (error) {
    NodeFS.rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

it("uses the prior fork tip even after upstream takes the fix, and deduplicates watched branches", async () => {
  using f = fixture();
  const initial = await scanUpstreams(f.config, { cacheDir: f.cacheDir, noNetwork: true });
  const fix = commit(f.fork, "fix local lifecycle", { [lifecyclePath]: "fork fix" });
  git(f.fork, "branch", "fix/omp-task-cards");
  git(f.fork, "branch", "unwatched");
  git(f.upstream, "fetch", f.fork, "main");
  git(f.upstream, "merge", "--ff-only", "FETCH_HEAD");
  const result = await scanUpstreams(f.config, {
    cacheDir: f.cacheDir,
    state: initial,
    noNetwork: true,
  });
  assert.deepEqual(result.errors, []);
  assert.isEmpty(result.candidates);
  assert.equal(result.refCursors[forkId]?.[main]?.tip, fix);
  assert.equal(result.refCursors[forkId]?.["refs/heads/fix/omp-task-cards"]?.tip, fix);
});

it("surfaces the combined resolution on an upstream-sync merge", async () => {
  using f = fixture();
  commit(f.fork, "fork lifecycle", { [lifecyclePath]: "fork" });
  commit(f.upstream, "upstream lifecycle", { [lifecyclePath]: "upstream" });
  const prior = await scanUpstreams(f.config, { cacheDir: f.cacheDir, noNetwork: true });
  git(f.fork, "fetch", f.upstream, "main");
  assert.throws(() => git(f.fork, "merge", "--no-edit", "FETCH_HEAD"));
  const merge = commit(f.fork, "sync upstream", { [lifecyclePath]: "new combined resolution" });
  const result = await scanUpstreams(f.config, {
    cacheDir: f.cacheDir,
    state: prior,
    noNetwork: true,
  });
  assert.deepEqual(result.errors, []);
  assert.deepInclude(result.references, {
    repo: forkId,
    merge,
    commits: [],
    paths: [lifecyclePath],
  });
});

it("does not mistake disjoint auth changes for a merge resolution", async () => {
  using f = fixture();
  const auth = "apps/server/src/auth/session.ts";
  const lines = Array.from({ length: 20 }, (_, i) => `// line ${i}`);
  commit(f.upstream, "add session", { [auth]: lines.join("\n") });
  git(f.fork, "pull", "--ff-only", f.upstream, "main");
  commit(f.fork, "fork change", { [auth]: lines.with(18, "// fork").join("\n") });
  commit(f.upstream, "upstream change", { [auth]: lines.with(1, "// upstream").join("\n") });
  git(f.fork, "pull", "--no-rebase", "--no-edit", f.upstream, "main");
  const merge = git(f.fork, "rev-parse", "HEAD");
  const result = await scanUpstreams(f.config, { cacheDir: f.cacheDir, noNetwork: true });
  assert.deepEqual(result.errors, []);
  assert.isFalse(result.references.some((r) => r.merge === merge));
});

it("classifies mixed commits from relevant paths and drops fully excluded commits", async () => {
  using f = fixture();
  const mixed = commit(f.fork, "miscellaneous changes", {
    [gatewayPath]: "excluded",
    "README.md": "kept",
  });
  const excluded = commit(f.fork, "security fix", {
    [gatewayPath]: "excluded again",
    "infra/relay/README.md": "excluded",
  });
  const replacements = "apps/server/src/watchDirectoryReplacements.ts";
  const watchDirectory = commit(f.fork, "watch directory changes", {
    [replacements]: "keep directory replacements",
    "apps/server/src/watch/pairing.ts": "exclude Watch pairing",
  });
  const result = await scanUpstreams(f.config, { cacheDir: f.cacheDir, noNetwork: true });
  assert.deepEqual(result.errors, []);
  assert.deepInclude(
    result.candidates
      .flatMap((c) => (c.kind === "commit" ? c.members : []))
      .find((m) => m.sha === mixed),
    {
      severity: "P1",
      relevantPaths: ["README.md"],
      excludedPaths: [gatewayPath],
      securityReviewRequired: false,
    },
  );
  assert.isFalse(result.candidates.some((c) => c.kind === "commit" && c.sha === excluded));
  assert.deepInclude(
    result.candidates
      .flatMap((c) => (c.kind === "commit" ? c.members : []))
      .find((m) => m.sha === watchDirectory),
    { relevantPaths: [replacements], excludedPaths: ["apps/server/src/watch/pairing.ts"] },
  );
});

it("excludes gateway-only shared-file hunks but keeps adjacent, replacement, or auth changes", async () => {
  using f = fixture();
  const server = "apps/server/src/server.ts";
  const http = "apps/server/src/http.ts";
  const rpc = "packages/contracts/src/rpc.ts";
  const lines = ["const auth = authorize(request);"];
  commit(f.fork, "add server, http, and rpc", {
    [server]: lines.join("\n"),
    [http]: "const untraced = path.startsWith(`${UPLOAD}/`)\n",
    [rpc]: "export const routes = [inferenceGateway, sessionV1];\n",
  });
  const gatewayOnly = commit(f.fork, "wire gateway", {
    [server]: ["const gateway = inferenceGateway(newConfig);", ...lines].join("\n"),
  });
  const adjacentMixed = commit(f.fork, "update server", {
    [server]: [
      "const gateway = inferenceGateway(v3Config);",
      "const auth = authorizeSession(request);",
    ].join("\n"),
  });
  const httpGateway = commit(f.fork, "untrace inference route", {
    [http]: [
      "const untraced = path.startsWith(`${UPLOAD}/`) ||",
      "// Gateway credentials ride in headers; trace inside the gateway.",
      'path.startsWith("/inference/")',
    ].join("\n"),
  });
  const operatorFlip = commit(f.fork, "update server check", {
    [http]: [
      "const untraced = path.startsWith(`${UPLOAD}/`) &&",
      "// Gateway credentials ride in headers; trace inside the local inference gateway.",
      'path.startsWith("/inference/v1")',
    ].join("\n"),
  });
  const rpcReplacement = commit(f.fork, "bump route version", {
    [rpc]: "export const routes = [inferenceGateway, sessionV2];\n",
  });
  commit(f.fork, "empty routes", { [rpc]: "export const routes = (\n  [],\n);\n" });
  const rpcEmptyReplacement = commit(f.fork, "add routes", {
    [rpc]: "export const routes = (\n  [inferenceGateway, sessionV2],\n);\n",
  });
  const result = await scanUpstreams(f.config, { cacheDir: f.cacheDir, noNetwork: true });
  assert.deepEqual(result.errors, []);
  const members = result.candidates.flatMap((c) => (c.kind === "commit" ? c.members : []));
  assert.isFalse(members.some((m) => m.sha === gatewayOnly || m.sha === httpGateway));
  assert.deepInclude(
    members.find((m) => m.sha === adjacentMixed),
    { severity: "P1", relevantPaths: [server], excludedPaths: [] },
  );
  assert.deepInclude(
    members.find((m) => m.sha === operatorFlip),
    { severity: "P1", relevantPaths: [http], excludedPaths: [] },
  );
  assert.deepInclude(
    members.find((m) => m.sha === rpcReplacement),
    {
      severity: "P1",
      relevantPaths: [rpc],
      excludedPaths: [],
      securityReviewRequired: true,
    },
  );
  assert.deepInclude(
    members.find((m) => m.sha === rpcEmptyReplacement),
    {
      severity: "P1",
      relevantPaths: [rpc],
      excludedPaths: [],
      securityReviewRequired: true,
    },
  );
});

it("suppresses nightly tag events without suppressing their commits, and emits annotated stable tags", async () => {
  using f = fixture();
  const sha = commit(f.upstream, "build v0.1.15-nightly.1", { "notes.md": "notes" });
  git(f.upstream, "tag", "v0.1.15-nightly.1");
  git(f.upstream, "tag", "-a", "v0.1.15", "-m", "stable release");
  git(f.fork, "tag", "v0.1.16");
  const result = await scanUpstreams(f.config, { cacheDir: f.cacheDir, noNetwork: true });
  assert.deepEqual(result.errors, []);
  assert.isEmpty(result.candidates);
  assert.include(result.wave, { targetTag: "v0.1.15", targetCommit: sha });
  assert.notProperty(result.refCursors[upstreamId], "refs/tags/v0.1.15-nightly.1");
});

it("reports rewritten and deleted refs without treating stale cached refs as a successful fetch", async () => {
  using f = fixture();
  const oldTip = commit(f.fork, "old change", { "old.md": "old" });
  git(f.fork, "branch", "fix/omp-retired");
  const prior = await scanUpstreams(f.config, { cacheDir: f.cacheDir, noNetwork: true });
  git(f.fork, "reset", "--hard", f.base);
  git(f.fork, "branch", "-D", "fix/omp-retired");
  const newTip = commit(f.fork, "new change", { "new.md": "new" });
  const result = await scanUpstreams(f.config, {
    cacheDir: f.cacheDir,
    state: prior,
    noNetwork: true,
  });
  assert.deepEqual(result.errors, []);
  assert.include(
    result.candidates.find((row) => row.kind === "ref_rewritten"),
    { oldTip, newTip, severity: "P0" },
  );
  assert.deepEqual(result.refCursors[forkId]?.[main], { tip: newTip, status: "rewritten" });
  assert.deepEqual(result.refCursors[forkId]?.["refs/heads/fix/omp-retired"], {
    tip: oldTip,
    status: "deleted",
  });
  NodeFS.rmSync(f.fork, { recursive: true });
  commit(f.upstream, "new upstream change", { "upstream.md": "new" });
  const failed = await scanUpstreams(f.config, {
    cacheDir: f.cacheDir,
    state: result,
    noNetwork: true,
  });
  assert.isFalse(failed.scanComplete);
  assert.deepEqual(
    failed.errors.map((error) => error.repo),
    [forkId],
  );
  assert.deepEqual(failed.refCursors, result.refCursors);
});

const advisoryId = "GHSA-1234-5678-abcd";
const firstUpdate = "2026-01-01T10:00:00.000Z";
const secondUpdate = "2026-01-02T10:00:00.000Z";
function publicAdvisory(updatedAt: string, id = advisoryId) {
  return {
    ghsa_id: id,
    updated_at: updatedAt,
    published_at: firstUpdate,
    summary: `urgent\n\u001b[0m ${"x".repeat(250)}`,
    state: "published",
    description: "not public output",
  };
}

it("emits new and updated public advisories on unchanged Git refs, without exposing descriptions or drafts", async () => {
  using f = fixture();
  const draft = {
    ...publicAdvisory(secondUpdate, "GHSA-1234-5678-dcba"),
    state: "draft",
    published_at: null,
  };
  const request =
    (updatedAt: string): typeof fetch =>
    async (url) =>
      new URL(String(url)).pathname.includes(forkId)
        ? Response.json([publicAdvisory(updatedAt), draft])
        : Response.json([]);
  const first = await scanUpstreams(f.config, {
    cacheDir: f.cacheDir,
    noNetwork: true,
    request: request(firstUpdate),
  });
  const second = await scanUpstreams(f.config, {
    cacheDir: f.cacheDir,
    noNetwork: true,
    request: request(secondUpdate),
    state: first,
  });
  const third = await scanUpstreams(f.config, {
    cacheDir: f.cacheDir,
    noNetwork: true,
    request: request(secondUpdate),
    state: second,
  });
  assert.deepEqual(second.errors, []);
  assert.deepEqual(second.refCursors, first.refCursors);
  assert.lengthOf(first.candidates, 1);
  assert.lengthOf(second.candidates, 1);
  const changed = second.candidates[0];
  assert.include(changed, {
    candidateId: `v2:${forkId}:security_advisory:${advisoryId}`,
    kind: "security_advisory",
    updatedAt: secondUpdate,
    severity: "P0",
    securityReviewRequired: true,
  });
  assert.equal(first.candidates[0]?.candidateId, changed?.candidateId);
  assert.lengthOf(changed?.title ?? "", 200);
  assert.notMatch(changed?.title ?? "", /[\p{Cc}]/u);
  assert.notInclude(JSON.stringify(second), "not public output");
  assert.deepEqual(third.candidates, []);
  assert.deepEqual(third.ghsaCursors[forkId], {
    latestUpdatedAt: secondUpdate,
    seenIds: [advisoryId],
    historyComplete: true,
  });
});

it("backfills older public advisories once when resuming a single-page checkpoint", async () => {
  using f = fixture();
  const olderId = "GHSA-1234-5678-dcba";
  const options = {
    cacheDir: f.cacheDir,
    noNetwork: true,
    request: async (input: URL | RequestInfo) => {
      const url = new URL(String(input));
      if (!url.pathname.includes(forkId)) return Response.json([]);
      if (url.searchParams.has("page"))
        return Response.json([publicAdvisory(firstUpdate, olderId)]);
      url.searchParams.set("page", "2");
      return Response.json([publicAdvisory(secondUpdate)], {
        headers: { Link: `<${url.href}>; rel="next"` },
      });
    },
  };
  const prior = await scanUpstreams(f.config, { cacheDir: f.cacheDir, noNetwork: true });
  prior.ghsaCursors[forkId] = { latestUpdatedAt: secondUpdate, seenIds: [advisoryId] };
  const recovered = await scanUpstreams(f.config, { ...options, state: prior });
  assert.deepEqual(
    recovered.candidates.map((candidate) => candidate.candidateId),
    [`v2:${forkId}:security_advisory:${olderId}`],
  );
  const replay = await scanUpstreams(f.config, { ...options, state: recovered });
  assert.deepEqual(replay.errors, []);
  assert.deepEqual(replay.candidates, []);
});

it("retains all cursors and rejects incomplete checkpoint files when an advisory page fails", async () => {
  using f = fixture();
  const prior = await scanUpstreams(f.config, {
    cacheDir: f.cacheDir,
    noNetwork: true,
    request: async () => Response.json([publicAdvisory(firstUpdate)]),
  });
  const tip = commit(f.fork, "uncheckpointed change", { "file.md": "new" });
  const upstreamTip = commit(f.upstream, "upstream change", { "file.md": "upstream" });
  const request: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (!url.pathname.includes(forkId)) return Response.json([publicAdvisory(secondUpdate)]);
    if (url.searchParams.get("page") === "2")
      return new Response("API body must not leak", { status: 503 });
    url.searchParams.set("page", "2");
    return Response.json([publicAdvisory(secondUpdate)], {
      headers: { Link: `<${url.href}>; rel="next"` },
    });
  };
  const failed = await scanUpstreams(f.config, {
    cacheDir: f.cacheDir,
    state: prior,
    noNetwork: true,
    request,
  });
  assert.isFalse(failed.scanComplete);
  assert.deepEqual(failed.errors, [
    { repo: forkId, message: "GHSA API request failed (HTTP 503)" },
  ]);
  assert.deepEqual(failed.refCursors, prior.refCursors);
  assert.deepEqual(failed.ghsaCursors, prior.ghsaCursors);
  const configPath = NodePath.join(f.cacheDir, "config.json");
  const statePath = NodePath.join(f.cacheDir, "incomplete.json");
  NodeFS.writeFileSync(configPath, JSON.stringify(f.config));
  NodeFS.writeFileSync(statePath, JSON.stringify(failed));
  const cli = NodeChildProcess.spawnSync(
    process.execPath,
    [
      NodePath.join(import.meta.dirname, "upstream-watch.ts"),
      "--config",
      configPath,
      "--state",
      statePath,
    ],
    { encoding: "utf8" },
  );
  assert.equal(cli.status, 1);
  assert.equal(cli.stderr, "upstream-watch: prior state manifest must have scanComplete: true\n");
  const resumed = await scanUpstreams(f.config, {
    cacheDir: f.cacheDir,
    state: prior,
    noNetwork: true,
    request: async () => Response.json([publicAdvisory(secondUpdate)]),
  });
  assert.equal(resumed.refCursors[forkId]?.[main]?.tip, tip);
  assert.equal(resumed.refCursors[upstreamId]?.[main]?.tip, upstreamTip);
  assert.deepEqual(
    resumed.candidates.filter((row) => row.repo === forkId).map((row) => row.kind),
    ["commit", "security_advisory"],
  );
  let invalidGhsaError: unknown;
  try {
    await scanUpstreams(f.config, {
      cacheDir: f.cacheDir,
      state: {
        ...prior,
        ghsaCursors: { [forkId]: { latestUpdatedAt: "invalid", seenIds: [] } },
      },
      noNetwork: true,
    });
  } catch (error) {
    invalidGhsaError = error;
  }
  assert.instanceOf(invalidGhsaError, Error);
  assert.match((invalidGhsaError as Error).message, /invalid saved GHSA cursor/);
});

it("retains binary merge conflict resolutions as relevant paths", async () => {
  using f = fixture();
  const binPath = "apps/server/src/auth/cert.bin";
  const writeBin = (repo: string, bytes: number[], msg: string) => {
    const abs = NodePath.join(repo, binPath);
    NodeFS.mkdirSync(NodePath.dirname(abs), { recursive: true });
    NodeFS.writeFileSync(abs, Buffer.from(bytes));
    git(repo, "add", binPath);
    git(repo, "commit", "-m", msg);
    return git(repo, "rev-parse", "HEAD");
  };
  writeBin(f.upstream, [0x00, 0x01, 0x02], "upstream binary");
  writeBin(f.fork, [0x00, 0x03, 0x04], "fork binary");
  git(f.fork, "fetch", f.upstream, "main");
  NodeChildProcess.spawnSync("git", ["-C", f.fork, "merge", "--no-commit", "FETCH_HEAD"], {
    encoding: "utf8",
  });
  const merge = writeBin(f.fork, [0x00, 0x05, 0x06], "resolve binary merge");
  const result = await scanUpstreams(f.config, { cacheDir: f.cacheDir, noNetwork: true });
  assert.deepEqual(result.errors, []);
  assert.deepInclude(result.references, { repo: forkId, merge, commits: [], paths: [binPath] });
});

it("honors CANICODE_UPSTREAM_REMOTE_URL and pins scan head to CANICODE_UPSTREAM_HEAD", async () => {
  using f = fixture();
  const configWithoutUrl: WatchConfig = { ...f.config };
  delete configWithoutUrl.canicodeUrl;

  const previousRemoteUrl = process.env.CANICODE_UPSTREAM_REMOTE_URL;
  const previousHead = process.env.CANICODE_UPSTREAM_HEAD;
  try {
    process.env.CANICODE_UPSTREAM_REMOTE_URL = f.upstream;
    delete process.env.CANICODE_UPSTREAM_HEAD;
    const first = await scanUpstreams(configWithoutUrl, {
      cacheDir: f.cacheDir,
      noNetwork: true,
    });
    assert.deepEqual(first.errors, []);
    assert.equal(first.canicodeHead, f.base);

    const newer = commit(f.upstream, "advance remote main during scan", {
      [lifecyclePath]: "newer main",
    });
    assert.notEqual(newer, f.base);

    process.env.CANICODE_UPSTREAM_HEAD = f.base;
    const pinned = await scanUpstreams(configWithoutUrl, {
      cacheDir: f.cacheDir,
      noNetwork: true,
    });
    assert.deepEqual(pinned.errors, []);
    assert.equal(pinned.canicodeHead, f.base);
  } finally {
    if (previousRemoteUrl === undefined) delete process.env.CANICODE_UPSTREAM_REMOTE_URL;
    else process.env.CANICODE_UPSTREAM_REMOTE_URL = previousRemoteUrl;
    if (previousHead === undefined) delete process.env.CANICODE_UPSTREAM_HEAD;
    else process.env.CANICODE_UPSTREAM_HEAD = previousHead;
  }
});

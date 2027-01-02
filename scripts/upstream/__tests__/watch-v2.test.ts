// @effect-diagnostics nodeBuiltinImport:off -- Exercise real local repositories and a v1 SQLite file through the host CLI.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import policy from "../../../docs/internals/upstream-watch.json" with { type: "json" };
import { classifyCommit, scanUpstreams, type WatchConfig } from "../../upstream-watch.ts";
import {
  candidate,
  later,
  manifest,
  paperclip,
  save,
  testCase,
  upstream,
  when,
} from "../fixtures.ts";
import { settle } from "../integrate.ts";
import { ingest, one, openLedger, rows } from "../ledger.ts";
import { forks, readManifest } from "../manifest.ts";
import { deliver, type Cycle, type Wave } from "../paperclip.ts";
import { inspectDiff } from "../ports.ts";
import { Commands, execute, failure } from "../runtime.ts";
import { runWavePreflight } from "../wave-preflight.ts";

function git(cwd: string, ...args: string[]) {
  return NodeChildProcess.execFileSync(
    "git",
    [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "tag.gpgsign=false",
      "-c",
      "core.hooksPath=/dev/null",
      ...args,
    ],
    { cwd, encoding: "utf8", stdio: "pipe" },
  ).trim();
}
function change(dir: string, file: string, title: string, contents = file) {
  NodeFS.mkdirSync(NodePath.dirname(`${dir}/${file}`), { recursive: true });
  NodeFS.writeFileSync(`${dir}/${file}`, contents);
  git(dir, "add", file);
  git(dir, "commit", "-m", title);
  return git(dir, "rev-parse", "HEAD");
}
const load = (data: unknown) => readManifest(Buffer.from(JSON.stringify(data)));

it("excludes both mains, cherry-picks and sync adaptations before emitting ordered PR units, one security batch and the latest wave", () =>
  testCase(({ dir, db }) =>
    Effect.gen(function* () {
      const t = `${dir}/t`,
        origin = `${dir}/origin`,
        m = `${dir}/m`,
        k = `${dir}/k`,
        s = `${dir}/s`;
      git(dir, "init", "-b", "main", t);
      const base = change(t, "base", "baseline");
      git(t, "tag", "v0.1.14");
      for (const dest of [origin, m, k, s]) git(dir, "clone", t, dest);
      const config = structuredClone(policy) as WatchConfig;
      config.canicodeBaseline.upstreamCommit = base;
      config.canicodeUrl = origin;
      config.collectionOrder.forEach((name, i) => {
        const spec = config.repositories[name]!;
        spec.url = [m, k, s, t][i]!;
        spec.initialCursors = { "refs/heads/main": base };
      });
      const t1 = change(t, "upstream", "token subagent crash");
      git(t, "tag", "v0.1.15");
      change(t, "contracts", "ordinary");
      git(t, "tag", "v0.1.16");
      const target = change(t, "security", "fix ".repeat(55) + "CVE-2026-12345");
      git(t, "tag", "-a", "v0.1.17", "-m", "stable");
      git(t, "tag", "v0.1.18-rc.1");
      const ours = change(origin, "canicode", "local change");
      const m1 = change(m, "mobile", "M3 change");
      change(m, "apps/mobile/ios/Only.swift", "iOS");
      change(m, "apps/mobile-nitro/src/App.tsx", "Nitro only");
      change(m, "apps/marketing/src/index.tsx", "Marketing only");
      change(m, "apps/server/src/inference/local.ts", "gateway");
      git(m, "switch", "-c", "unwatched");
      const tagged = change(m, "tag-only", "M3 nightly");
      git(m, "tag", "nightly");
      git(k, "fetch", t, "main");
      git(k, "merge", "--ff-only", "FETCH_HEAD");
      git(k, "fetch", origin, "main");
      git(k, "cherry-pick", ours);
      git(k, "fetch", m, "main");
      git(k, "cherry-pick", m1);
      git(k, "commit", "--amend", "-m", "Fix CVE-2026-1234");
      const alert = git(k, "rev-parse", "HEAD");
      const k1 = change(k, "omp", "K change");
      git(k, "switch", "-c", "fix/unrelated");
      change(k, "noise", "Not watched");
      git(s, "fetch", origin, "main");
      git(s, "merge", "--ff-only", "FETCH_HEAD");
      git(s, "fetch", t, "main");
      git(s, "cherry-pick", t1);
      git(s, "switch", "-c", "sync/upstream-main");
      git(s, "merge", "--no-edit", "FETCH_HEAD");
      const adaptation = change(s, "adapt", "resolve upstream drift");
      git(s, "switch", "main");
      git(
        s,
        "merge",
        "--no-ff",
        "-m",
        "Merge pull request #87 from x/sync/upstream-main",
        "sync/upstream-main",
      );
      git(s, "fetch", m, "main");
      git(s, "merge", "--no-edit", m1);
      git(s, "switch", "-c", "feature");
      const a = change(s, "a", "part one");
      const b = change(s, "b", "part two");
      git(s, "switch", "main");
      git(s, "merge", "--no-ff", "-m", "Merge pull request #88 from x/feature", "feature");
      const pr = git(s, "rev-parse", "HEAD");
      const direct = change(s, "direct", "direct change");
      for (const branch of ["left", "right"]) {
        git(s, "switch", "-c", branch, "main");
        change(s, branch, branch);
      }
      git(s, "switch", "main");
      git(s, "merge", "--no-ff", "-m", "unusual octopus", "left", "right");
      const octopus = git(s, "rev-parse", "HEAD");
      const options = {
        cacheDir: `${dir}/mirror`,
        noNetwork: true,
        request: async (url: URL | RequestInfo) =>
          Response.json(
            String(url).includes(upstream)
              ? [
                  {
                    ghsa_id: "GHSA-1234-abcd-5678",
                    state: "published",
                    summary: "Advisory",
                    published_at: when,
                  },
                ]
              : [],
          ),
      };
      const scan = yield* Effect.promise(() => scanUpstreams(config, options));
      assert.deepEqual(scan.errors, []);
      assert.equal(scan.commitsBehindMain, 3);
      assert.deepEqual(scan.wave, {
        baseTag: "v0.1.14",
        baseCommit: base,
        targetTag: "v0.1.17",
        targetCommit: target,
      });
      assert.deepEqual(
        scan.references.map((r) => r.commits),
        [[adaptation]],
      );
      const units = scan.candidates.filter((c) => c.kind === "commit");
      assert.deepEqual(
        units.map((u) => u.sha),
        [m1, tagged, k1, pr, direct, octopus],
      );
      assert.deepEqual(units[0]!.also_seen_in, forks.slice(1));
      assert.deepInclude(
        scan.candidates.find((c) => c.kind === "signature" && c.sha === alert),
        { repo: forks[1]!, severity: "P0" },
      );
      assert.deepEqual(
        units[3]!.members.map((item) => item.sha),
        [a, b],
      );
      assert.sameMembers(
        units[5]!.members.map((item) => item.title),
        ["left", "right"],
      );
      const parsed = yield* load(scan);
      for (const key of ["first", "retry"]) yield* ingest(db, { key, manifest: parsed }, false);
      assert.deepEqual(
        rows<{ repo: string }>(db, "SELECT repo FROM fork_candidates ORDER BY rowid").map(
          (r) => r.repo,
        ),
        [forks[0], forks[0], forks[1], forks[2], forks[2], forks[2]],
      );
      assert.deepEqual(rows(db, "SELECT kind FROM fast_lane_events ORDER BY kind"), [
        { kind: "security_advisory" },
        { kind: "signature" },
        { kind: "signature" },
      ]);
      assert.deepEqual(rows(db, "SELECT base_tag,target_tag FROM waves"), [
        { base_tag: "v0.1.14", target_tag: "v0.1.17" },
      ]);
      const { api, issues } = paperclip();
      for (let i = 0; i < 2; i++) yield* deliver(db, Effect.succeed(api), dir);
      assert.deepEqual(
        issues.map((i) => i.projectId),
        ["Security", "project"],
      );
      const cycle = one<Cycle>(db, "SELECT * FROM cycle_runs")!;
      const digest = `${dir}/${cycle.branch.slice(5)}`;
      assert.equal(NodeFS.statSync(`${digest}.json`).mode & 0o777, 0o400);
      assert.deepEqual(JSON.parse(NodeFS.readFileSync(`${digest}.json`, "utf8")).candidates, units);
      assert.include(NodeFS.readFileSync(`${digest}.md`, "utf8"), pr);
      const next = yield* Effect.promise(() => scanUpstreams(config, { ...options, state: scan }));
      assert.deepEqual(next.errors, []);
      assert.isEmpty(next.candidates);
    }),
  ));

it("keeps protected paths as PR gates without promoting broad subjects to emergencies", () => {
  const classify = (title: string) =>
    classifyCommit(policy as WatchConfig, title, [
      "packages/contracts/rpc.ts",
      "apps/server/src/persistence/db.ts",
      "flake.nix",
    ]);
  assert.include(classify("fix token crash in subagent"), {
    severity: "P1",
    securityReviewRequired: true,
    platformReviewRequired: true,
  });
  for (const title of [
    "CVE-2026-1234",
    "DPoP-bypass",
    "auth bypass",
    "secrets leaked",
    "SQLite corruption",
  ])
    assert.equal(classify(title).severity, "P0");
});

it("migrates the full v1 archive once, recovering every PR 61 trailer and suppressing cross-fork replays", () =>
  testCase(({ dir }) =>
    Effect.gen(function* () {
      git(dir, "init", "-b", "main");
      const base = change(dir, "base", "base");
      const tree = git(dir, "rev-parse", "HEAD^{tree}");
      let tip = base;
      const source = (n: number) => n.toString(16).padStart(40, "0");
      for (let n = 1; n <= 28; n++)
        tip = git(
          dir,
          "commit-tree",
          tree,
          "-p",
          tip,
          "-m",
          `Port ${n}\n\nUpstream: v1:${upstream}:commit:${source(n)}`,
        );
      const merged = git(
        dir,
        "commit-tree",
        tree,
        "-p",
        base,
        "-p",
        tip,
        "-m",
        "Merge pull request #61 from caniko/auto/canicode-batch",
      );
      git(dir, "update-ref", "refs/remotes/origin/main", merged);
      const path = `${dir}/state.sqlite`;
      const legacy = new NodeSqlite.DatabaseSync(path);
      legacy.exec(`PRAGMA user_version=1;
    CREATE TABLE candidates(kind TEXT,sha TEXT,canicode_merge_sha TEXT,repo TEXT,severity TEXT);
    WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<14020)
    INSERT INTO candidates SELECT 'commit',printf('%040x',(n+1)/2),NULL,CASE WHEN n%2 THEN '${upstream}' ELSE '${forks[1]}' END,'P0' FROM seq;
    CREATE TABLE candidate_issues AS SELECT rowid AS candidate_id FROM candidates LIMIT 1882;
    CREATE TABLE missing_artifacts AS SELECT '1:1:10' AS artifact_key;
    CREATE TABLE run_history_gap AS SELECT 1 AS singleton;
    CREATE TABLE integration_ports(source TEXT,merged TEXT,pr INTEGER,state TEXT);
    WITH RECURSIVE seq(n) AS (VALUES(29) UNION ALL SELECT n+1 FROM seq WHERE n<43)
    INSERT INTO integration_ports SELECT printf('%040x',n),'${base}',n,'merged' FROM seq;`);
      legacy.close();
      const summary = `${dir}/receipt.json`;
      const migrate = () =>
        NodeChildProcess.execFileSync(
          process.execPath,
          [
            `${import.meta.dirname}/../../upstream-watch.ts`,
            "--migrate-v2",
            "--db",
            path,
            "--out",
            summary,
          ],
          { cwd: dir, env: { ...process.env, CANICODE_CHECKOUT: dir }, encoding: "utf8" },
        );
      const result = migrate();
      assert.equal(migrate(), result);
      const receipt = JSON.parse(NodeFS.readFileSync(summary, "utf8"));
      assert.include(receipt.archived, { candidates: 14020, candidate_issues: 1882 });
      assert.lengthOf(receipt.landed, 43);
      const db = yield* openLedger(path, false);
      assert.isUndefined(
        one(db, "SELECT 1 FROM missing_artifacts UNION ALL SELECT 1 FROM run_history_gap"),
      );
      assert.deepEqual(one(db, "SELECT artifact_key FROM legacy_v1_missing_artifacts"), {
        artifact_key: "1:1:10",
      });
      assert.lengthOf(
        rows(
          db,
          "SELECT DISTINCT landed FROM legacy_landed_ports WHERE pr=61 AND merged=?",
          merged,
        ),
        28,
      );
      assert.lengthOf(rows(db, "SELECT * FROM fork_cursors"), 3);
      yield* save(db, [candidate(source(1)), candidate(source(29), forks[1])]);
      yield* deliver(db, failure("unexpected Board access"), dir);
      assert.isEmpty(rows(db, "SELECT * FROM fork_candidates"));
      assert.isEmpty(rows(db, "SELECT * FROM fast_lane_events"));
    }),
  ));

it("supersedes only unstarted waves, binds preflight to the exact head, and releases only unfolded deferrals after verified baseline changes", () =>
  testCase((fixture) =>
    Effect.gen(function* () {
      const { db, dir } = fixture;
      git(dir, "init", "-b", "main");
      const baseCommit = change(dir, "upstream", "base");
      const targetCommit = change(dir, "upstream", "target", "new");
      const baseTag = "v0.1.14";
      const targetTag = "v0.1.17";
      for (const [tag, sha] of [
        [baseTag, baseCommit],
        ["v0.1.15", targetCommit],
        [targetTag, targetCommit],
      ] as const) {
        git(dir, "update-ref", `refs/canicode-watch/t3code/tags/${tag}`, sha);
      }
      const config = structuredClone(policy) as WatchConfig;
      config.canicodeBaseline.upstreamCommit = baseCommit;
      const file = "docs/internals/upstream-watch.json";
      const base = change(dir, file, "base policy", JSON.stringify(config));
      const first = candidate();
      const second = candidate("b".repeat(40));
      const skipped = candidate("c".repeat(40));
      const future = candidate("d".repeat(40));
      yield* save(db, [first, second]);
      db.exec("UPDATE fork_candidates SET disposition='deferred:needs-t3-v0.1.17'");
      yield* save(db, [skipped, future]);
      db.prepare(
        "UPDATE fork_candidates SET disposition='deferred:needs-t3-v0.1.16' WHERE sha=?",
      ).run(skipped.sha);
      db.prepare(
        "UPDATE fork_candidates SET disposition='deferred:needs-t3-v0.1.20' WHERE sha=?",
      ).run(future.sha);
      const { api, issues } = paperclip();
      const input = `${dir}/preflight.json`;
      const send = (file?: string) => deliver(db, Effect.succeed(api), dir, file);
      let invokedArgs: string[] | undefined;
      fixture.respond = (args) => {
        invokedArgs = args;
        return execute(process.execPath, args, { cwd: dir }).pipe(
          Effect.provide(NodeServices.layer),
        );
      };
      for (const tag of ["v0.1.15", targetTag]) {
        const wave = { baseTag, baseCommit, targetTag: tag, targetCommit };
        const report = runWavePreflight({
          baseTag,
          targetTag: tag,
          repoDir: dir,
          canicodeRef: base,
          generatedAt: later,
        });
        yield* ingest(
          db,
          {
            key: tag,
            manifest: yield* load({
              ...manifest([], later),
              wave,
              canicodeHead: base,
              canicodeBaseline: config.canicodeBaseline,
            }),
          },
          false,
        );
        NodeFS.writeFileSync(input, JSON.stringify({ ...report, canicodeHead: targetCommit }));
        assert.match((yield* Effect.flip(send(input))).message, /preflight/);
        if (tag === "v0.1.15") {
          NodeFS.writeFileSync(input, JSON.stringify(report));
          yield* send(input);
          yield* send(input);
        } else {
          yield* send();
          yield* send();
        }
      }
      assert.isDefined(invokedArgs);
      assert.isTrue(invokedArgs![0]!.endsWith("wave-preflight.ts"));
      assert.deepEqual(invokedArgs!.slice(1, 13), [
        "--base-tag",
        baseTag,
        "--target-tag",
        targetTag,
        "--repo-dir",
        dir,
        "--canicode-ref",
        base,
        "--s2code-ref",
        "refs/canicode-watch/s2code/main",
        "--m3code-ref",
        "refs/canicode-watch/m3code/main",
      ]);
      assert.isTrue(NodeFS.existsSync(`${dir}/preflight-${baseTag}-${targetTag}-${base}.json`));
      assert.isTrue(NodeFS.existsSync(`${dir}/preflight-${baseTag}-${targetTag}-${base}.md`));
      assert.deepEqual(
        issues.map((issue) => issue.status),
        ["cancelled", "todo"],
      );
      assert.equal(issues[1]!.title, "Canicode t3code wave: v0.1.14 -> v0.1.17");
      const wave = one<Wave>(db, "SELECT * FROM waves WHERE state='active'")!;
      const next = {
        ...config,
        canicodeBaseline: {
          ...config.canicodeBaseline,
          upstreamTag: targetTag,
          upstreamCommit: targetCommit,
        },
      };
      const partial = change(dir, file, "advance baseline", JSON.stringify(next));
      yield* Effect.flip(inspectDiff(base, partial, config, wave));
      const head = change(
        dir,
        "docs/internals/MERGE_INVENTORY.md",
        "advance inventory",
        `| **Upstream Base** | repo | \`${targetTag}\` | \`${targetCommit}\` |`,
      );
      assert.deepEqual(yield* inspectDiff(base, head, config, wave), { SEC: [], CAN: [] });
      db.prepare("UPDATE waves SET head=?,authorized_head=?,pr=61 WHERE state='active'").run(
        head,
        head,
      );
      yield* settle(db, wave, { branch: wave.branch, head, base, pr: 61 }, "d".repeat(40), [
        first.candidateId,
      ]);
      assert.deepEqual(rows(db, "SELECT disposition FROM fork_candidates ORDER BY rowid"), [
        { disposition: "folded" },
        { disposition: "pending" },
        { disposition: "pending" },
        { disposition: "deferred:needs-t3-v0.1.20" },
      ]);
      assert.deepEqual(one(db, "SELECT state FROM waves WHERE target_tag=?", targetTag), {
        state: "merged",
      });
    }),
  ));

it("preserves non-sync S2Code merge-only conflict resolutions in wave references", () =>
  testCase(({ dir }) =>
    Effect.gen(function* () {
      const t = `${dir}/t`,
        origin = `${dir}/origin`,
        m = `${dir}/m`,
        k = `${dir}/k`,
        s = `${dir}/s`;
      git(dir, "init", "-b", "main", t);
      const base = change(t, "shared.txt", "baseline", "base\n");
      git(t, "tag", "v0.1.14");
      for (const dest of [origin, m, k, s]) git(dir, "clone", t, dest);
      const upstreamTip = change(t, "shared.txt", "upstream edit", "upstream\n");
      git(s, "fetch", t, "main");
      git(s, "switch", "-c", "feat/resolve-upstream", upstreamTip);
      git(s, "switch", "main");
      git(s, "merge", "--no-ff", "--no-commit", "feat/resolve-upstream");
      NodeFS.writeFileSync(`${s}/shared.txt`, "s2code-resolved\n");
      git(s, "add", "shared.txt");
      git(s, "commit", "-m", "Merge pull request #77 from shuv1337/feat/resolve-upstream");
      const mergeSha = git(s, "rev-parse", "HEAD");
      const config = structuredClone(policy) as WatchConfig;
      config.canicodeBaseline.upstreamCommit = base;
      config.canicodeUrl = origin;
      config.collectionOrder.forEach((name, i) => {
        const spec = config.repositories[name]!;
        spec.url = [m, k, s, t][i]!;
        spec.initialCursors = { "refs/heads/main": base };
      });
      const result = yield* Effect.promise(() =>
        scanUpstreams(config, { cacheDir: `${dir}/cache`, noNetwork: true }),
      );
      assert.isTrue(result.scanComplete);
      assert.isEmpty(result.candidates);
      assert.isTrue(
        result.references.some(
          (ref) =>
            ref.repo === "shuv1337/s2code" &&
            ref.merge === mergeSha &&
            ref.paths.includes("shared.txt"),
        ),
      );
    }),
  ));

it("fetches missing wave tags into CANICODE_CHECKOUT before invoking preflight", () =>
  testCase(({ db, dir }) =>
    Effect.gen(function* () {
      const upstreamRepo = `${dir}/upstream-remote`;
      const checkout = `${dir}/checkout`;
      git(dir, "init", "-b", "main", upstreamRepo);
      const baseCommit = change(upstreamRepo, "upstream.txt", "base", "v14\n");
      git(upstreamRepo, "tag", "v0.1.14");
      const targetCommit = change(upstreamRepo, "upstream.txt", "target", "v17\n");
      git(upstreamRepo, "tag", "v0.1.17");
      git(dir, "clone", upstreamRepo, checkout);
      git(checkout, "tag", "-d", "v0.1.14", "v0.1.17");
      const config = structuredClone(policy) as WatchConfig;
      config.canicodeBaseline.upstreamCommit = baseCommit;
      const base = change(
        checkout,
        "docs/internals/upstream-watch.json",
        "policy",
        JSON.stringify(config),
      );
      const { api, issues } = paperclip();
      const wave = { baseTag: "v0.1.14", baseCommit, targetTag: "v0.1.17", targetCommit };
      yield* ingest(
        db,
        {
          key: "missing-tags-wave",
          manifest: yield* load({
            ...manifest([], later),
            wave,
            canicodeHead: base,
            canicodeBaseline: config.canicodeBaseline,
          }),
        },
        false,
      );
      const pathEnv = yield* Config.String("PATH");
      const fetchedUrls: string[] = [];
      const upstreamUrl = policy.repositories["pingdotgg/t3code"].url;
      yield* deliver(db, Effect.succeed(api), `${dir}/snaps`).pipe(
        Effect.provideService(Commands, {
          run: (exe, args, options) => {
            if (exe === "git" && args.includes("fetch")) {
              const rewritten = args.map((arg) => {
                if (arg === upstreamUrl) {
                  fetchedUrls.push(arg);
                  return upstreamRepo;
                }
                return arg;
              });
              if (!rewritten.includes(upstreamRepo)) {
                return Effect.fail(failure("offline fork fetch skipped in test"));
              }
              return execute(exe, rewritten, options);
            }
            return execute(exe, args, options);
          },
        }),
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnvRecord({
              PATH: pathEnv,
              CANICODE_CHECKOUT: checkout,
              HOME: dir,
            }),
          ),
        ),
      );
      assert.deepEqual(fetchedUrls, [upstreamUrl]);
      assert.lengthOf(issues, 1);
      assert.equal(issues[0]!.title, "Canicode t3code wave: v0.1.14 -> v0.1.17");
      assert.equal(
        git(checkout, "rev-parse", "refs/canicode-watch/t3code/tags/v0.1.17^{commit}"),
        targetCommit,
      );
    }),
  ));

it("emits P0 emergency signatures for CVE fixes inside sync/upstream-* S2Code PRs", () =>
  testCase(({ dir }) =>
    Effect.gen(function* () {
      const t = `${dir}/t`,
        origin = `${dir}/origin`,
        m = `${dir}/m`,
        k = `${dir}/k`,
        s = `${dir}/s`;
      git(dir, "init", "-b", "main", t);
      const base = change(t, "apps/server/src/auth/token.ts", "baseline", "export const v = 1;\n");
      git(t, "tag", "v0.1.14");
      for (const dest of [origin, m, k, s]) git(dir, "clone", t, dest);
      git(s, "switch", "-c", "sync/upstream-v0.1.17");
      const cveSha = change(
        s,
        "apps/server/src/auth/token.ts",
        "fix(auth): mitigate CVE-2026-12345 bypass",
        "export const v = 2;\n",
      );
      git(s, "switch", "main");
      git(
        s,
        "merge",
        "--no-ff",
        "sync/upstream-v0.1.17",
        "-m",
        "Merge pull request #88 from shuv1337/sync/upstream-v0.1.17",
      );
      const config = structuredClone(policy) as WatchConfig;
      config.canicodeBaseline.upstreamCommit = base;
      config.canicodeUrl = origin;
      config.collectionOrder.forEach((name, i) => {
        const spec = config.repositories[name]!;
        spec.url = [m, k, s, t][i]!;
        spec.initialCursors = { "refs/heads/main": base };
      });
      const result = yield* Effect.promise(() =>
        scanUpstreams(config, { cacheDir: `${dir}/cache`, noNetwork: true }),
      );
      assert.isTrue(result.scanComplete);
      assert.isTrue(
        result.candidates.some(
          (item) =>
            item.repo === "shuv1337/s2code" &&
            item.kind === "signature" &&
            item.sha === cveSha &&
            item.severity === "P0",
        ),
      );
      assert.isTrue(result.references.some((ref) => ref.commits.includes(cveSha)));
    }),
  ));

it("refreshes existing mutable fork hint refs even when wave tags are already cached", () =>
  testCase(({ db, dir }) =>
    Effect.gen(function* () {
      const upstreamRepo = `${dir}/upstream-remote`;
      const s2Repo = `${dir}/s2-remote`;
      const checkout = `${dir}/checkout`;
      git(dir, "init", "-b", "main", upstreamRepo);
      const baseCommit = change(upstreamRepo, "upstream.txt", "base", "v14\n");
      git(upstreamRepo, "tag", "v0.1.14");
      const targetCommit = change(upstreamRepo, "upstream.txt", "target", "v17\n");
      git(upstreamRepo, "tag", "v0.1.17");
      git(dir, "clone", upstreamRepo, s2Repo);
      const oldS2 = git(s2Repo, "rev-parse", "HEAD");
      const newS2 = change(s2Repo, "s2-hint.txt", "new fork hint", "resolved\n");
      git(dir, "clone", upstreamRepo, checkout);
      git(checkout, "update-ref", "refs/canicode-watch/t3code/tags/v0.1.14", baseCommit);
      git(checkout, "update-ref", "refs/canicode-watch/t3code/tags/v0.1.17", targetCommit);
      git(checkout, "update-ref", "refs/canicode-watch/s2code/main", oldS2);
      const config = structuredClone(policy) as WatchConfig;
      config.canicodeBaseline.upstreamCommit = baseCommit;
      const base = change(
        checkout,
        "docs/internals/upstream-watch.json",
        "policy",
        JSON.stringify(config),
      );
      const { api, issues } = paperclip();
      const wave = { baseTag: "v0.1.14", baseCommit, targetTag: "v0.1.17", targetCommit };
      yield* ingest(
        db,
        {
          key: "cached-tags-refresh-forks",
          manifest: yield* load({
            ...manifest([], later),
            wave,
            canicodeHead: base,
            canicodeBaseline: config.canicodeBaseline,
          }),
        },
        false,
      );
      const pathEnv = yield* Config.String("PATH");
      const s2Url = policy.repositories["shuv1337/s2code"].url;
      yield* deliver(db, Effect.succeed(api), `${dir}/snaps`).pipe(
        Effect.provideService(Commands, {
          run: (exe, args, options) => {
            if (exe === "git" && args.includes("fetch")) {
              if (args.includes(s2Url)) {
                return execute(
                  exe,
                  args.map((arg) => (arg === s2Url ? s2Repo : arg)),
                  options,
                );
              }
              return Effect.fail(failure("other remote offline in test"));
            }
            return execute(exe, args, options);
          },
        }),
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnvRecord({
              PATH: pathEnv,
              CANICODE_CHECKOUT: checkout,
              HOME: dir,
            }),
          ),
        ),
      );
      assert.lengthOf(issues, 1);
      assert.equal(git(checkout, "rev-parse", "refs/canicode-watch/s2code/main^{commit}"), newS2);
    }),
  ));

it("fetches missing scanned Canicode head from origin/main before invoking preflight", () =>
  testCase(({ db, dir }) =>
    Effect.gen(function* () {
      const upstreamRepo = `${dir}/upstream-remote`;
      const canicodeRemote = `${dir}/canicode-remote`;
      const checkout = `${dir}/checkout`;
      git(dir, "init", "-b", "main", upstreamRepo);
      const baseCommit = change(upstreamRepo, "upstream.txt", "base", "v14\n");
      git(upstreamRepo, "tag", "v0.1.14");
      const targetCommit = change(upstreamRepo, "upstream.txt", "target", "v17\n");
      git(upstreamRepo, "tag", "v0.1.17");
      git(dir, "clone", upstreamRepo, canicodeRemote);
      const config = structuredClone(policy) as WatchConfig;
      config.canicodeBaseline.upstreamCommit = baseCommit;
      change(
        canicodeRemote,
        "docs/internals/upstream-watch.json",
        "policy",
        JSON.stringify(config),
      );
      git(dir, "clone", canicodeRemote, checkout);
      git(checkout, "update-ref", "refs/canicode-watch/t3code/tags/v0.1.14", baseCommit);
      git(checkout, "update-ref", "refs/canicode-watch/t3code/tags/v0.1.17", targetCommit);
      const scannedHead = change(
        canicodeRemote,
        "canicode-ahead.txt",
        "ahead on origin/main",
        "ahead\n",
      );
      const { api, issues } = paperclip();
      const wave = { baseTag: "v0.1.14", baseCommit, targetTag: "v0.1.17", targetCommit };
      yield* ingest(
        db,
        {
          key: "missing-canicode-head",
          manifest: yield* load({
            ...manifest([], later),
            wave,
            canicodeHead: scannedHead,
            canicodeBaseline: config.canicodeBaseline,
          }),
        },
        false,
      );
      const pathEnv = yield* Config.String("PATH");
      const canicodeUrl = "https://github.com/caniko/canicode.git";
      const fetchedCanicode: string[] = [];
      yield* deliver(db, Effect.succeed(api), `${dir}/snaps`).pipe(
        Effect.provideService(Commands, {
          run: (exe, args, options) => {
            if (exe === "git" && args.includes("fetch")) {
              if (args.includes(canicodeUrl)) {
                fetchedCanicode.push(canicodeUrl);
                return execute(
                  exe,
                  args.map((arg) => (arg === canicodeUrl ? canicodeRemote : arg)),
                  options,
                );
              }
              return Effect.fail(failure("other remote offline in test"));
            }
            return execute(exe, args, options);
          },
        }),
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnvRecord({
              PATH: pathEnv,
              CANICODE_CHECKOUT: checkout,
              HOME: dir,
            }),
          ),
        ),
      );
      assert.deepEqual(fetchedCanicode, [canicodeUrl]);
      assert.lengthOf(issues, 1);
      assert.equal(issues[0]!.assigneeAgentId, "lead");
      assert.equal(git(checkout, "rev-parse", `${scannedHead}^{commit}`), scannedHead);
    }),
  ));

it("honors --skip-wave so manifest delivery does not bypass private-mirror wave preflight", () =>
  testCase(({ db, dir }) =>
    Effect.gen(function* () {
      const { api, issues } = paperclip();
      const wave = {
        baseTag: "v0.1.14",
        baseCommit: "f".repeat(40),
        targetTag: "v0.1.17",
        targetCommit: "9".repeat(40),
      };
      yield* ingest(
        db,
        {
          key: "skip-wave-test",
          manifest: yield* load({ ...manifest([], later), wave }),
        },
        false,
      );
      yield* deliver(db, Effect.succeed(api), `${dir}/snaps`, undefined, true, true);
      assert.isEmpty(issues);
      assert.deepEqual(one(db, "SELECT state,issue FROM waves"), { state: "pending", issue: null });
      // Even when an active unstarted wave coexists with a newer pending wave, skipWave must not cancel it.
      const activeIssue = {
        id: "active-wave-issue",
        projectId: "project",
        status: "todo",
        description: "active",
        title: "Canicode t3code wave: v0.1.14 -> v0.1.16",
        idempotencyKey: "sync/t3code-v0.1.16",
      };
      issues.push(activeIssue);
      db.prepare(
        "INSERT INTO waves(branch,base_tag,base_commit,target_tag,target_commit,issue,base,state) VALUES (?,?,?,?,?,?,?,'active')",
      ).run(
        "sync/t3code-v0.1.16",
        "v0.1.14",
        "f".repeat(40),
        "v0.1.16",
        "8".repeat(40),
        activeIssue.id,
        "e".repeat(40),
      );
      yield* deliver(db, Effect.succeed(api), `${dir}/snaps`, undefined, true, true);
      assert.equal(activeIssue.status, "todo");
      assert.deepEqual(one(db, "SELECT state FROM waves WHERE target_tag='v0.1.16'"), {
        state: "active",
      });
    }),
  ));

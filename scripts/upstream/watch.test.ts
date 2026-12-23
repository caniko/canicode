import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Redacted from "effect/Redacted";
import { HttpClient, HttpClientResponse } from "effect/http";
import { readCredential } from "./credential.ts";
import {
  candidate,
  later,
  manifest,
  output,
  paperclip as boardFixture,
  save,
  testCase,
  upstream,
  when,
} from "./fixtures.ts";
import { type Ledger, one, openLedger, rows } from "./ledger.ts";
import { archiveLimit, readManifest } from "./manifest.ts";
import { connect, deliver, validUrl } from "./paperclip.ts";
import { execute, failure, run, sha256 } from "./runtime.ts";
import { watch } from "./watch.ts";

const fork = candidate();
const advisory = {
  repo: upstream,
  policyVersion: 2,
  kind: "security_advisory",
  title: "Updated",
  advisoryId: "GHSA-1234-5678-90ab",
  candidateId: `v2:${upstream}:security_advisory:GHSA-1234-5678-90ab`,
  updatedAt: when,
  securityReviewRequired: true,
  severity: "P0",
} as const;
const ref = "refs/heads/fix/parser]";
const rewrite = {
  repo: upstream,
  policyVersion: 2,
  kind: "ref_rewritten",
  ref,
  severity: "P0",
  title: "New tip",
  oldTip: "a".repeat(40),
  newTip: "b".repeat(40),
  candidateId: `v2:${upstream}:ref_rewritten:${ref}:${"a".repeat(40)}:${"b".repeat(40)}`,
} as const;
const options = { integrate: false, dryRun: false };
const local = "http://127.0.0.1:3117";
const unexpected = HttpClient.make(() => Effect.die("unexpected HTTP request"));
const offline = Effect.provideService(HttpClient.HttpClient, unexpected);
interface Post {
  title: string;
  description: string;
  priority: string;
  visibility: string;
  idempotencyKey: string;
}
interface Issue {
  id: string;
  status: string;
  description: string;
  parentId?: string;
}
const paperclip = Effect.fn("Test.paperclip")(function* (dir: string) {
  const key = `${dir}/key`;
  const fs = yield* FileSystem.FileSystem;
  yield* fs.writeFileString(key, "example-key\r\n", { mode: 0o600 });
  const issues: Issue[] = [];
  const posts: Post[] = [];
  const state = {
    status: 201,
    noId: false,
    skipped: false,
    projects: [{ id: "project", name: "canicode" }],
    brokenCursor: false,
  };
  const client = HttpClient.make((req, endpoint) =>
    Effect.sync(() => {
      assert.equal(endpoint.origin, local);
      assert.equal(req.headers.authorization, "Bearer example-key");
      const path = endpoint.pathname;
      function respond(data: unknown, status = 200, headers?: Record<string, string>) {
        return HttpClientResponse.fromWeb(
          req,
          Response.json(data, { status, ...(headers ? { headers } : {}) }),
        );
      }
      if (path === "/api/companies") return respond([{ id: "company", name: "Engineering" }]);
      if (path.endsWith("/projects")) return respond(state.projects);
      if (path.endsWith("/agents"))
        return respond([
          { id: "lead", name: "Engineering lead" },
          { id: "junior", name: "software-junior" },
        ]);
      if (req.method === "GET") {
        if (path.endsWith("/issues")) {
          const after = endpoint.searchParams.get("afterId");
          const start = after ? issues.findIndex((issue) => issue.id === after) + 1 : 0;
          const items = issues.slice(start, start + 100);
          return respond(items, 200, {
            "X-Paperclip-Has-More": String(start + 100 < issues.length),
            "X-Paperclip-Next-After-Id": state.brokenCursor ? "" : (items.at(-1)?.id ?? ""),
          });
        }
        return respond(issues.find((issue) => path.endsWith(`/${issue.id}`))!);
      }
      assert.equal(req.method, "POST");
      if (req.body._tag !== "Uint8Array") return assert.fail("expected JSON body");
      const body = JSON.parse(new TextDecoder().decode(req.body.body));
      posts.push(body);
      if (state.noId || state.skipped || state.status !== 201)
        return respond(
          { id: state.noId ? null : "issue", status: state.skipped ? "skipped" : "todo" },
          state.status,
        );
      const issue = { ...body, id: `issue-${issues.length + 1}` };
      issues.push(issue);
      return respond(issue, 201);
    }),
  );
  const api = connect(local, key).pipe(Effect.provideService(HttpClient.HttpClient, client));
  const send = (db: Ledger) => deliver(db, api, dir);
  return { state, issues, posts, send, client, key };
});
it("keeps a single patch owner and a monotonic watermark on partial backfill", () =>
  testCase((f) =>
    Effect.gen(function* () {
      yield* save(f.db, [fork], later);
      yield* save(f.db, [fork], later);
      const k = candidate("b".repeat(40), "zt-hky/k-code");
      yield* save(f.db, [{ ...k, members: [{ ...k.members[0], patchId: fork.sha }] }]);
      assert.deepEqual(one(f.db, "SELECT watermark FROM last_scan"), { watermark: later });
      assert.deepEqual(rows(f.db, "SELECT sha,also_seen_in FROM fork_candidates"), [
        { sha: fork.sha, also_seen_in: JSON.stringify([k.repo]) },
      ]);
    }),
  ));
it("rejects malformed or partial scans before creating the ledger", () =>
  testCase((f) =>
    Effect.gen(function* () {
      const db = `${f.dir}/new/ledger`;
      const file = `${f.dir}/scan`;
      for (const changes of [
        { schemaVersion: 2 },
        { schemaVersion: true },
        { scanComplete: false },
        { generatedAt: "2026-02-31T00:00:00.000Z" },
        { refCursors: { [upstream]: { ref: { status: "active", tip: "bad" } } } },
        { ghsaCursors: { [upstream]: { latestUpdatedAt: null, seenIds: [advisory.advisoryId] } } },
        { policyVersion: 1 },
        { candidates: [fork, {}] },
        { candidates: [fork, fork] },
        { candidates: [{ ...fork, title: "\ud800" }] },
        {
          candidates: [
            {
              ...fork,
              kind: "signature",
              title: "token crash",
              severity: "P0",
              candidateId: `v2:${fork.repo}:signature:${fork.sha}`,
            },
          ],
        },
        { candidates: [candidate(fork.sha, upstream)] },
        { candidates: [{ ...fork, members: [{ ...fork.members[0], refs: ["bad\nref"] }] }] },
      ]) {
        yield* f.fs.writeFileString(file, JSON.stringify({ ...manifest([fork]), ...changes }));
        yield* Effect.flip(watch({ ...options, db, manifest: file }).pipe(offline));
        assert.isFalse(yield* f.fs.exists(`${f.dir}/new`));
      }
    }),
  ));
it("accepts C1 ref names but rejects optional field type confusion", () =>
  testCase(() =>
    Effect.gen(function* () {
      const c = {
        ...fork,
        members: [{ ...fork.members[0], refs: ["refs/heads/\u0085"] }],
      } as const;
      assert.deepEqual(
        (yield* readManifest(Buffer.from(JSON.stringify(manifest([c]))))).candidates,
        [c],
      );
      for (const changes of [
        { relevantPaths: [] },
        { patchId: "" },
        { refs: [false] },
        { platformReviewRequired: 1 },
      ]) {
        const invalid = { ...fork, members: [{ ...fork.members[0], ...changes }] };
        const error = yield* Effect.flip(
          readManifest(Buffer.from(JSON.stringify(manifest([invalid])))),
        );
        assert.match(error.message, /manifest/);
      }
    }),
  ));
it("routes one revision-aware fast lane to Security even while fork discovery is blocked", () =>
  testCase((f) =>
    Effect.gen(function* () {
      const { api, issues } = boardFixture();
      const send = () => deliver(f.db, Effect.succeed(api), f.dir, undefined, false);
      yield* save(f.db, [fork, advisory, rewrite]);
      yield* send();
      assert.deepEqual(
        issues.map((i) => i.projectId),
        ["Security"],
      );
      assert.notInclude(issues[0]!.description, ref);
      issues[0]!.status = "done";
      yield* send();
      assert.isEmpty(rows(f.db, "SELECT * FROM fast_lane_events WHERE acknowledged=0"));
      yield* save(f.db, [{ ...advisory, updatedAt: later }], later);
      yield* send();
      assert.equal(issues[0]!.status, "todo");
      issues[0]!.status = "done";
      f.db.exec("UPDATE fast_lane_events SET delivered_at=NULL WHERE acknowledged=0");
      yield* send();
      yield* save(f.db, [advisory]);
      yield* send();
      assert.lengthOf(issues, 1);
      assert.equal(issues[0]!.status, "done");
      assert.deepEqual(
        one(
          f.db,
          "SELECT updated_at,acknowledged FROM fast_lane_events WHERE kind='security_advisory'",
        ),
        { updated_at: later, acknowledged: 1 },
      );
      const secondRewrite = {
        ...rewrite,
        oldTip: "b".repeat(40),
        newTip: "c".repeat(40),
        candidateId: `v2:${upstream}:ref_rewritten:${ref}:${"b".repeat(40)}:${"c".repeat(40)}`,
      } as const;
      const returnRewrite = {
        ...rewrite,
        oldTip: "c".repeat(40),
        newTip: "b".repeat(40),
        candidateId: `v2:${upstream}:ref_rewritten:${ref}:${"c".repeat(40)}:${"b".repeat(40)}`,
      } as const;
      yield* save(f.db, [secondRewrite], "2026-12-03T10:00:00.000Z");
      yield* send();
      assert.equal(issues[0]!.status, "todo");
      issues[0]!.status = "done";
      yield* send();
      assert.isEmpty(rows(f.db, "SELECT * FROM fast_lane_events WHERE acknowledged=0"));
      yield* save(f.db, [returnRewrite], "2026-12-04T10:00:00.000Z");
      yield* send();
      assert.equal(issues[0]!.status, "todo");
      assert.equal(
        rows(f.db, "SELECT event_key FROM fast_lane_events WHERE kind='ref_rewritten'").length,
        3,
      );
      issues[0]!.status = "done";
      yield* send();
      assert.isEmpty(rows(f.db, "SELECT * FROM fast_lane_events WHERE acknowledged=0"));
      yield* save(f.db, [rewrite], "2026-12-05T10:00:00.000Z");
      yield* send();
      assert.equal(issues[0]!.status, "todo");
    }),
  ));
it("keeps the backlog through missing routing, HTTP errors, redirects and unconfirmed writes", () =>
  testCase((f) =>
    Effect.gen(function* () {
      const { state, send, posts } = yield* paperclip(f.dir);
      yield* save(f.db, [fork]);
      state.projects = [];
      assert.match((yield* Effect.flip(send(f.db))).message, /missing or ambiguous/);
      assert.isEmpty(posts);
      state.projects = [{ id: "project", name: "canicode" }];
      for (const [status, skipped, noId] of [
        [503, false, false],
        [302, false, false],
        [202, false, false],
        [201, true, false],
        [201, false, true],
      ] as const) {
        Object.assign(state, { status, skipped, noId });
        yield* Effect.flip(send(f.db));
        assert.deepEqual(one(f.db, "SELECT issue FROM cycle_runs"), { issue: null });
      }
      state.noId = false;
      yield* send(f.db);
      assert.deepEqual(one(f.db, "SELECT issue FROM cycle_runs"), { issue: "issue-1" });
      assert.isTrue(posts.every((p) => p.visibility === "private"));
      assert.equal(new Set(posts.map((p) => p.idempotencyKey)).size, 1);
    }),
  ));
it("does not reserve an incomplete cycle after scan discovery fails", () =>
  testCase((f) =>
    Effect.gen(function* () {
      const api = yield* paperclip(f.dir);
      yield* save(f.db, [fork]);
      f.respond = () => failure("GitHub unavailable");
      const error = yield* Effect.flip(
        watch({ ...options, apiKeyFile: api.key, db: `${f.dir}/watch.sqlite` }).pipe(
          Effect.provideService(HttpClient.HttpClient, api.client),
        ),
      );
      assert.match(error.message, /GitHub unavailable/);
      assert.isEmpty(api.posts);
    }),
  ));
it("leaves a new ledger absent when there are no completed hosted runs", () =>
  testCase((f) =>
    Effect.gen(function* () {
      f.respond = () => output([{ workflow_runs: [], total_count: 0 }]);
      const db = `${f.dir}/new/db`;
      yield* watch({ ...options, db }).pipe(offline);
      assert.isFalse(yield* f.fs.exists(db));
    }),
  ));
it("finds a later closed receipt after reset and refuses a truncated issue listing", () =>
  testCase((f) =>
    Effect.gen(function* () {
      const api = yield* paperclip(f.dir);
      api.issues.push(
        ...Array.from({ length: 100 }, (_, i) => ({
          id: `old-${i}`,
          status: "done",
          description: "other",
        })),
      );
      yield* save(f.db, [fork]);
      yield* api.send(f.db);
      api.issues.at(-1)!.status = "closed";
      const db = yield* openLedger(`${f.dir}/reset`, false);
      yield* save(db, [fork]);
      api.state.brokenCursor = true;
      assert.match((yield* Effect.flip(api.send(db))).message, /pagination/);
      api.state.brokenCursor = false;
      yield* api.send(db);
      assert.deepEqual(one(db, "SELECT issue FROM cycle_runs"), { issue: "issue-101" });
      assert.lengthOf(api.posts, 1);
    }),
  ));
it("matches only the first nonempty top-level receipt, never embedded or child markers", () =>
  testCase((f) =>
    Effect.gen(function* () {
      const { send, posts, issues } = yield* paperclip(f.dir);
      yield* save(f.db, [fork]);
      yield* send(f.db);
      const marker = `Canicode-Watch-Receipt: sha256:${sha256(posts[0]!.idempotencyKey)}`;
      issues.pop();
      f.db.exec("UPDATE cycle_runs SET issue=NULL");
      issues.push(
        { id: "child", status: "closed", parentId: "parent", description: marker },
        { id: "quote", status: "done", description: `Notes\n${marker}` },
        { id: "indent", status: "done", description: ` ${marker}` },
      );
      yield* send(f.db);
      assert.equal(posts[1]!.description.split("\n")[0], marker);
      assert.deepEqual(one(f.db, "SELECT issue FROM cycle_runs"), { issue: "issue-4" });
    }),
  ));
it("dry-run copies the live ledger and never creates issues or commits a recovery", () =>
  testCase((f) =>
    Effect.gen(function* () {
      const api = yield* paperclip(f.dir);
      yield* save(f.db, [fork]);
      f.db.prepare("INSERT INTO missing_artifacts VALUES ('1:1',1,1,0,?)").run(when);
      const path = `${f.dir}/watch.sqlite`;
      const before = yield* f.fs.readFile(path);
      const file = `${f.dir}/scan`;
      yield* f.fs.writeFileString(file, JSON.stringify(manifest([advisory])));
      yield* watch({
        ...options,
        dryRun: true,
        db: path,
        manifest: file,
        recover: "1:1",
        apiKeyFile: api.key,
      }).pipe(Effect.provideService(HttpClient.HttpClient, api.client));
      assert.deepEqual(yield* f.fs.readFile(path), before);
      assert.isEmpty(api.posts);
      assert.deepEqual(rows(f.db, "SELECT artifact_key FROM missing_artifacts"), [
        { artifact_key: "1:1" },
      ]);
    }),
  ));
it("does not allow integration overrides or ambiguous recovery arguments", () =>
  testCase((f) =>
    Effect.gen(function* () {
      for (const args of [
        { integrate: true, db: `${f.dir}/watch.sqlite` },
        { recover: "1:1" },
        { manifest: "file", recover: "0:1" },
        { manifest: "file", recover: "1:2:3:4" },
        { manifest: "file", migrateV2: true },
      ]) {
        assert.match(
          (yield* Effect.flip(watch({ ...options, ...args }).pipe(offline))).message,
          /integration uses|--recover/,
        );
      }
    }),
  ));
it("rejects non-literal loopback URLs before touching the key or ledger", () =>
  testCase((f) =>
    Effect.gen(function* () {
      for (const apiUrl of [
        "http://example.test",
        "http://localhost",
        "https://127.0.0.1",
        "http://127.0.0.1@example.test",
        "http://127.0.0.2",
        "http://[::2]",
        "http://127.0.0.1:0",
        "http://127.0.0.1:65536",
      ]) {
        const error = yield* Effect.flip(
          watch({ ...options, apiUrl, manifest: "missing", db: `${f.dir}/missing` }).pipe(offline),
        );
        assert.match(error.message, /literal loopback/);
      }
      assert.isFalse(yield* f.fs.exists(`${f.dir}/missing`));
      assert.isTrue(validUrl("http://[::1]:49152"));
    }),
  ));
it("rejects public, multi-line, oversized, relative, store and FIFO credentials", () =>
  testCase((f) =>
    Effect.gen(function* () {
      const { fs, dir } = f;
      const key = `${dir}/credential`;
      yield* fs.writeFileString(key, "key\n", { mode: 0o600 });
      assert.equal(Redacted.value(yield* readCredential(key)), "key");
      yield* fs.chmod(key, 0o644);
      yield* run("mkfifo", [`${dir}/pipe`]);
      for (const value of [key, "relative", "/nix/store/fake", `${dir}/pipe`])
        assert.match((yield* Effect.flip(readCredential(value))).message, /protected/);
      yield* fs.chmod(key, 0o600);
      for (const value of ["", "key\nmore", "a".repeat(65537)]) {
        yield* fs.writeFileString(key, value);
        assert.match((yield* Effect.flip(readCredential(key))).message, /protected/);
      }
    }),
  ));
it("bounds actual command output without relying on GitHub size metadata", () =>
  testCase(() =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        execute("node", ["-e", `process.stdout.write(Buffer.alloc(${archiveLimit + 1}))`], {
          limit: archiveLimit,
        }),
      );
      assert.include(error.message, String(archiveLimit));
    }),
  ));
it("keeps empty scans silent, waits four days and retires a fully deferred s2code cycle without advancing cursors", () =>
  testCase((f) =>
    Effect.gen(function* () {
      const { api, issues } = boardFixture();
      const send = () => deliver(f.db, Effect.succeed(api), f.dir);
      const s2Fork = candidate("a".repeat(40), "shuv1337/s2code");
      yield* save(f.db, []);
      yield* send();
      assert.isEmpty(issues);
      f.db.exec(
        `INSERT INTO cycle_runs(branch,opened_at,state,ranges) VALUES ('old',strftime('%FT%H:%M:%fZ','now','-3 days'),'merged','[]')`,
      );
      yield* save(f.db, [s2Fork]);
      yield* send();
      assert.isEmpty(issues);
      f.db.exec(`UPDATE cycle_runs SET opened_at=strftime('%FT%H:%M:%fZ','now','-5 days')`);
      yield* send();
      assert.lengthOf(issues, 1);
      assert.equal(issues[0]!.assigneeAgentId, "lead");
      assert.isUndefined(issues[0]!.executionPolicy);
      yield* watch({
        ...options,
        db: f.dir + "/watch.sqlite",
        defer: s2Fork.candidateId,
        needsTag: "v0.1.17",
      }).pipe(offline);
      yield* send();
      assert.equal(issues[0]!.status, "cancelled");
      assert.isUndefined(one(f.db, "SELECT 1 FROM cycle_runs WHERE state='active'"));
      assert.isUndefined(one(f.db, "SELECT 1 FROM range_receipts"));
    }),
  ));
it("ingests a saved manifest and enforces s2code-only post-baseline deferrals", () =>
  testCase((f) =>
    Effect.gen(function* () {
      const file = `${f.dir}/local.json`;
      const db = `${f.dir}/watch.sqlite`;
      const s2Fork = candidate("b".repeat(40), "shuv1337/s2code");
      const args = [
        `${import.meta.dirname}/watch.ts`,
        "--manifest",
        file,
        "--db",
        db,
        "--api-url",
        local,
        "--ingest-only",
      ];
      yield* f.fs.writeFileString(file, JSON.stringify(manifest([fork, s2Fork])));
      yield* execute("node", [...args, "--dry-run"]);
      assert.isUndefined(one(f.db, "SELECT 1 FROM fork_candidates"));
      yield* execute("node", args);
      assert.deepEqual(rows(f.db, "SELECT candidate_id FROM fork_candidates ORDER BY rowid"), [
        { candidate_id: fork.candidateId },
        { candidate_id: s2Fork.candidateId },
      ]);
      f.db.prepare("INSERT INTO missing_artifacts VALUES ('10:1:2',10,1,2,?)").run(when);
      yield* execute("node", [...args, "--recover", "10:1:2"]);
      assert.isUndefined(one(f.db, "SELECT 1 FROM missing_artifacts"));
      assert.deepEqual(one(f.db, "SELECT artifact_key FROM recovered_artifacts"), {
        artifact_key: "10:1:2",
      });
      assert.match(
        (yield* Effect.flip(
          watch({ ...options, db, defer: fork.candidateId, needsTag: "v0.1.17" }).pipe(offline),
        )).message,
        /shuv1337\/s2code/,
      );
      assert.match(
        (yield* Effect.flip(
          watch({ ...options, db, defer: s2Fork.candidateId, needsTag: "v0.1.14" }).pipe(offline),
        )).message,
        /newer than baseline/,
      );
      // A merged v0.1.17 wave advances the deferral baseline even before the bundled policy changes.
      f.db
        .prepare(
          "INSERT INTO waves(branch,base_tag,base_commit,target_tag,target_commit,state) VALUES ('sync/t3code-v0.1.17','v0.1.14',?, 'v0.1.17', ?, 'merged')",
        )
        .run("f".repeat(40), "9".repeat(40));
      assert.match(
        (yield* Effect.flip(
          watch({ ...options, db, defer: s2Fork.candidateId, needsTag: "v0.1.17" }).pipe(offline),
        )).message,
        /newer than baseline v0\.1\.17/,
      );
      yield* watch({ ...options, db, defer: s2Fork.candidateId, needsTag: "v0.1.18" }).pipe(
        offline,
      );
      assert.deepEqual(
        one(
          f.db,
          "SELECT disposition FROM fork_candidates WHERE candidate_id=?",
          s2Fork.candidateId,
        ),
        { disposition: "deferred:needs-t3-v0.1.18" },
      );
      assert.deepEqual(
        one(f.db, "SELECT disposition FROM fork_candidates WHERE candidate_id=?", fork.candidateId),
        { disposition: "pending" },
      );
      f.db.prepare("DELETE FROM fork_members WHERE candidate_id=?").run(fork.candidateId);
      f.db.prepare("DELETE FROM fork_candidates WHERE candidate_id=?").run(fork.candidateId);
      yield* deliver(f.db, failure("unexpected Board access"), f.dir);
    }),
  ));

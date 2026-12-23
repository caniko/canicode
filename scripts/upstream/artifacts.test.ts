import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import JSZip from "jszip";
import { collect, history } from "./artifacts.ts";
import {
  candidate,
  type Fixture,
  later,
  manifest,
  output,
  save,
  testCase,
  when,
} from "./fixtures.ts";
import { type Ledger, one, rows } from "./ledger.ts";
import { git, inventory } from "./ports.ts";
import { failure, repo, run } from "./runtime.ts";
import { archiveLimit, manifestLimit } from "./manifest.ts";

const name = "canicode-upstream-watch-candidates";
function workflow(id: number) {
  return {
    id,
    event: "schedule",
    status: "completed",
    head_repository: { full_name: repo },
    run_attempt: 1,
    conclusion: "success",
    updated_at: `2026-12-01T1${id}:00:00Z`,
    run_started_at: "2026-12-01T08:00:00Z",
    head_sha: "d".repeat(40),
  };
}
function artifact(id: number, expired = false) {
  return {
    id,
    name: `${name}-attempt-1`,
    created_at: `2026-12-01T1${Math.floor(id / 10)}:00:00Z`,
    expired,
  };
}
const zip = (data: string) =>
  Effect.promise(() =>
    new JSZip()
      .file("upstream-watch-candidates.json", data)
      .generateAsync({ type: "nodebuffer", compression: "DEFLATE" }),
  );
function hosting(f: Fixture) {
  const listings = new Map<
    number,
    { id: number; name: string; created_at: string; expired: boolean; size_in_bytes?: number }[]
  >();
  const archives = new Map<number, Buffer>();
  const downloads: number[] = [];
  const state = {
    runs: [workflow(1)],
    total: 0,
    count: 0,
    listings,
    archives,
    downloads,
    failListing: false,
  };
  f.respond = (args, input) => {
    assert.isUndefined(input);
    const path = args.find((s) => s.startsWith("repos/"))!;
    if (path.endsWith("/runs"))
      return output([{ workflow_runs: state.runs, total_count: state.total }]);
    const id = Number(path.match(/\/(\d+)\//)![1]);
    if (path.includes("/attempts/")) return output(workflow(id));
    if (path.includes("/artifacts?")) {
      if (state.failListing) return failure("listing failed");
      return output([{ artifacts: listings.get(id) ?? [], total_count: state.count }]);
    }
    downloads.push(id);
    const data = archives.get(id);
    if (!data) return failure("download failed");
    return output(data);
  };
  return state;
}
const tick = Effect.fn("Test.tick")(function* (db: Ledger) {
  yield* collect(db, yield* history(), false);
});
const gaps = (db: Ledger) =>
  rows<{ artifact_key: string }>(
    db,
    "SELECT artifact_key FROM missing_artifacts ORDER BY artifact_key",
  ).map((r) => r.artifact_key);
const receipts = (db: Ledger) =>
  rows<{ run_key: string }>(
    db,
    "SELECT run_key FROM ingested_runs WHERE run_id IS NOT NULL ORDER BY run_key",
  ).map((r) => r.run_key);
const scan = (id: number) => zip(JSON.stringify(manifest([candidate(String(id).repeat(40))])));
const preparePolicy = Effect.fn("Test.policy")(function* (f: Fixture, overrideJson?: string) {
  const policy =
    overrideJson ??
    (yield* f.fs.readFileString(`${import.meta.dirname}/../../docs/internals/upstream-watch.json`));
  if (!(yield* f.fs.exists(`${f.dir}/HEAD`))) {
    yield* git("init", "--quiet", "--bare");
  }
  const object = (args: string[], input: string) =>
    run("git", args, { cwd: f.dir, input }).pipe(Effect.map((b) => b.toString().trim()));
  const blob = yield* object(["hash-object", "-w", "--stdin"], policy);
  const internals = yield* object(["mktree"], `100644 blob ${blob}\tupstream-watch.json\n`);
  const docs = yield* object(["mktree"], `040000 tree ${internals}\tinternals\n`);
  return yield* object(["mktree"], `040000 tree ${docs}\tdocs\n`);
});

it("does not consume incomplete or foreign runs", () =>
  testCase((f) =>
    Effect.gen(function* () {
      const state = hosting(f);
      state.runs = [
        { ...workflow(1), status: "in_progress", conclusion: "" },
        { ...workflow(2), event: "pull_request" },
        { ...workflow(3), head_repository: { full_name: "other/repo" } },
      ];
      yield* tick(f.db);
      assert.deepEqual(receipts(f.db), []);
      assert.deepEqual(gaps(f.db), []);
      state.runs = [{ ...workflow(1), conclusion: "failure" }];
      assert.match((yield* Effect.flip(tick(f.db))).message, /no successful/);
    }),
  ));
it("receipts retained v1 archives without reopening their candidates or advancing the scan", () =>
  testCase((f) =>
    Effect.gen(function* () {
      const state = hosting(f);
      state.listings.set(1, [artifact(10)]);
      state.archives.set(
        10,
        yield* zip(JSON.stringify({ ...manifest([candidate()]), policyVersion: 1 })),
      );
      yield* tick(f.db);
      yield* tick(f.db);
      assert.deepEqual(state.downloads, [10]);
      assert.deepEqual(receipts(f.db), ["1:1", "1:1:10"]);
      assert.isUndefined(one(f.db, "SELECT 1 FROM last_scan"));
      assert.isUndefined(one(f.db, "SELECT 1 FROM fork_candidates"));
    }),
  ));
it("recovers an earlier successful attempt after a failed rerun, matching legacy archives by window", () =>
  testCase((f) =>
    Effect.gen(function* () {
      const state = hosting(f);
      state.runs = [
        { ...workflow(1), run_attempt: 2, conclusion: "failure" },
        { ...workflow(2), event: "workflow_dispatch" },
      ];
      state.listings.set(1, [
        { ...artifact(10), name },
        { ...artifact(11), name, created_at: later },
        { ...artifact(12), name: `${name}-attempt-2` },
      ]);
      state.listings.set(2, [artifact(20)]);
      state.archives.set(10, yield* scan(1)).set(20, yield* scan(2));
      yield* tick(f.db);
      yield* tick(f.db);
      assert.deepEqual(state.downloads, [10, 20]);
      assert.deepEqual(receipts(f.db), ["1:1", "1:1:10", "2:1", "2:1:20"]);
    }),
  ));
it("persists an expired intermediate delta despite a newer retained scan", () =>
  testCase((f) =>
    Effect.gen(function* () {
      const state = hosting(f);
      state.runs = [workflow(2), workflow(1)];
      state.total = 1001;
      state.listings.set(1, [artifact(10, true)]).set(2, [artifact(20)]);
      state.archives.set(20, yield* scan(2));
      yield* tick(f.db);
      yield* tick(f.db);
      assert.deepEqual(gaps(f.db), ["1:1:10"]);
      assert.deepEqual(receipts(f.db), ["2:1", "2:1:20"]);
      assert.deepEqual(one(f.db, "SELECT anchor FROM run_history_gap"), { anchor: null });
    }),
  ));
it("freezes the pre-gap anchor before discovery and blocks repeated disconnected listings until overlap", () =>
  testCase((f) =>
    Effect.gen(function* () {
      const state = hosting(f);
      state.listings.set(1, [artifact(10)]).set(2, [artifact(20)]);
      state.archives.set(10, yield* scan(1)).set(20, yield* scan(2));
      yield* tick(f.db);
      state.runs = [workflow(2)];
      state.total = 1001;
      state.failListing = true;
      yield* Effect.flip(tick(f.db));
      assert.deepEqual(one(f.db, "SELECT anchor FROM run_history_gap"), { anchor: "1:1" });
      state.failListing = false;
      yield* tick(f.db);
      yield* tick(f.db);
      assert.deepEqual(one(f.db, "SELECT anchor FROM run_history_gap"), { anchor: "1:1" });
      state.runs.push(workflow(1));
      yield* tick(f.db);
      assert.isUndefined(one(f.db, "SELECT anchor FROM run_history_gap"));
      assert.deepEqual(state.downloads, [10, 20]);
    }),
  ));
it("needs full history after a truncated bootstrap, not a local backfill or empty result", () =>
  testCase((f) =>
    Effect.gen(function* () {
      const state = hosting(f);
      state.total = 1001;
      state.listings.set(1, [artifact(10)]);
      state.archives.set(10, yield* scan(1));
      yield* tick(f.db);
      yield* save(f.db, [candidate()]);
      yield* tick(f.db);
      state.runs = [];
      state.total = 0;
      yield* tick(f.db);
      assert.deepEqual(one(f.db, "SELECT anchor FROM run_history_gap"), { anchor: null });
      state.runs = [workflow(1)];
      yield* tick(f.db);
      assert.isUndefined(one(f.db, "SELECT anchor FROM run_history_gap"));
    }),
  ));
it("reconciles exactly the attested expired artifact and accepts only identical replays", () =>
  testCase((f) =>
    Effect.gen(function* () {
      const state = hosting(f);
      state.listings.set(1, [artifact(10, true), artifact(11, true)]);
      yield* Effect.flip(tick(f.db));
      yield* save(f.db, [candidate()], when, "1:1:10");
      yield* save(f.db, [candidate()], when, "1:1:10");
      yield* Effect.flip(save(f.db, [candidate("b".repeat(40))], later, "1:1:10"));
      yield* Effect.flip(save(f.db, [], later, "1:1:99"));
      yield* Effect.flip(tick(f.db));
      assert.deepEqual(gaps(f.db), ["1:1:11"]);
      assert.deepEqual(receipts(f.db), []);
      assert.deepEqual(rows(f.db, "SELECT sha FROM fork_candidates"), [{ sha: candidate().sha }]);
      yield* save(f.db, [], later, "1:1:11");
      yield* tick(f.db);
      assert.deepEqual(gaps(f.db), []);
    }),
  ));
it("rejects an invalid attempt recovery, then ingests a newly visible sibling", () =>
  testCase((f) =>
    Effect.gen(function* () {
      const state = hosting(f);
      assert.match((yield* Effect.flip(tick(f.db))).message, /retention gap/);
      yield* Effect.flip(save(f.db, [{}], when, "1:1"));
      assert.deepEqual(gaps(f.db), ["1:1"]);
      yield* save(f.db, [candidate()], when, "1:1");
      yield* tick(f.db);
      assert.deepEqual(gaps(f.db), []);
      assert.deepEqual(receipts(f.db), []);
      state.listings.set(1, [artifact(11)]);
      state.archives.set(11, yield* scan(1));
      yield* tick(f.db);
      assert.deepEqual(receipts(f.db), ["1:1", "1:1:11"]);
    }),
  ));
it("keeps an empty attempt gap past a later watermark until successful ingestion", () =>
  testCase((f) =>
    Effect.gen(function* () {
      const state = hosting(f);
      yield* Effect.flip(tick(f.db));
      state.runs.push(workflow(2));
      state.listings.set(2, [artifact(20)]);
      state.archives.set(20, yield* scan(2));
      yield* tick(f.db);
      yield* tick(f.db);
      assert.deepEqual(gaps(f.db), ["1:1"]);
      state.listings.set(1, [artifact(10)]);
      yield* Effect.flip(tick(f.db));
      assert.deepEqual(gaps(f.db), ["1:1", "1:1:10"]);
      state.archives.set(10, yield* scan(1));
      yield* tick(f.db);
      assert.deepEqual(gaps(f.db), []);
    }),
  ));
it("checks advertised and decompressed sizes and never imports oversized records", () =>
  testCase((f) =>
    Effect.gen(function* () {
      const state = hosting(f);
      state.listings.set(1, [{ ...artifact(10), size_in_bytes: archiveLimit + 1 }, artifact(11)]);
      state.archives.set(11, yield* zip(" ".repeat(manifestLimit) + JSON.stringify(manifest([]))));
      assert.match((yield* Effect.flip(tick(f.db))).message, /2 GitHub artifact/);
      assert.deepEqual(state.downloads, [11]);
      assert.deepEqual(gaps(f.db), ["1:1:10", "1:1:11"]);
      assert.deepEqual(receipts(f.db), []);
    }),
  ));
it("drains valid siblings and later scans despite corrupt ZIPs and malformed optional fields", () =>
  testCase((f) =>
    Effect.gen(function* () {
      const state = hosting(f);
      state.runs.push(workflow(2));
      state.listings.set(1, [artifact(10), artifact(11), artifact(12)]).set(2, [artifact(20)]);
      state.archives
        .set(10, Buffer.from("bad"))
        .set(11, yield* scan(1))
        .set(20, yield* scan(2));
      state.archives.set(
        12,
        yield* zip(JSON.stringify(manifest([{ ...candidate(), members: [{}] }]))),
      );
      yield* Effect.flip(tick(f.db));
      assert.deepEqual(receipts(f.db), ["1:1:11", "2:1", "2:1:20"]);
      assert.deepEqual(gaps(f.db), ["1:1:10", "1:1:12"]);
      state.archives.set(10, yield* scan(3)).set(12, yield* scan(4));
      yield* tick(f.db);
      assert.deepEqual(state.downloads, [10, 11, 12, 20, 10, 12]);
      assert.deepEqual(receipts(f.db), ["1:1", "1:1:10", "1:1:11", "1:1:12", "2:1", "2:1:20"]);
    }),
  ));
it("blocks a cached cycle from discovery through listing failure and download retry", () =>
  testCase((f) =>
    Effect.gen(function* () {
      const state = hosting(f);
      state.listings
        .set(1, [artifact(10)])
        .set(2, [artifact(20)])
        .set(3, [artifact(30)]);
      state.archives.set(10, yield* scan(1)).set(30, yield* scan(3));
      yield* tick(f.db);
      const base = yield* preparePolicy(f);
      const check = () => inventory(f.db, base, Date.parse(later));
      assert.equal((yield* check()).cutoff, when);
      const parsedPolicy = JSON.parse(
        yield* f.fs.readFileString(
          `${import.meta.dirname}/../../docs/internals/upstream-watch.json`,
        ),
      ) as Record<string, unknown>;
      const reorderedPolicy = Object.fromEntries(Object.entries(parsedPolicy).reverse());
      const reorderedBase = yield* preparePolicy(f, JSON.stringify(reorderedPolicy));
      assert.equal((yield* inventory(f.db, reorderedBase, Date.parse(later))).cutoff, when);
      state.runs.unshift(workflow(3), workflow(2));
      state.failListing = true;
      assert.match((yield* Effect.flip(tick(f.db))).message, /listing failed/);
      assert.deepEqual(gaps(f.db), ["2:1", "3:1"]);
      assert.match((yield* Effect.flip(check())).message, /missing scan artifacts/);
      state.failListing = false;
      assert.match((yield* Effect.flip(tick(f.db))).message, /failed validation or download/);
      assert.deepEqual(gaps(f.db), ["2:1:20"]);
      assert.match((yield* Effect.flip(check())).message, /missing scan artifacts/);
      state.archives.set(20, yield* scan(2));
      yield* tick(f.db);
      assert.deepEqual(gaps(f.db), []);
      assert.equal((yield* check()).cutoff, when);
      assert.deepEqual(state.downloads, [10, 20, 30, 20]);
    }),
  ));
it("blocks a cached integration cycle on failed middle downloads and history gaps", () =>
  testCase((f) =>
    Effect.gen(function* () {
      const state = hosting(f);
      state.runs = [workflow(3), workflow(2), workflow(1)];
      for (const n of [1, 2, 3]) state.listings.set(n, [artifact(n * 10)]);
      state.archives.set(10, yield* scan(1)).set(30, yield* scan(3));
      yield* Effect.flip(tick(f.db));
      assert.deepEqual(gaps(f.db), ["2:1:20"]);
      const base = yield* preparePolicy(f);
      const check = (hour: number) => inventory(f.db, base, Date.UTC(2026, 11, 2, hour));
      assert.match((yield* Effect.flip(check(6))).message, /missing scan artifacts/);
      state.listings.set(2, []);
      yield* tick(f.db);
      assert.deepEqual(gaps(f.db), ["2:1:20"]);
      state.listings.set(2, [artifact(20)]);
      state.archives.set(20, yield* scan(2));
      yield* tick(f.db);
      assert.deepEqual(gaps(f.db), []);
      assert.deepEqual(state.downloads, [10, 20, 30, 20]);
      assert.equal((yield* check(6)).cutoff, when);
      assert.equal((yield* check(7)).cutoff, when);
      f.db.exec("INSERT INTO run_history_gap VALUES (1,NULL)");
      assert.match((yield* Effect.flip(check(7))).message, /incomplete scan history/);
    }),
  ));
it("retains a truncated listing barrier until all siblings are known", () =>
  testCase((f) =>
    Effect.gen(function* () {
      const state = hosting(f);
      state.count = 2;
      state.listings.set(1, [artifact(10)]);
      state.archives.set(10, yield* scan(1)).set(11, yield* scan(2));
      yield* tick(f.db);
      assert.deepEqual(gaps(f.db), ["1:1"]);
      assert.deepEqual(receipts(f.db), ["1:1:10"]);
      state.listings.set(1, [artifact(10), artifact(11)]);
      yield* tick(f.db);
      assert.deepEqual(receipts(f.db), ["1:1", "1:1:10", "1:1:11"]);
      assert.deepEqual(gaps(f.db), []);
    }),
  ));
it("does not forget an expired sibling after it disappears or re-fetch an unrelated completed attempt", () =>
  testCase((f) =>
    Effect.gen(function* () {
      const state = hosting(f);
      state.runs.push(workflow(2));
      state.listings.set(1, [artifact(10, true), artifact(11)]).set(2, [artifact(20)]);
      state.archives.set(11, yield* scan(1)).set(20, yield* scan(2));
      yield* tick(f.db);
      state.listings.set(1, [artifact(11)]);
      yield* tick(f.db);
      assert.deepEqual(gaps(f.db), ["1:1:10"]);
      assert.deepEqual(receipts(f.db), ["1:1:11", "2:1", "2:1:20"]);
      assert.deepEqual(state.downloads, [11, 20]);
      yield* save(f.db, [], when, "1:1:10");
      yield* tick(f.db);
      assert.include(receipts(f.db), "1:1");
    }),
  ));

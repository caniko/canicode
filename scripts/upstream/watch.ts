#!/usr/bin/env node
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import { Command, Flag } from "effect/cli";
import policy from "../../docs/internals/upstream-watch.json" with { type: "json" };
import { collect, history } from "./artifacts.ts";
import { integrate } from "./integrate.ts";
import { ingest, lockPublisher, one, openLedger, rows, type Scan } from "./ledger.ts";
import { isTag, manifestLimit, readManifest } from "./manifest.ts";
import { connect, deliver, validUrl } from "./paperclip.ts";
import { bounded, Commands, ensure, execute, failure, setting, sha256 } from "./runtime.ts";

function semverAfter(candidate: string, baseline: string) {
  const parseTag = (tag: string) => {
    const match = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(tag);
    return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
  };
  const a = parseTag(candidate);
  const b = parseTag(baseline);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) {
    if (a[i]! !== b[i]!) return a[i]! > b[i]!;
  }
  return false;
}
interface Options {
  db?: string | undefined;
  manifest?: string | undefined;
  recover?: string | undefined;
  apiUrl?: string | undefined;
  apiKeyFile?: string | undefined;
  dryRun: boolean;
  integrate: boolean;
  migrateV2?: boolean;
  preflightJson?: string | undefined;
  defer?: string | undefined;
  needsTag?: string | undefined;
  out?: string | undefined;
  ingestOnly?: boolean;
  skipWave?: boolean;
}
export const watch = Effect.fn("Upstream.watch")(function* (options: Options) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const home =
    (yield* setting("XDG_STATE_HOME")) || paths.join(yield* Config.String("HOME"), ".local/state");
  const defaultDb = paths.join(home, "canicode-watch/state.sqlite");
  const apiUrl = yield* setting("PAPERCLIP_API_URL");
  const keyFile = yield* setting("PAPERCLIP_API_KEY_FILE");
  const {
    db: path = defaultDb,
    manifest,
    recover,
    migrateV2,
    preflightJson,
    skipWave = false,
    dryRun,
  } = options;
  yield* ensure(
    [
      options.integrate,
      migrateV2,
      options.defer || options.needsTag,
      manifest || preflightJson,
    ].filter(Boolean).length <= 1,
    "integration uses only the deployed watch ledger and Board; choose one mode",
  );
  yield* ensure(
    !(preflightJson && skipWave),
    "--skip-wave cannot be combined with --preflight-json",
  );
  const url = options.apiUrl ?? (apiUrl || "http://127.0.0.1:3117");
  const key = options.apiKeyFile ?? keyFile;
  if (options.integrate)
    yield* ensure(
      path === defaultDb && url === apiUrl && key === keyFile,
      "integration uses only the deployed watch ledger and Board",
    );
  yield* ensure(
    validUrl(url),
    "Paperclip API URL must use http with literal loopback 127.0.0.1 or [::1]",
  );
  if (recover !== undefined)
    yield* ensure(
      manifest && /^[1-9]\d*(?::[1-9]\d*){1,2}$/.test(recover),
      "--recover RUN:ATTEMPT[:ARTIFACT] requires --manifest FILE",
    );
  if (migrateV2) {
    const db = yield* openLedger(path, dryRun, true);
    const summary =
      one<{ summary: string }>(db, "SELECT summary FROM legacy_v1_archive_meta")?.summary ??
      '{"policyVersion":2,"archived":{},"landed":[]}';
    const file = options.out ?? paths.join(paths.dirname(path), "migration-v2.json");
    if (!dryRun) {
      yield* ensure(
        paths.resolve(file) !== paths.resolve(path),
        "migration summary must not overwrite the ledger",
      );
      const tmp = yield* fs.makeTempFileScoped({ directory: paths.dirname(file) });
      yield* fs.writeFileString(tmp, summary + "\n", { mode: 0o600 });
      yield* fs.rename(tmp, file);
    }
    return yield* Console.log(summary);
  }
  if (options.defer || options.needsTag) {
    yield* ensure(
      options.defer && isTag(options.needsTag),
      "use --defer CANDIDATE_ID --needs-tag vX.Y.Z",
    );
    const db = yield* openLedger(path, dryRun);
    if (!dryRun) yield* lockPublisher(path);
    const candidateTags = [
      policy.canicodeBaseline.upstreamTag,
      ...rows<{ tag: string }>(
        db,
        `SELECT base_tag AS tag FROM waves WHERE state IN ('pending','active')
         UNION ALL
         SELECT target_tag AS tag FROM waves WHERE state='merged'`,
      ).map((r) => r.tag),
    ];
    const baselineTag = candidateTags.reduce(
      (best, tag) => (semverAfter(tag, best) ? tag : best),
      policy.canicodeBaseline.upstreamTag,
    );
    yield* ensure(
      semverAfter(options.needsTag!, baselineTag),
      `deferred target tag must be newer than baseline ${baselineTag}`,
    );
    const candidate = one<{ repo: string; disposition: string }>(
      db,
      "SELECT repo, disposition FROM fork_candidates WHERE candidate_id=?",
      options.defer!,
    );
    yield* ensure(candidate?.disposition === "pending", "candidate is not pending");
    yield* ensure(
      candidate?.repo === "shuv1337/s2code",
      "only pending shuv1337/s2code candidates may be deferred to a t3code wave",
    );
    const result = db
      .prepare(
        `UPDATE fork_candidates SET disposition=? WHERE candidate_id=? AND repo='shuv1337/s2code' AND disposition='pending'`,
      )
      .run(`deferred:needs-t3-${options.needsTag}`, options.defer!);
    return yield* ensure(result.changes === 1, "candidate is not pending");
  }
  let scan: Scan | undefined;
  if (manifest) {
    const bytes = yield* bounded(fs.stream(manifest), manifestLimit);
    scan = { key: `local:${sha256(bytes)}`, manifest: yield* readManifest(bytes), recover };
  }
  let db = scan || (yield* fs.exists(path)) ? yield* openLedger(path, dryRun) : undefined;
  const board = connect(url, key);
  if (options.integrate) {
    if (!db) return yield* failure("ingest a v2 scan before starting integration");
    return yield* integrate(db, yield* board, path, dryRun);
  }
  const fetch = yield* Effect.result(
    Effect.gen(function* () {
      if (scan) return yield* ingest(db!, scan, dryRun);
      if (preflightJson) return yield* ensure(db, "ingest a v2 scan before wave preflight");
      const window = yield* history();
      if (
        !db &&
        !window.truncated &&
        !window.completed &&
        !window.runs.some((r) => r.run_attempt > 1)
      ) {
        return yield* Console.log("No completed Canicode upstream watch runs yet");
      }
      db ??= yield* openLedger(path, dryRun);
      yield* collect(db, window, dryRun);
    }),
  );
  if (Result.isFailure(fetch) && (scan || preflightJson)) return yield* Effect.fail(fetch.failure);
  if (db) {
    const gaps = rows<{ artifact_key: string }>(
      db,
      "SELECT artifact_key FROM missing_artifacts ORDER BY first_seen_at LIMIT 10",
    );
    if (gaps.length)
      yield* Console.error(
        "Recover a saved scan with --manifest FILE --recover RUN:ATTEMPT[:ARTIFACT]. Outstanding keys:",
        gaps.map((gap) => gap.artifact_key).join(", "),
      );
    if (!options.ingestOnly && !dryRun) {
      yield* lockPublisher(path);
      const snapshots =
        (yield* setting("CANICODE_SNAPSHOT_DIR")) || paths.join(paths.dirname(path), "snapshots");
      yield* deliver(db, board, snapshots, preflightJson, Result.isSuccess(fetch), skipWave);
    }
  }
  if (Result.isFailure(fetch)) return yield* Effect.fail(fetch.failure);
}, Effect.scoped);

const command = Command.make(
  "canicode-upstream-watch",
  {
    manifest: Flag.String("manifest").pipe(
      Flag.withDescription("Read a saved scan instead of querying GitHub Actions."),
      Flag.optional,
    ),
    recover: Flag.String("recover").pipe(
      Flag.withDescription("Attest the saved scan for RUN:ATTEMPT[:ARTIFACT]."),
      Flag.optional,
    ),
    db: Flag.String("db").pipe(Flag.optional),
    apiUrl: Flag.String("api-url").pipe(Flag.optional),
    apiKeyFile: Flag.String("api-key-file").pipe(Flag.optional),
    migrateV2: Flag.Boolean("migrate-v2").pipe(Flag.withDefault(false)),
    out: Flag.String("out").pipe(Flag.optional),
    preflightJson: Flag.String("preflight-json").pipe(Flag.optional),
    defer: Flag.String("defer").pipe(Flag.optional),
    needsTag: Flag.String("needs-tag").pipe(Flag.optional),
    ingestOnly: Flag.Boolean("ingest-only").pipe(Flag.withDefault(false)),
    skipWave: Flag.Boolean("skip-wave").pipe(
      Flag.withDescription("Deliver alerts and fork digests without opening a milestone wave."),
      Flag.withDefault(false),
    ),
    integrate: Flag.Boolean("integrate").pipe(
      Flag.withDescription("Advance the deployed integration queue."),
      Flag.withDefault(false),
    ),
    dryRun: Flag.Boolean("dry-run").pipe(
      Flag.withDescription("Plan ingestion and delivery without persistent writes."),
      Flag.withDefault(false),
    ),
  },
  (args) =>
    watch({
      ...args,
      manifest: Option.getOrUndefined(args.manifest),
      recover: Option.getOrUndefined(args.recover),
      preflightJson: Option.getOrUndefined(args.preflightJson),
      out: Option.getOrUndefined(args.out),
      defer: Option.getOrUndefined(args.defer),
      needsTag: Option.getOrUndefined(args.needsTag),
      db: Option.getOrUndefined(args.db),
      apiUrl: Option.getOrUndefined(args.apiUrl),
      apiKeyFile: Option.getOrUndefined(args.apiKeyFile),
    }),
);

if (import.meta.main) {
  process.umask(0o077);
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provideService(Commands, { run: execute }),
    Effect.provide([NodeServices.layer, NodeHttpClient.layerNodeHttp]),
    NodeRuntime.runMain,
  );
}

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import type * as Scope from "effect/Scope";
import { ingest, type Ledger, openLedger } from "./ledger.ts";
import { type Commit, readManifest } from "./manifest.ts";
import type { Board } from "./paperclip.ts";
import { Commands, encodeJson, execute, failure, sha256, type WatchError } from "./runtime.ts";

export const when = "2026-12-01T10:00:00.000Z";
export const later = "2026-12-02T10:00:00.000Z";
export const path = "apps/server/src/adapter.ts";
export const upstream = "pingdotgg/t3code";
export function candidate(sha = "a".repeat(40), repo = upstream): Commit {
  return { kind: "commit", repo, sha, severity: "P1", title: "Upstream title", policyVersion: 7,
    candidateId: `v1:${repo}:commit:${sha}`, refs: ["refs/heads/main"], relevantPaths: [path], excludedPaths: [], exclusionRules: [],
    inUpstreamMain: false, inCanicodeStable: false, isMergeCommit: false, hasMergeConflictHunks: false,
    securityReviewRequired: false, platformReviewRequired: false };
}
export function manifest(candidates: unknown[], generatedAt = when) {
  return { schemaVersion: 1, policyVersion: 7, scanComplete: true, errors: [], generatedAt,
    canicodeBaseline: { upstreamTag: "v0.1.14", upstreamCommit: "f".repeat(40), effectVersion: "4.2.0" },
    refCursors: { [upstream]: { "refs/heads/main": { status: "active", tip: "1".repeat(40) } } },
    ghsaCursors: { [upstream]: { latestUpdatedAt: when, seenIds: ["GHSA-1234-5678-90ab"] } }, candidates };
}
export const save = Effect.fn("Test.save")(function* (db: Ledger, candidates: unknown[], at = when, recover?: string) {
  const raw = Buffer.from(yield* encodeJson(manifest(candidates, at)));
  yield* ingest(db, { key: `local:${sha256(raw)}`, manifest: yield* readManifest(raw), recover }, false, false);
});
export const output = (value: unknown) => Effect.succeed({ output: Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value)), status: 0 });
export function board(respond: (path: string, body?: object) => unknown): Board {
  const request = <T>(path: string, body?: object) => Effect.try({
    try: () => respond(path, body) as T, catch: () => failure(`request failed: ${path}`),
  });
  return { request, list: <T>(path: string) => request<T[]>(path).pipe(Effect.map((items) => ({ items, headers: {} }))) };
}
export interface Fixture {
  db: Ledger; dir: string; fs: FileSystem.FileSystem;
  respond: (args: string[], input?: string) => Effect.Effect<{ output: Buffer; status: number }, WatchError>;
  merge: (args: string[]) => Effect.Effect<{ output: Buffer; status: number }, WatchError>;
}
const withFixture = Effect.fn("Test.withFixture")(function* <E>(body: (fixture: Fixture) =>
  Effect.Effect<void, E, Commands | Scope.Scope | NodeServices.NodeServices>) {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped();
    const db = yield* openLedger(`${dir}/watch.sqlite`, false);
    const PATH = yield* Config.String("PATH");
    const fixture: Fixture = { db, fs, dir,
      respond: (args) => Effect.die(`unexpected command: ${args.join(" ")}`),
      merge: () => Effect.die("unexpected merge"),
    };
    yield* body(fixture).pipe(
      Effect.provideService(Commands, { run: (exe, args, options) => {
        if (exe === "git" && !args.includes("fetch")) return execute(exe, args, options);
        if (exe === "git") return output("");
        if (exe === "unzip" || exe === "mkfifo") return execute(exe, args, options);
        if (exe === "canix-toolbelt") return fixture.merge(args);
        return fixture.respond(args, options?.input);
      } }),
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord({ PATH, CANICODE_CHECKOUT: dir, HOME: dir }))),
    );
}, Effect.scoped, Effect.provide(NodeServices.layer));

export function testCase<E>(body: (fixture: Fixture) => Effect.Effect<void, E, Commands | Scope.Scope | NodeServices.NodeServices>) {
  return Effect.runPromise(withFixture(body));
}

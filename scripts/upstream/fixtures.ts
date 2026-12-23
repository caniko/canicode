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
export function candidate(sha = "a".repeat(40), repo = "MiaAI-Lab/m3code"): Commit {
  return {
    kind: "commit",
    repo,
    sha,
    title: "Fork title",
    policyVersion: 2,
    candidateId: `v2:${repo}:commit:${sha}`,
    also_seen_in: [],
    members: [
      {
        sha,
        patchId: sha,
        title: "Fork title",
        severity: "P1",
        refs: ["refs/heads/main"],
        relevantPaths: [path],
        excludedPaths: [],
        exclusionRules: [],
        securityReviewRequired: false,
        platformReviewRequired: false,
      },
    ],
  };
}
export function manifest(candidates: unknown[], generatedAt = when) {
  return {
    schemaVersion: 1,
    policyVersion: 2,
    scanComplete: true,
    errors: [],
    generatedAt,
    canicodeHead: "e".repeat(40),
    commitsBehindMain: 0,
    wave: null,
    references: [],
    canicodeBaseline: {
      upstreamTag: "v0.1.14",
      upstreamCommit: "f".repeat(40),
      effectVersion: "4.2.0",
    },
    refCursors: { [upstream]: { "refs/heads/main": { status: "active", tip: "1".repeat(40) } } },
    ghsaCursors: { [upstream]: { latestUpdatedAt: when, seenIds: ["GHSA-1234-5678-90ab"] } },
    candidates,
  };
}
export const save = Effect.fn("Test.save")(function* (
  db: Ledger,
  candidates: unknown[],
  at = when,
  recover?: string,
) {
  const raw = Buffer.from(yield* encodeJson(manifest(candidates, at)));
  yield* ingest(
    db,
    { key: `local:${sha256(raw)}`, manifest: yield* readManifest(raw), recover },
    false,
  );
});
export const output = (value: unknown) =>
  Effect.succeed({
    output: Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value)),
    status: 0,
  });
export function board(respond: (path: string, body?: object) => unknown): Board {
  const request = <T>(path: string, body?: object) =>
    Effect.try({
      try: () => respond(path, body) as T,
      catch: () => failure(`request failed: ${path}`),
    });
  return {
    request,
    list: <T>(path: string) =>
      request<T[]>(path).pipe(Effect.map((items) => ({ items, headers: {} }))),
  };
}
export function paperclip() {
  const issues: {
    id: string;
    projectId: string;
    assigneeAgentId?: string;
    status: string;
    description: string;
    title: string;
    idempotencyKey: string;
    executionPolicy?: unknown;
    executionState?: unknown;
    executionRunId?: string;
  }[] = [];
  const replies: { authorAgentId: string; body: string; createdByRunId?: string }[] = [];
  const leases: {
    heartbeatRunId: string;
    issueId: string;
    status: string;
    metadata: { stopVerified: boolean };
  }[] = [];
  const api = board((path, body) => {
    const [, , resource, id, action] = path.split("/");
    if (resource === "environments" && action === "leases") return leases;
    if (resource === "issues") {
      if (action?.startsWith("comments")) {
        if (body && "body" in body && typeof body.body === "string") {
          replies.unshift({ authorAgentId: "operator", body: body.body });
          return replies[0];
        }
        return replies;
      }
      if (action === "live-runs") return [];
      if (action === "runs")
        return [
          {
            status: "succeeded",
            agentId: "lead",
            runId: "review-run",
            environment: { id: "sandbox" },
          },
        ];
      const issue = issues.find((i) => i.id === id);
      if (!issue) throw new Error("unknown issue");
      return Object.assign(issue, body);
    }
    if (!id) return ["Engineering", "Security", "Platform"].map((name) => ({ name, id: name }));
    const project = id === "Engineering" ? "project" : id;
    if (action === "projects")
      return [{ id: project, name: id === "Engineering" ? "canicode" : `${id} intake` }];
    if (action === "agents")
      return [
        { id: "lead", name: "software-lead" },
        { id: "engineer", name: "software-junior" },
        { id: "security", name: "security-chief" },
        { id: "platform", name: "platform" },
      ];
    if (!body) return issues.filter((i) => i.projectId === project);
    const issue = { ...body, id: `ticket-${issues.length}` } as (typeof issues)[number];
    issues.push(issue);
    return issue;
  });
  return { api, issues, replies, leases };
}
export interface Fixture {
  db: Ledger;
  dir: string;
  fs: FileSystem.FileSystem;
  respond: (
    args: string[],
    input?: string,
  ) => Effect.Effect<{ output: Buffer; status: number }, WatchError>;
  merge: (args: string[]) => Effect.Effect<{ output: Buffer; status: number }, WatchError>;
}
const withFixture = Effect.fn("Test.withFixture")(
  function* <E>(
    body: (
      fixture: Fixture,
    ) => Effect.Effect<void, E, Commands | Scope.Scope | NodeServices.NodeServices>,
  ) {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped();
    const db = yield* openLedger(`${dir}/watch.sqlite`, false).pipe(
      Effect.provideService(Commands, { run: execute }),
    );
    const PATH = yield* Config.String("PATH");
    const fixture: Fixture = {
      db,
      fs,
      dir,
      respond: (args) => Effect.die(`unexpected command: ${args.join(" ")}`),
      merge: () => Effect.die("unexpected merge"),
    };
    yield* body(fixture).pipe(
      Effect.provideService(Commands, {
        run: Effect.fn("Test.run")(function* (...[exe, args, options]: Parameters<typeof execute>) {
          if (exe === "git" && (args.includes("ls-remote") || args.includes("push")))
            return yield* fixture.respond(args);
          if (exe === "git" && args.includes("fetch")) return yield* output("");
          if (exe === "git" || exe === "unzip" || exe === "mkfifo")
            return yield* execute(exe, args, options);
          if (exe === "canix-toolbelt") return yield* fixture.merge(args);
          return yield* fixture.respond(args, options?.input);
        }),
      }),
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnvRecord({ PATH, CANICODE_CHECKOUT: dir, HOME: dir }),
        ),
      ),
    );
  },
  Effect.scoped,
  Effect.provide(NodeServices.layer),
);

export function testCase<E>(
  body: (
    fixture: Fixture,
  ) => Effect.Effect<void, E, Commands | Scope.Scope | NodeServices.NodeServices>,
) {
  return Effect.runPromise(withFixture(body));
}

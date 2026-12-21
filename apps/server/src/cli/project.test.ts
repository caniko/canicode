import * as OtelEnvironment from "@t3tools/shared/otelEnvironment";
import { DEFAULT_SIGNAL_EXPORT } from "@t3tools/shared/observability";
// @effect-diagnostics nodeBuiltinImport:off - CLI integration uses temporary Node paths.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2AppThread,
  type ProjectId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as References from "effect/References";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import { Command } from "effect/cli";
import * as TestClock from "effect/testing/TestClock";
import * as TestConsole from "effect/testing/TestConsole";
import { FetchHttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { cli } from "../binCli.ts";
import * as ServerConfig from "../config.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";

const layerCliRuntime = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer);
const runCli = (args: ReadonlyArray<string>, stdin?: string) => {
  const command = Command.runWith(cli, { version: "0.0.0" })(args);
  return (
    stdin === undefined
      ? command
      : command.pipe(
          Effect.provide(Stdio.layerTest({ stdin: Stream.encodeText(Stream.make(stdin)) })),
        )
  ).pipe(Effect.provide(layerCliRuntime));
};

const makeConfig = (baseDir: string) =>
  Effect.gen(function* () {
    const derivedPaths = yield* ServerConfig.deriveServerPaths(baseDir, undefined);
    return {
      logLevel: "Info",
      traceMinLevel: "Info",
      traceTimingEnabled: true,
      traceBatchWindowMs: 200,
      traceMaxBytes: 10 * 1024 * 1024,
      traceMaxFiles: 10,
      otelEnvironment: OtelEnvironment.none,
      otlpTracesUrl: undefined,
      otlpMetricsUrl: undefined,
      otlpLogsUrl: undefined,
      otlpTracesExport: DEFAULT_SIGNAL_EXPORT,
      otlpMetricsExport: DEFAULT_SIGNAL_EXPORT,
      otlpLogsExport: DEFAULT_SIGNAL_EXPORT,
      mode: "web",
      port: 0,
      host: "127.0.0.1",
      cwd: process.cwd(),
      baseDir,
      ...derivedPaths,
      staticDir: undefined,
      devUrl: undefined,
      devAllowedOrigins: [],
      noBrowser: true,
      startupPresentation: "browser",
      desktopBootstrapToken: undefined,
      autoBootstrapProjectFromCwd: false,
      logWebSocketEvents: false,
      tailscaleServeEnabled: false,
      tailscaleServePort: 443,
    } satisfies ServerConfig.ServerConfig["Service"];
  });

const withProjectService = <A, E>(
  baseDir: string,
  use: (projects: ProjectService.ProjectService["Service"]) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const config = yield* makeConfig(baseDir);
    const layer = RuntimeLayer.layerProjectService.pipe(
      Layer.provideMerge(ProjectEnrichmentService.layer),
      Layer.provideMerge(RepositoryIdentityResolver.layer),
      Layer.provideMerge(ProjectFaviconResolver.layer),
      Layer.provideMerge(T3ProjectFileLoader.layer),
      Layer.provideMerge(WorkspacePaths.layer),
      Layer.provideMerge(
        ServerSettings.layer.pipe(
          Layer.provide(Layer.merge(ServerSecretStore.layer, ManagedPolicy.layerTest())),
        ),
      ),
      Layer.provideMerge(SqlitePersistence.layerConfig),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      Layer.provide(ServerConfig.layer(config)),
      Layer.provide(Layer.succeed(References.MinimumLogLevel, config.logLevel)),
    );
    return yield* ProjectService.ProjectService.pipe(Effect.flatMap(use), Effect.provide(layer));
  });

const readProjects = (baseDir: string) =>
  withProjectService(baseDir, (projects) => projects.snapshot);

it.effect("imports from stdin and rejects malformed entries as CLI failures", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-project-import-cli-" });
    const workspaceRoot = yield* fs.makeTempDirectoryScoped({
      prefix: "t3-project-import-workspace-",
    });
    const item = { title: "Imported", workspaceRoot };
    const args = ["project", "import", "--base-dir", baseDir, "--file"];
    const file = NodePath.join(workspaceRoot, "projects.json");
    yield* fs.writeFileString(NodePath.join(baseDir, ".product-identity"), "canicode\n");
    yield* fs.writeFileString(file, JSON.stringify([item, { title: 42, workspaceRoot }]));
    const error = yield* runCli([...args, file]).pipe(Effect.flip);
    assert.equal(error.message, "Invalid project import entry at index 1.");
    assert.deepEqual((yield* readProjects(baseDir)).projects, []);

    yield* Command.runWith(cli, { version: "0.0.0" })([...args, "-"]).pipe(
      Effect.provide(
        Layer.merge(
          layerCliRuntime,
          Stdio.layerTest({
            stdin: Stream.succeed(new TextEncoder().encode(JSON.stringify([item]))),
          }),
        ),
      ),
    );
    const imported = (yield* readProjects(baseDir)).projects[0];
    assert.equal(imported?.title, item.title);
    assert.equal(imported?.workspaceRoot, yield* fs.realPath(workspaceRoot));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "adds, renames, and removes projects, and tracks folders on add, through the V2 project CLI domain",
  () =>
    Effect.gen(function* () {
      const baseDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-v2-project-cli-"));
      const workspaceRoot = NodeFS.mkdtempSync(
        NodePath.join(NodeOS.tmpdir(), "t3-v2-project-workspace-"),
      );

      yield* runCli(["project", "add", workspaceRoot, "--title", "Alpha", "--base-dir", baseDir]);
      const added = (yield* readProjects(baseDir)).projects[0];
      assert.equal(added?.title, "Alpha");
      assert.equal(added?.workspaceRoot, workspaceRoot);

      yield* runCli(["project", "rename", workspaceRoot, "Beta", "--base-dir", baseDir]);
      assert.equal((yield* readProjects(baseDir)).projects[0]?.title, "Beta");

      yield* runCli(["project", "remove", added?.id ?? "", "--base-dir", baseDir]);
      assert.deepEqual((yield* readProjects(baseDir)).projects, []);

      const shared = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-v2-project-shared-"));
      const liveBaseDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-v2-project-live-"));
      NodeFS.mkdirSync(liveBaseDir, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(liveBaseDir, ".product-identity"), "canicode\n");
      yield* persistServerRuntimeState({
        path: NodePath.join(liveBaseDir, "userdata", "server.json"),
        state: yield* makePersistedServerRuntimeState({
          config: { host: "127.0.0.1", devUrl: undefined },
          port: 3_773,
        }),
      });
      let liveRequests = 0;
      const liveFetch: typeof globalThis.fetch = async () => {
        liveRequests++;
        return Response.json({ projects: [], updatedAt: "2026-01-01T00:00:00.000Z" });
      };
      const localError = yield* runCli([
        "project",
        "add",
        workspaceRoot,
        "--track",
        shared,
        "--track",
        "   ",
        "--base-dir",
        baseDir,
      ]).pipe(
        Effect.match({
          onFailure: (error) => error,
          onSuccess: () => assert.fail("Expected a whitespace-only --track to fail."),
        }),
      );
      assert.equal(localError.message, "--track folder path cannot be empty.");
      const liveError = yield* runCli([
        "project",
        "add",
        workspaceRoot,
        "--track",
        "",
        "--base-dir",
        liveBaseDir,
      ]).pipe(
        Effect.provideService(FetchHttpClient.Fetch, liveFetch),
        Effect.match({
          onFailure: (error) => error,
          onSuccess: () => assert.fail("Expected blank --track to fail before live-server RPC."),
        }),
      );
      assert.equal(liveError.message, "--track folder path cannot be empty.");
      assert.deepEqual((yield* readProjects(baseDir)).projects, []);
      assert.equal(liveRequests, 0);

      // Repositories inside the folder are found; `--track` adds one from outside it.
      const homeShared = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-v2-project-home-"));
      NodeFS.mkdirSync(NodePath.join(workspaceRoot, "api", ".git"), { recursive: true });
      NodeFS.mkdirSync(NodePath.join(workspaceRoot, "notes"));
      // Names are cut to 128 UTF-16 units, never between the halves of an emoji.
      const named = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-v2-project-names-"));
      const straddling = NodePath.join(named, `${"a".repeat(127)}🚀`);
      const fitting = NodePath.join(named, `${"b".repeat(126)}🚀`);
      const padded = NodePath.join(named, `${" ".repeat(127)}🚀`);
      for (const folder of [straddling, fitting, padded]) NodeFS.mkdirSync(folder);
      yield* runCli([
        "project",
        "add",
        workspaceRoot,
        "--track",
        `${shared}${NodePath.sep}`,
        "--track",
        `~/${NodePath.basename(homeShared)}`,
        "--track",
        straddling,
        "--track",
        fitting,
        "--track",
        padded,
        "--base-dir",
        baseDir,
      ]).pipe(Effect.provideService(HostProcess.HomeDirectory, NodeOS.tmpdir()));
      assert.deepEqual((yield* readProjects(baseDir)).projects[0]?.trackedFolders, [
        { path: NodePath.join(workspaceRoot, "api"), name: "api", discovered: true },
        { path: shared, name: NodePath.basename(shared) },
        { path: homeShared, name: NodePath.basename(homeShared) },
        { path: straddling, name: "a".repeat(127) },
        { path: fitting, name: `${"b".repeat(126)}🚀` },
        { path: padded, name: "🚀" },
      ]);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("renames and removes a project added through a symlink by its real folder", () =>
  Effect.gen(function* () {
    const baseDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-v2-project-cli-"));
    const realRoot = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-v2-project-real-")),
    );
    const linkRoot = `${realRoot}-link`;
    const otherLinkRoot = `${realRoot}-other-link`;
    NodeFS.symlinkSync(realRoot, linkRoot, "dir");
    NodeFS.symlinkSync(realRoot, otherLinkRoot, "dir");

    yield* runCli(["project", "add", linkRoot, "--base-dir", baseDir]);
    yield* runCli(["project", "add", otherLinkRoot, "--base-dir", baseDir]);
    const ambiguous = yield* runCli(["project", "remove", realRoot, "--base-dir", baseDir]).pipe(
      Effect.match({
        onFailure: (error) => error,
        onSuccess: () => assert.fail("Two links to one folder must not pick a project."),
      }),
    );
    assert.include(ambiguous.message, "matches several projects");
    assert.equal((yield* readProjects(baseDir)).projects.length, 2);
    yield* runCli(["project", "remove", otherLinkRoot, "--base-dir", baseDir]);

    // A shell inside the link reports the real folder, so `.` arrives as realRoot.
    yield* runCli(["project", "rename", realRoot, "Beta", "--base-dir", baseDir]);
    assert.equal((yield* readProjects(baseDir)).projects[0]?.title, "Beta");

    yield* runCli(["project", "remove", realRoot, "--base-dir", baseDir]);
    assert.deepEqual((yield* readProjects(baseDir)).projects, []);
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("does not send a token to whatever took over a dead server's port", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-dead-project-cli-" });
    const baseDir = NodePath.join(root, "state");
    const workspaceRoot = NodePath.join(root, "workspace");
    yield* fs.makeDirectory(workspaceRoot);
    const state = yield* makePersistedServerRuntimeState({
      config: { host: "127.0.0.1", devUrl: undefined },
      port: 3_773,
    });
    NodeFS.mkdirSync(baseDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(baseDir, ".product-identity"), "canicode\n");
    yield* persistServerRuntimeState({
      path: NodePath.join(baseDir, "userdata", "server.json"),
      // Above Linux's PID ceiling, as in pair.test.ts: no process can hold it.
      state: { ...state, pid: 4_194_305 },
    });
    let requests = 0;
    const fetch: typeof globalThis.fetch = async () => {
      requests++;
      return Response.json({ projects: [], updatedAt: "2026-01-01T00:00:00.000Z" });
    };

    yield* runCli(["project", "add", workspaceRoot, "--base-dir", baseDir]).pipe(
      Effect.provideService(FetchHttpClient.Fetch, fetch),
    );

    assert.equal(requests, 0);
    assert.equal((yield* readProjects(baseDir)).projects[0]?.workspaceRoot, workspaceRoot);
  }).pipe(Effect.provide(NodeServices.layer)),
);

const makeProjectLookupFixture = Effect.fn("ProjectCliTest.makeProjectLookupFixture")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-v2-project-lookup-" });
  const baseDir = NodePath.join(root, "state");
  const workspaceRoot = NodePath.join(root, "workspace");
  yield* fs.makeDirectory(workspaceRoot);
  yield* runCli(["project", "add", workspaceRoot, "--base-dir", baseDir]);
  const project = (yield* readProjects(baseDir)).projects[0];
  assert.isDefined(project);
  return { baseDir, workspaceRoot, project: project! };
});

it.effect.each([{ label: "keeps its title", args: [], expectedTitle: undefined, named: false }])(
  "adding an archived project's folder again unarchives it and $label",
  ({ args, expectedTitle, named }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { baseDir, workspaceRoot, project } = yield* makeProjectLookupFixture();
      const kept = { path: NodePath.join(baseDir, "..", "cli-kept"), name: "Kept" };
      const added = { path: NodePath.join(baseDir, "..", "cli-named"), name: "cli-named" };
      yield* fs.makeDirectory(kept.path);
      yield* fs.makeDirectory(added.path);
      yield* withProjectService(baseDir, (projects) =>
        projects.update({
          commandId: CommandId.make("project-cli-archive"),
          projectId: project.id,
          archived: true,
          trackedFolders: [kept],
        }),
      );

      yield* runCli([
        "project",
        "add",
        workspaceRoot,
        ...args,
        ...(named ? ["--track", kept.path, "--track", added.path] : []),
        "--base-dir",
        baseDir,
      ]);

      const projects = (yield* readProjects(baseDir)).projects;
      assert.deepEqual(
        projects.map((entry) => ({
          id: entry.id,
          title: entry.title,
          archivedAt: entry.archivedAt,
          trackedFolders: entry.trackedFolders,
        })),
        [
          {
            id: project.id,
            title: expectedTitle ?? project.title,
            archivedAt: null,
            trackedFolders: named ? [kept, added] : [kept],
          },
        ],
      );
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
);

const makeThreadPersistenceLayer = Effect.fn("ProjectCliTest.makeThreadPersistenceLayer")(
  function* (baseDir: string) {
    const config = yield* makeConfig(baseDir);
    return Layer.mergeAll(
      RuntimeLayer.layerEventSink,
      ProjectionStore.layer,
      EventStore.layer,
    ).pipe(
      Layer.provideMerge(SqlitePersistence.layerConfig),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      Layer.provide(ServerConfig.layer(config)),
      Layer.provide(Layer.succeed(References.MinimumLogLevel, config.logLevel)),
    );
  },
);

const seedNativeThreads = Effect.fn("ProjectCliTest.seedNativeThreads")(function* (
  baseDir: string,
  threads: ReadonlyArray<{
    readonly id: ThreadId;
    readonly projectId: ProjectId;
    readonly archived: boolean;
  }>,
) {
  const layer = yield* makeThreadPersistenceLayer(baseDir);
  const createdAt = DateTime.makeUnsafe("2026-09-04T12:00:00.000Z");
  const providerInstanceId = ProviderInstanceId.make("codex");
  yield* Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    yield* eventSink.write({
      commandId: CommandId.make("project-cli-seed-threads"),
      events: threads.map(({ id, projectId, archived }) => {
        const payload: OrchestrationV2AppThread = {
          createdBy: "user",
          creationSource: "web",
          id,
          projectId,
          title: id,
          providerInstanceId,
          modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
          forkedFrom: null,
          createdAt,
          updatedAt: createdAt,
          archivedAt: archived ? createdAt : null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        };
        return {
          id: EventId.make(`project-cli-create-${id}`),
          type: "thread.created" as const,
          threadId: id,
          providerInstanceId,
          occurredAt: createdAt,
          payload,
        };
      }),
    });
  }).pipe(Effect.provide(layer));
});

const readNativeThreadState = Effect.fn("ProjectCliTest.readNativeThreadState")(function* (
  baseDir: string,
  threadId: ThreadId,
) {
  const layer = yield* makeThreadPersistenceLayer(baseDir);
  return yield* Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const events = yield* EventStore.EventStoreV2;
    return {
      thread: yield* projections.getThread(threadId),
      events: yield* events.read({ threadId }).pipe(Stream.runCollect),
    };
  }).pipe(Effect.provide(layer));
});

it.effect("imports ordered results from a file and stdin without replacing moved projects", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "canicode-project-import-" });
    const baseDir = NodePath.join(root, "state");
    const oldRoot = NodePath.join(root, "old");
    const movedRoot = NodePath.join(root, "moved");
    const newRoot = NodePath.join(root, "new");
    const laterRoot = NodePath.join(root, "later");
    const plainFile = NodePath.join(root, "projects.json");
    yield* fs.makeDirectory(oldRoot);
    yield* fs.makeDirectory(newRoot);
    yield* fs.makeDirectory(laterRoot);
    yield* fs.writeFileString(
      plainFile,
      JSON.stringify([{ title: "Moved", workspaceRoot: oldRoot }]),
    );
    const args = ["project", "import", "--base-dir", baseDir, "--file"];
    yield* runCli([...args, plainFile]);
    const [original] = (yield* readProjects(baseDir)).projects;
    assert.isDefined(original);

    const threadId = ThreadId.make("project-cli-moved-thread");
    yield* seedNativeThreads(baseDir, [{ id: threadId, projectId: original.id, archived: false }]);
    const threadBefore = yield* readNativeThreadState(baseDir, threadId);
    yield* fs.rename(oldRoot, movedRoot);

    const failure = yield* runCli(
      [...args, "-"],
      JSON.stringify([
        { title: "New", workspaceRoot: newRoot },
        { title: "New", workspaceRoot: `${newRoot}${NodePath.sep}` },
        { title: "Moved", workspaceRoot: movedRoot },
        { title: "Moved", workspaceRoot: oldRoot },
        { title: "File", workspaceRoot: plainFile },
        { title: " ", workspaceRoot: laterRoot },
        { title: "Later", workspaceRoot: laterRoot },
      ]),
    ).pipe(Effect.flip);
    assert.equal(failure.message, "Project import failed for 1 project(s).");
    const lines = yield* TestConsole.logLines;
    assert.lengthOf(lines, 2);
    assert.deepEqual(JSON.parse(String(lines[0])), {
      created: 1,
      existing: 0,
      moved: 0,
      skipped: 0,
      failed: 0,
      results: [{ workspaceRoot: oldRoot, status: "created" }],
    });
    assert.deepEqual(JSON.parse(String(lines[1])), {
      created: 2,
      existing: 1,
      moved: 1,
      skipped: 2,
      failed: 1,
      results: [
        { workspaceRoot: newRoot, status: "created" },
        { workspaceRoot: `${newRoot}${NodePath.sep}`, status: "existing" },
        { workspaceRoot: movedRoot, status: "moved" },
        { workspaceRoot: oldRoot, status: "skipped" },
        { workspaceRoot: plainFile, status: "skipped" },
        { workspaceRoot: laterRoot, status: "failed", error: "Project title cannot be empty." },
        { workspaceRoot: laterRoot, status: "created" },
      ],
    });
    const after = (yield* readProjects(baseDir)).projects;
    assert.sameMembers(
      after.map((project) => project.workspaceRoot),
      [movedRoot, newRoot, laterRoot],
    );
    assert.equal(after.find((project) => project.workspaceRoot === movedRoot)?.id, original.id);
    assert.deepEqual(yield* readNativeThreadState(baseDir, threadId), threadBefore);
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, TestConsole.layer))),
);

it.effect(
  "does not rebind a missing checkout when an offline import cannot recover its origin",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "canicode-offline-import-" });
      const baseDir = NodePath.join(root, "state");
      const previous = NodePath.join(root, "previous");
      const incoming = NodePath.join(root, "incoming");
      for (const [cwd, owner] of [
        [previous, "original"],
        [incoming, "unrelated"],
      ] as const) {
        yield* fs.makeDirectory(cwd);
        for (const args of [
          ["init", "-q"],
          ["remote", "add", "origin", `https://github.com/${owner}/common.git`],
        ]) {
          assert.equal(yield* spawner.exitCode(ChildProcess.make("git", args, { cwd })), 0);
        }
      }
      const args = ["project", "import", "--base-dir", baseDir, "--file", "-"];
      yield* runCli(args, JSON.stringify([{ title: "common", workspaceRoot: previous }]));
      const original = (yield* readProjects(baseDir)).projects[0];
      assert.isDefined(original);

      yield* fs.rename(previous, `${previous}-moved`);
      yield* runCli(args, JSON.stringify([{ title: "common", workspaceRoot: incoming }]));
      const { projects } = yield* readProjects(baseDir);
      assert.lengthOf(projects, 2);
      assert.equal(projects.find(({ id }) => id === original?.id)?.workspaceRoot, previous);
      assert.isDefined(projects.find(({ workspaceRoot }) => workspaceRoot === incoming));
    }).pipe(
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, TestConsole.layer)),
    ),
);

it.effect.each([
  {
    label: "rebinds a differently titled project with the same origin",
    checkoutOrigin: "https://github.com/canix/example.git",
    sameOrigin: true,
  },
  {
    label: "creates a separate project when the title matches but the origin differs",
    checkoutOrigin: "https://github.com/unrelated/example.git",
    sameOrigin: false,
  },
  {
    label: "creates a separate project when only the stored origin is known",
    checkoutOrigin: undefined,
    sameOrigin: false,
  },
])("$label", ({ checkoutOrigin, sameOrigin }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const { baseDir, workspaceRoot, project } = yield* makeProjectLookupFixture();
    const movedRoot = `${workspaceRoot}-moved`;
    yield* fs.rename(workspaceRoot, movedRoot);
    const origin = "https://github.com/canix/example.git";
    assert.equal(
      yield* spawner.exitCode(ChildProcess.make("git", ["init", "-q"], { cwd: movedRoot })),
      0,
    );
    if (checkoutOrigin !== undefined) {
      assert.equal(
        yield* spawner.exitCode(
          ChildProcess.make("git", ["remote", "add", "origin", checkoutOrigin], { cwd: movedRoot }),
        ),
        0,
      );
    }

    yield* persistServerRuntimeState({
      path: NodePath.join(baseDir, "userdata", "server.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const mutations: unknown[] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      switch (new URL(request.url).pathname) {
        case "/api/projects":
          return Response.json({
            updatedAt: project.updatedAt,
            projects: [
              {
                ...project,
                repositoryIdentity: {
                  canonicalKey: "github.com/upstream/example",
                  rootPath: workspaceRoot,
                  locator: {
                    source: "git-remote",
                    remoteName: "upstream",
                    remoteUrl: "https://github.com/upstream/example.git",
                  },
                  origin: { canonicalKey: "github.com/canix/example", remoteUrl: origin },
                },
              },
            ],
          });
        case "/api/projects/mutate":
          mutations.push(await request.json());
          return Response.json({ ...project, workspaceRoot: movedRoot });
        default:
          return new Response(null, { status: 404 });
      }
    };

    yield* runCli(
      ["project", "import", "--base-dir", baseDir, "--file", "-"],
      JSON.stringify([
        { title: sameOrigin ? "Different title" : project.title, workspaceRoot: movedRoot },
      ]),
    ).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
    const [mutation] = mutations as Array<Record<string, unknown>>;
    assert.lengthOf(mutations, 1);
    assert.isDefined(mutation);
    if (sameOrigin) {
      assert.include(mutation, {
        type: "project.update",
        projectId: project.id,
        expectedMissingWorkspaceRoot: workspaceRoot,
        workspaceRoot: movedRoot,
      });
    } else {
      assert.include(mutation, {
        type: "project.create",
        title: project.title,
        workspaceRoot: movedRoot,
      });
      assert.notEqual(mutation?.projectId, project.id);
    }
    const lines = yield* TestConsole.logLines;
    assert.deepEqual(JSON.parse(String(lines.at(-1))), {
      created: sameOrigin ? 0 : 1,
      existing: 0,
      moved: sameOrigin ? 1 : 0,
      skipped: 0,
      failed: 0,
      results: [{ workspaceRoot: movedRoot, status: sameOrigin ? "moved" : "created" }],
    });
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, TestConsole.layer))),
);

it.effect("times out only the unanswered mutation and does not send later import rows", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { baseDir, workspaceRoot, project } = yield* makeProjectLookupFixture();
    const entries = ["first", "second", "unanswered", "not-sent"].map((title) => ({
      title,
      workspaceRoot: NodePath.join(workspaceRoot, title),
    }));
    for (const entry of entries) yield* fs.makeDirectory(entry.workspaceRoot);
    yield* persistServerRuntimeState({
      path: NodePath.join(baseDir, "userdata", "server.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const requests = yield* Queue.unbounded<{
      readonly workspaceRoot: string;
      readonly reply: () => void;
    }>();
    const authHeaders: Array<string | null> = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      authHeaders.push(request.headers.get("authorization"));
      if (new URL(request.url).pathname === "/api/projects")
        return Response.json({ updatedAt: project.updatedAt, projects: [] });
      const { workspaceRoot, projectId, title } = (await request.json()) as {
        workspaceRoot: string;
        projectId: string;
        title: string;
      };
      const { promise, resolve, reject } = Promise.withResolvers<Response>();
      request.signal.addEventListener("abort", () => reject(request.signal.reason));
      Queue.offerUnsafe(requests, {
        workspaceRoot,
        reply: () => resolve(Response.json({ ...project, id: projectId, title, workspaceRoot })),
      });
      return promise;
    };
    const run = yield* runCli(
      ["project", "import", "--base-dir", baseDir, "--file", "-"],
      JSON.stringify(entries),
    ).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch), Effect.flip, Effect.forkChild);
    for (const entry of entries.slice(0, 2)) {
      const request = yield* Queue.take(requests);
      assert.equal(request.workspaceRoot, entry.workspaceRoot);
      yield* TestClock.adjust("20 seconds");
      request.reply();
    }
    assert.equal((yield* Queue.take(requests)).workspaceRoot, entries[2]?.workspaceRoot);
    yield* TestClock.adjust("30 seconds");
    assert.match((yield* Fiber.join(run)).message, /failed for 2 project/);
    assert.equal(yield* Queue.size(requests), 0);
    const summary = JSON.parse(String((yield* TestConsole.logLines).at(-1)));
    assert.equal(summary.created, 2);
    assert.deepEqual(
      summary.results.map(({ status }: { status: string }) => status),
      ["created", "created", "failed", "failed"],
    );
    assert.equal(authHeaders.length, 4);
    assert.isTrue(authHeaders.every((header) => header !== null && header.startsWith("Bearer ")));
    assert.equal(new Set(authHeaders).size, 1);
    assert.include(summary.results[2].error, "the change may or may not have been made");
    assert.include(summary.results[3].error, "Not attempted");
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, TestConsole.layer))),
);

it.effect("treats invalid 200 mutate bodies as unconfirmed and snapshot timeouts as read-only", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { baseDir, workspaceRoot, project } = yield* makeProjectLookupFixture();
    const entries = ["bad-body", "not-sent"].map((title) => ({
      title,
      workspaceRoot: NodePath.join(workspaceRoot, title),
    }));
    for (const entry of entries) yield* fs.makeDirectory(entry.workspaceRoot);
    yield* persistServerRuntimeState({
      path: NodePath.join(baseDir, "userdata", "server.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });

    let mutateCalls = 0;
    const malformedFetch: typeof globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      if (new URL(request.url).pathname === "/api/projects")
        return Response.json({ updatedAt: project.updatedAt, projects: [] });
      mutateCalls++;
      return Response.json({});
    };
    const malformedError = yield* runCli(
      ["project", "import", "--base-dir", baseDir, "--file", "-"],
      JSON.stringify(entries),
    ).pipe(Effect.provideService(FetchHttpClient.Fetch, malformedFetch), Effect.flip);
    assert.match(malformedError.message, /failed for 2 project/);
    assert.equal(mutateCalls, 1);
    const malformedSummary = JSON.parse(String((yield* TestConsole.logLines).at(-1)));
    assert.include(malformedSummary.results[0].error, "the change may or may not have been made");
    assert.include(malformedSummary.results[1].error, "Not attempted");

    const snapshotStarted = yield* Queue.unbounded<void>();
    const stalledSnapshotFetch: typeof globalThis.fetch = (_input, init) => {
      Queue.offerUnsafe(snapshotStarted, undefined);
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    };
    const snapshotRun = yield* runCli(
      ["project", "import", "--base-dir", baseDir, "--file", "-"],
      JSON.stringify(entries),
    ).pipe(
      Effect.provideService(FetchHttpClient.Fetch, stalledSnapshotFetch),
      Effect.flip,
      Effect.forkChild,
    );
    yield* Queue.take(snapshotStarted);
    yield* TestClock.adjust("30 seconds");
    assert.match((yield* Fiber.join(snapshotRun)).message, /failed for 2 project/);
    const snapshotSummary = JSON.parse(String((yield* TestConsole.logLines).at(-1)));
    assert.include(snapshotSummary.results[0].error, "no projects were modified");
    assert.notInclude(snapshotSummary.results[0].error, "may or may not have been made");

    const spaceChildRoot = NodePath.join(workspaceRoot, "space-child-project");
    yield* fs.makeDirectory(NodePath.join(spaceChildRoot, "   ", ".git"), { recursive: true });
    let spaceMutateCalls = 0;
    const spaceFetch: typeof globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      if (new URL(request.url).pathname === "/api/projects")
        return Response.json({ updatedAt: project.updatedAt, projects: [] });
      spaceMutateCalls++;
      return Response.json(project);
    };
    const spaceError = yield* runCli([
      "project",
      "add",
      "--base-dir",
      baseDir,
      spaceChildRoot,
    ]).pipe(Effect.provideService(FetchHttpClient.Fetch, spaceFetch), Effect.flip);
    assert.equal(spaceMutateCalls, 0);
    assert.notInclude(spaceError.message, "may or may not have been made");
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, TestConsole.layer))),
);

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))(
  "project deletion with native V2 threads",
  (it) => {
    it.effect.each([
      { label: "an active thread", archived: false, missing: false },
      {
        label: "an archived thread after its workspace disappears",
        archived: true,
        missing: true,
      },
    ])("rejects unforced removal of a project with $label", ({ archived, missing }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { baseDir, workspaceRoot, project } = yield* makeProjectLookupFixture();
        const threadId = ThreadId.make("project-cli-preserved-thread");
        yield* seedNativeThreads(baseDir, [{ id: threadId, projectId: project.id, archived }]);
        const before = yield* readNativeThreadState(baseDir, threadId);
        if (missing) yield* fs.rename(workspaceRoot, `${workspaceRoot}-removed`);

        const error = yield* runCli([
          "project",
          "remove",
          missing ? workspaceRoot : project.id,
          "--base-dir",
          baseDir,
        ]).pipe(
          Effect.match({
            onFailure: (error) => error,
            onSuccess: () => assert.fail("Removing a nonempty project must require --force."),
          }),
        );

        assert.include(error.message, "not empty");
        assert.deepEqual(
          (yield* readProjects(baseDir)).projects.map((entry) => entry.id),
          [project.id],
        );
        assert.deepEqual(yield* readNativeThreadState(baseDir, threadId), before);
        assert.equal(yield* fs.exists(workspaceRoot), !missing);
      }),
    );

    it.effect.each(["present", "missing"] as const)(
      "force-removes active and archived V2 threads with the workspace %s, preserving unrelated projects",
      (workspace) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const { baseDir, workspaceRoot, project } = yield* makeProjectLookupFixture();
          const otherWorkspace = `${workspaceRoot}-other`;
          yield* fs.makeDirectory(otherWorkspace);
          yield* runCli(["project", "add", otherWorkspace, "--base-dir", baseDir]);
          const otherProject = (yield* readProjects(baseDir)).projects.find(
            (entry) => entry.workspaceRoot === otherWorkspace,
          );
          assert.isDefined(otherProject);
          const activeId = ThreadId.make("project-cli-deleted-active");
          const archivedId = ThreadId.make("project-cli-deleted-archived");
          const unrelatedId = ThreadId.make("project-cli-unrelated-thread");
          yield* seedNativeThreads(baseDir, [
            { id: activeId, projectId: project.id, archived: false },
            { id: archivedId, projectId: project.id, archived: true },
            { id: unrelatedId, projectId: otherProject!.id, archived: false },
          ]);
          const unrelatedBefore = yield* readNativeThreadState(baseDir, unrelatedId);
          if (workspace === "missing") {
            yield* fs.rename(workspaceRoot, `${workspaceRoot}-removed`);
          }

          yield* runCli([
            "project",
            "remove",
            workspace === "missing" ? workspaceRoot : project.id,
            "--force",
            "--base-dir",
            baseDir,
          ]);

          assert.deepEqual(
            (yield* readProjects(baseDir)).projects.map((entry) => entry.id),
            [otherProject!.id],
          );
          for (const threadId of [activeId, archivedId]) {
            const state = yield* readNativeThreadState(baseDir, threadId);
            assert.isNotNull(state.thread.deletedAt);
            assert.lengthOf(
              state.events.filter((record) => record.event.type === "thread.deleted"),
              1,
            );
          }
          assert.deepEqual(yield* readNativeThreadState(baseDir, unrelatedId), unrelatedBefore);
          assert.equal(yield* fs.exists(workspaceRoot), workspace === "present");
          assert.isTrue(yield* fs.exists(otherWorkspace));
        }),
    );
  },
);

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))(
  "project lookup with unavailable workspaces",
  (it) => {
    it.effect.each(["stored path"] as const)(
      "removes an empty project by %s after its directory is gone",
      (identifier) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const { baseDir, workspaceRoot, project } = yield* makeProjectLookupFixture();
          yield* fs.rename(workspaceRoot, `${workspaceRoot}-removed`);
          const target = {
            id: project.id,
            "stored path": workspaceRoot,
            "relative path": NodePath.relative(process.cwd(), workspaceRoot),
            "path with a trailing separator": `${workspaceRoot}${NodePath.sep}`,
          }[identifier];
          yield* runCli(["project", "remove", target, "--base-dir", baseDir]);
          assert.deepEqual((yield* readProjects(baseDir)).projects, []);
          assert.isFalse(yield* fs.exists(workspaceRoot));
        }),
    );
  },
);

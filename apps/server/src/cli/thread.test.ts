// @effect-diagnostics nodeBuiltinImport:off -- Junction fixtures work without symlink privileges on Windows.
import * as NodeFSP from "node:fs/promises";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { AuthSessionId, ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Runtime from "effect/Runtime";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";
import { vi } from "vite-plus/test";

import * as McpBridge from "../mcp/AcpMcpStdioBridge.ts";
import {
  admissionHeader,
  admittedLaunchTool,
} from "../orchestration-v2/PaperclipDispatchPolicy.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import {
  AdmittedLineWriter,
  finishRun,
  launchModelSelection,
  readLatestMessages,
  resolveProject,
  threadCommand,
  type ThreadTools,
  waitForRun,
} from "./thread.ts";

vi.mock("../auth/EnvironmentAuth.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../auth/EnvironmentAuth.ts")>();
  return {
    ...actual,
    layerRuntime: Layer.mock(actual.EnvironmentAuth)({
      issueMcpClientSession: () =>
        Effect.map(DateTime.now, (expiresAt) => ({
          sessionId: AuthSessionId.make("test-session"),
          token: "synthetic-token",
          expiresAt,
        })),
      revokeSession: () => Effect.succeed(true),
    }),
  };
});

const threadId = ThreadId.make("thread-1");
const runId = RunId.make("run-1");

it.effect.each([
  {
    name: "owner",
    env: {},
    authorization: "Bearer synthetic-token",
    endpoint: "http://127.0.0.1:3773/mcp",
  },
  {
    name: "OMP/Pi",
    env: { T3_MCP_URL: "http://localhost:3378/mcp", T3_MCP_BEARER_TOKEN: "thread-token" },
    authorization: "Bearer thread-token",
    endpoint: "http://localhost:3378/mcp",
  },
  {
    name: "Antigravity/ACP",
    env: {
      T3_ACP_MCP_ENDPOINT: "http://localhost:3379/mcp",
      T3_ACP_MCP_AUTHORIZATION: "Bearer acp-token",
      T3CODE_THREAD_ID: threadId,
    },
    authorization: "Bearer acp-token",
    endpoint: "http://localhost:3379/mcp",
  },
  { name: "partial OMP/Pi credentials", env: { T3_MCP_BEARER_TOKEN: "thread-token" } },
  { name: "partial ACP credentials", env: { T3_ACP_MCP_ENDPOINT: "http://localhost:3379/mcp" } },
  {
    name: "blank ACP credentials",
    env: { T3_ACP_MCP_ENDPOINT: "http://localhost:3379/mcp", T3_ACP_MCP_AUTHORIZATION: "Bearer " },
  },
  {
    name: "mixed provider credentials",
    env: { T3_ACP_MCP_ENDPOINT: "http://localhost:3379/mcp", T3_MCP_BEARER_TOKEN: "thread-token" },
  },
  { name: "thread marker without credentials", env: { T3CODE_THREAD_ID: threadId } },
  {
    name: "create-only bridge credentials",
    env: {
      T3CODE_THREAD_ID: threadId,
      CANICODE_OPERATOR_REQUEST_CREATE_ENDPOINT: "http://localhost:3379/mcp",
      CANICODE_OPERATOR_REQUEST_CREATE_AUTHORIZATION: "Bearer create-only-token",
    },
  },
  {
    name: "ACP launcher marker without credentials",
    env: { T3_ACP_MCP_CALL: "/bin/t3-acp-mcp-call" },
  },
])("lists threads within the CLI caller's authority ($name)", ({ env, authorization, endpoint }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-list-" });
    yield* fs.makeDirectory(baseDir, { recursive: true });
    yield* fs.writeFileString(path.join(baseDir, ".product-identity"), "canicode\n");
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const projectId = ProjectId.make("project-1");
    const item = (id: string) => ({
      threadId: id,
      projectId,
      title: id,
      createdBy: "user",
      creationSource: "web",
      status: "idle",
      latestRunId: null,
      providerInstanceId: "codex",
      model: "test",
      runtimeMode: "full-access",
      interactionMode: "default",
      linkedPullRequest: null,
      settled: false,
      settledAt: null,
      snoozed: false,
      snoozedUntil: null,
      parentThreadId: null,
      relationshipToParent: null,
      itemCount: 0,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const root = item("root");
    const delegated = {
      ...item("delegated"),
      delegatedFrom: { environmentId: "env-1", threadId: "remote", title: "Remote" },
    };
    const subagent = {
      ...item("child"),
      parentThreadId: "root",
      relationshipToParent: "subagent",
    };
    using session = vi.spyOn(McpBridge, "mcpToolSession").mockReturnValue(
      Effect.succeed({
        call: (tool, args) => {
          if (tool === "t3_project_list")
            return Effect.succeed({
              structuredContent: {
                projects: [{ id: projectId, title: "Project", workspaceRoot: baseDir }],
                nextCursor: null,
              },
            });
          if (tool === "t3_thread_list") {
            const all = args.includeSubagents ? [root, subagent, delegated] : [root];
            const cursor = Number(args.cursor);
            return Effect.succeed({
              structuredContent: {
                projectId,
                currentThreadId: null,
                threads: all.slice(cursor, cursor + 2),
                nextCursor: cursor + 2 < all.length ? cursor + 2 : null,
                total: all.length,
              },
            });
          }
          return Effect.die(`unexpected ${tool} call`);
        },
      }),
    );
    const list = Command.runWith(threadCommand, { version: "0.0.0" })([
      "list",
      "--project",
      projectId,
      "--json",
      "--base-dir",
      baseDir,
    ]).pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnv({
            env: {
              T3CODE_PORT: "3773",
              ...env,
            },
          }),
        ),
      ),
    );
    if (authorization === undefined) {
      const error = yield* list.pipe(Effect.flip);
      assert.equal(error._tag, "ThreadUsageError");
      assert.lengthOf(session.mock.calls, 0);
      return;
    }
    yield* list;
    assert.equal(session.mock.calls[0]?.[0].authorization, authorization);
    assert.equal(session.mock.calls[0]?.[0].endpoint, endpoint);
    const listed = JSON.parse(String((yield* TestConsole.logLines).at(-1))) as Array<{
      threadId: string;
    }>;
    assert.deepStrictEqual(
      listed.map((entry) => entry.threadId),
      ["root", "delegated"],
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  ),
);

it.effect.each([
  { command: "start", supported: false },
  { command: "start", supported: true },
  { command: "start", supported: true, launchToolMissing: true },
  { command: "start", supported: true, accepted: true },
  { command: "send", supported: false },
  { command: "send", supported: true },
  { command: "send", supported: true, accepted: true },
] as const)(
  "handles --admission ($command, daemon support: $supported, accepted: $accepted)",
  (scenario) =>
    Effect.gen(function* () {
      const { command, supported } = scenario;
      const accepted = "accepted" in scenario;
      const sent = { threadId, runId, messageId: "msg-1", status: "queued", delivery: "queued" };
      const effectiveRunId = RunId.make("run-steered");
      const { originalRunId, ...steered } = {
        ...sent,
        runId: effectiveRunId,
        originalRunId: runId,
        status: "running",
        delivery: "steered",
      };
      let promoted = false;
      let pruned = false;
      let expectsAdmission = true;
      const admissionWrite = Promise.withResolvers<{ line: string; flush: () => void }>();
      let admissionFlushed = false;
      let requestedAdmittedWait = false;
      const waitStarted = Promise.withResolvers<void>();
      const finishWait = Promise.withResolvers<void>();
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-admission-" });
      yield* fs.writeFileString(path.join(baseDir, ".product-identity"), "canicode\n");
      const admission = path.join(baseDir, "admission");
      yield* fs.writeFileString(admission, "fixture-admission\n");
      yield* persistServerRuntimeState({
        path: path.join(baseDir, "userdata", "server.json"),
        state: yield* makePersistedServerRuntimeState({
          config: { host: "127.0.0.1", devUrl: undefined },
          port: 3_773,
        }),
      });
      const methods: string[] = [];
      using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
        const request = JSON.parse(String(init?.body)) as {
          id?: string;
          method: string;
          params?: { name: string; arguments?: { runId?: RunId } };
        };
        methods.push(request.params?.name ?? request.method);
        const header = new Headers(init?.headers).get(admissionHeader);
        if (request.method === "initialize") {
          assert.isNull(header);
          return Response.json(
            { jsonrpc: "2.0", id: request.id, result: { protocolVersion: "2025-06-18" } },
            { headers: supported ? { [admissionHeader]: "v1" } : {} },
          );
        }
        if (request.method === "notifications/initialized") {
          assert.isNull(header);
          return new Response(null, { status: 202 });
        }
        if (request.params?.name === "t3_project_list") {
          assert.isNull(header);
          return Response.json({
            jsonrpc: "2.0",
            id: request.id,
            result: {
              structuredContent: {
                projects: [{ id: "project-1", title: "Test", workspaceRoot: baseDir }],
                nextCursor: null,
              },
            },
          });
        }
        if (request.params?.name === "t3_thread_wait") {
          assert.isNull(header);
          const waitedRunId = request.params.arguments?.runId;
          if (waitedRunId !== undefined) {
            requestedAdmittedWait = true;
            if (expectsAdmission) assert.isTrue(admissionFlushed);
            assert.equal(waitedRunId, promoted ? effectiveRunId : runId);
            if (expectsAdmission) {
              waitStarted.resolve();
              await finishWait.promise;
            }
          }
          return Response.json({
            jsonrpc: "2.0",
            id: request.id,
            result: {
              structuredContent: {
                threadId,
                runId: promoted ? effectiveRunId : runId,
                status: waitedRunId === undefined ? "running" : "completed",
                timedOut: waitedRunId === undefined,
              },
            },
          });
        }
        if (request.params?.name === "t3_thread_read") {
          assert.isNull(header);
          return Response.json({
            jsonrpc: "2.0",
            id: request.id,
            result: {
              structuredContent: {
                thread: {
                  threadId,
                  projectId: "project-1",
                  title: "Test",
                  createdBy: "agent",
                  creationSource: "mcp",
                  status: "completed",
                  latestRunId: promoted ? effectiveRunId : runId,
                  activeRunId: null,
                  providerInstanceId: "ohmypi",
                  model: "test",
                  runtimeMode: "full-access",
                  interactionMode: "default",
                  linkedPullRequest: null,
                  titleRegeneration: null,
                  branch: null,
                  worktreePath: null,
                  parentThreadId: null,
                  relationshipToParent: null,
                  runCount: 2,
                  itemCount: 0,
                  pendingRequestCount: 0,
                  archived: false,
                  settled: false,
                  settledAt: null,
                  snoozed: false,
                  snoozedUntil: null,
                  createdAt: "2026-01-01T00:00:00.000Z",
                  updatedAt: "2026-01-01T00:00:00.000Z",
                },
                recentRuns: [],
                items: [],
                nextPosition: null,
                hasMore: false,
              },
            },
          });
        }
        assert.equal(header, expectsAdmission ? "fixture-admission" : null);
        if ("launchToolMissing" in scenario) {
          assert.equal(request.params?.name, admittedLaunchTool);
          return Response.json({
            jsonrpc: "2.0",
            id: request.id,
            error: { code: -32602, message: `Tool '${admittedLaunchTool}' not found` },
          });
        }
        if (accepted) {
          return Response.json({
            jsonrpc: "2.0",
            id: request.id,
            result: {
              structuredContent:
                command === "start"
                  ? { threadId, runId, projectId: "project-1" }
                  : promoted
                    ? {
                        ...steered,
                        ...(pruned ? { originalRunIdPruned: true } : { originalRunId }),
                      }
                    : sent,
            },
          });
        }
        return new Response(null, {
          status: 403,
          headers: { [admissionHeader]: "rejected" },
        });
      });
      if (accepted) {
        const run = Command.runWith(threadCommand, { version: "0.0.0" });
        const args = [
          command,
          command === "start" ? "project-1" : threadId,
          "Continue.",
          "--base-dir",
          baseDir,
          "--json",
        ];
        if (command === "send") {
          yield* run([...args, "--admission", admission]);
          promoted = true;
          yield* run([...args, "--admission", admission]);
          pruned = true;
          yield* run([...args, "--admission", admission]);
          const logs = yield* TestConsole.logLines;
          assert.deepEqual(
            logs.map((line) => JSON.parse(String(line))),
            [
              { ...sent, admittedRunId: runId },
              { ...steered, admittedRunId: runId },
              { ...steered, admittedRunId: null },
            ],
          );
        }

        const offset = (yield* TestConsole.logLines).length;
        const waitedRunId = promoted ? effectiveRunId : runId;
        const waiting = yield* run([...args, "--admission", admission, "--wait"]).pipe(
          Effect.provideService(AdmittedLineWriter, (line, flush) =>
            admissionWrite.resolve({ line, flush }),
          ),
          Effect.forkChild,
        );
        const { line, flush } = yield* Effect.raceFirst(
          Effect.promise(() => admissionWrite.promise),
          Fiber.join(waiting).pipe(Effect.andThen(Effect.die("No admission receipt was written"))),
        );
        assert.deepEqual(JSON.parse(line), {
          event: "admitted",
          threadId,
          runId: waitedRunId,
          admittedRunId: pruned ? null : runId,
        });
        assert.isTrue(line.endsWith("\n"));
        assert.isFalse(requestedAdmittedWait);
        admissionFlushed = true;
        flush();
        yield* Effect.raceFirst(
          Effect.promise(() => waitStarted.promise),
          Fiber.join(waiting),
        );
        finishWait.resolve();
        yield* Fiber.join(waiting);
        const final = {
          threadId,
          runId: waitedRunId,
          admittedRunId: pruned ? null : runId,
          ...(command === "send" ? { delivery: "steered" } : {}),
          status: "completed",
          reply: null,
          error: null,
        };
        assert.deepEqual(
          (yield* TestConsole.logLines).slice(offset).map((line) => JSON.parse(String(line))),
          [final],
        );

        promoted = false;
        expectsAdmission = false;
        yield* run([...args, "--wait"]);
        assert.deepEqual(
          (yield* TestConsole.logLines).slice(offset + 1).map((line) => JSON.parse(String(line))),
          [
            {
              threadId,
              runId,
              ...(command === "send" ? { delivery: "queued" } : {}),
              status: "completed",
              reply: null,
              error: null,
            },
          ],
        );
        return;
      }
      const outcome = yield* Command.runWith(threadCommand, { version: "0.0.0" })([
        command,
        command === "start" ? "project-1" : threadId,
        "Continue.",
        "--admission",
        admission,
        "--base-dir",
        baseDir,
        "--json",
      ]).pipe(Effect.flip);
      const diagnostic =
        "launchToolMissing" in scenario
          ? `This T3 Code server has no ${admittedLaunchTool} tool. Update T3 Code, then retry.`
          : supported
            ? "The Canicode daemon rejected the Paperclip launch admission."
            : "The running Canicode daemon does not enforce Paperclip launch admission.";
      assert.equal(outcome.message, diagnostic);
      assert.deepEqual(
        methods,
        !supported
          ? ["initialize"]
          : command === "start"
            ? ["initialize", "notifications/initialized", "t3_project_list", admittedLaunchTool]
            : ["initialize", "notifications/initialized", "t3_thread_send"],
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          NetService.layer,
          ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
        ),
      ),
    ),
);

it.effect.each(["start", "send"] as const)(
  "refuses --admission from a provider session (%s)",
  (command) =>
    Effect.gen(function* () {
      using fetch = vi
        .spyOn(globalThis, "fetch")
        .mockRejectedValue(new Error("unexpected request"));
      const outcome = yield* Command.runWith(threadCommand, { version: "0.0.0" })([
        command,
        threadId,
        "Continue.",
        "--admission",
        "not-read-from-provider-context",
      ]).pipe(Effect.flip);
      assert.include(outcome.message, "outside a provider's scoped MCP session");
      assert.equal(fetch.mock.calls.length, 0);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          NetService.layer,
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env: { T3_MCP_URL: "http://localhost:3378/mcp", T3_MCP_BEARER_TOKEN: "thread-token" },
            }),
          ),
        ),
      ),
    ),
);

it.effect("tags and untags existing threads by id without starting a run", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-tag-" });
    yield* fs.writeFileString(path.join(baseDir, ".product-identity"), "canicode\n");
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const call = vi.fn(() => Effect.succeed({ structuredContent: { sequence: 1 } }));
    using _session = vi
      .spyOn(McpBridge, "mcpToolSession")
      .mockReturnValue(Effect.succeed({ call }));
    const run = Command.runWith(threadCommand, { version: "0.0.0" });
    const args = ["tag", "--base-dir", baseDir, threadId, " paperclip "];
    yield* run(args);
    yield* run([...args, "--remove"]);
    assert.deepStrictEqual(call.mock.calls, [
      ["t3_thread_organize", { threadId, action: "tag", tag: "paperclip" }],
      ["t3_thread_organize", { threadId, action: "untag", tag: "paperclip" }],
    ]);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  ),
);

it.effect("moves an idle thread by project id, project path, or to No project", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-move-" });
    const cwd = yield* fs.realPath(root);
    const projectId = ProjectId.make("move-destination");
    const scratch = { threadId, projectId: "scratch", cwd: "/scratch/thread-1" };
    const project = { threadId, projectId, cwd };
    const call = vi.fn((name: string, args: Record<string, unknown>) => {
      if (name === "t3_project_list") {
        return Effect.succeed({
          structuredContent: {
            projects: [{ id: projectId, title: "Destination", workspaceRoot: cwd }],
            nextCursor: null,
          },
        });
      }
      if (name === "t3_thread_move" && args.threadId === threadId) {
        if (args.projectId === projectId && args.scratch === undefined) {
          return Effect.succeed({ structuredContent: project });
        }
        if (args.scratch === true && args.projectId === undefined) {
          return Effect.succeed({ structuredContent: scratch });
        }
      }
      return Effect.die(`Unexpected tool call: ${name}`);
    });
    using session = vi.spyOn(McpBridge, "mcpToolSession").mockReturnValue(Effect.succeed({ call }));
    const run = Command.runWith(threadCommand, { version: "0.0.0" });
    for (const target of [[], [projectId, "--no-project"]]) {
      const error = yield* run(["move", threadId, ...target]).pipe(Effect.flip);
      assert.equal(error._tag, "ThreadUsageError");
      assert.include(error.message, "Pass either <project> or --no-project.");
    }
    assert.lengthOf(session.mock.calls, 0);

    yield* run(["move", threadId, projectId]);
    yield* run(["move", threadId, cwd, "--json"]);
    yield* run(["move", threadId, "--no-project", "--json"]);
    const logs = yield* TestConsole.logLines;
    assert.deepEqual(logs, [
      `Moved ${threadId} to ${projectId} (${cwd}).`,
      JSON.stringify(project),
      JSON.stringify(scratch),
    ]);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(
          ConfigProvider.fromEnv({
            env: { T3_MCP_URL: "http://localhost:3378/mcp", T3_MCP_BEARER_TOKEN: "thread-token" },
          }),
        ),
      ),
    ),
  ),
);

it.effect("stop reports a stop request separately from an idle thread", () =>
  Effect.gen(function* () {
    const queued = { threadId, runId, status: "interrupt_requested" };
    const idle = { threadId, runId: null, status: "no_active_run" };
    const replies = [queued, idle, idle];
    const call = vi.fn(() => Effect.succeed({ structuredContent: replies.shift() }));
    using _session = vi
      .spyOn(McpBridge, "mcpToolSession")
      .mockReturnValue(Effect.succeed({ call }));
    const run = Command.runWith(threadCommand, { version: "0.0.0" });
    yield* run(["stop", threadId]);
    yield* run(["stop", threadId]);
    yield* run(["stop", threadId, "--json"]);
    assert.deepEqual(call.mock.calls, [
      ["t3_thread_interrupt", { threadId, stop: true }],
      ["t3_thread_interrupt", { threadId, stop: true }],
      ["t3_thread_interrupt", { threadId, stop: true }],
    ]);
    const logs = yield* TestConsole.logLines;
    assert.include(String(logs[0]), "Requested stop");
    assert.equal(
      String(logs[1]),
      "No active turn to interrupt; queued messages held and descendants stopped (no_active_run).",
    );
    assert.deepEqual(JSON.parse(String(logs[2])), idle);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(
          ConfigProvider.fromEnv({
            env: { T3_MCP_URL: "http://localhost:3378/mcp", T3_MCP_BEARER_TOKEN: "thread-token" },
          }),
        ),
      ),
    ),
  ),
);
it.effect(
  "start resolves project ids and registered aliases through absolute, relative, and home-relative paths",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs
        .makeTempDirectoryScoped({ prefix: "t3-thread-project-path-" })
        .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
      const home = path.join(root, "home");
      const cwd = path.join(root, "current");
      const workspaceRoot = path.join(home, "My Project");
      const aliasRoot = path.join(home, "My Project Alias");
      const nestedRoot = path.join(workspaceRoot, "nested");
      const linkedModels = path.join(workspaceRoot, "src", "models");
      const outsideDir = path.join(root, "outside");
      const baseDir = path.join(root, "state");
      yield* fs.makeDirectory(nestedRoot, { recursive: true });
      yield* fs.makeDirectory(linkedModels, { recursive: true });
      yield* fs.makeDirectory(outsideDir);
      yield* fs.makeDirectory(cwd);
      yield* Effect.promise(() => NodeFSP.symlink(workspaceRoot, aliasRoot, "junction"));
      yield* Effect.promise(() =>
        NodeFSP.symlink(linkedModels, path.join(cwd, "models"), "junction"),
      );
      yield* Effect.promise(() =>
        NodeFSP.symlink(outsideDir, path.join(cwd, "outside"), "junction"),
      );
      const projects = [
        { id: ProjectId.make("current-project"), title: "Current", workspaceRoot: cwd },
        { id: ProjectId.make("home-project"), title: "Home", workspaceRoot: home },
        { id: ProjectId.make("intended-project"), title: "Intended", workspaceRoot },
        { id: ProjectId.make("alias-project"), title: "Alias", workspaceRoot: aliasRoot },
        { id: ProjectId.make("nested-project"), title: "Nested", workspaceRoot: nestedRoot },
        {
          id: ProjectId.make("absent-project"),
          title: "Absent",
          workspaceRoot: path.join(aliasRoot, "absent"),
        },
        {
          id: ProjectId.make("physical-absent-project"),
          title: "Physical absent",
          workspaceRoot: path.join(workspaceRoot, "absent"),
        },
        {
          id: ProjectId.make("outside-absent-project"),
          title: "Outside absent",
          workspaceRoot: path.join(cwd, "outside", "absent"),
        },
        { id: ProjectId.make("~/literal-id"), title: "Exact id", workspaceRoot: cwd },
      ];
      yield* fs.makeDirectory(baseDir, { recursive: true });
      yield* fs.writeFileString(path.join(baseDir, ".product-identity"), "canicode\n");
      yield* persistServerRuntimeState({
        path: path.join(baseDir, "userdata", "server.json"),
        state: yield* makePersistedServerRuntimeState({
          config: { host: "127.0.0.1", devUrl: undefined },
          port: 3_773,
        }),
      });
      const launchedTags: unknown[] = [];
      using _session = vi.spyOn(McpBridge, "mcpToolSession").mockReturnValue(
        Effect.succeed({
          call: (tool, args) => {
            switch (tool) {
              case "t3_project_list":
                return Effect.succeed({ structuredContent: { projects, nextCursor: null } });
              case "t3_thread_launch":
                launchedTags.push(args.tags);
                return Effect.succeed({
                  structuredContent: { threadId, projectId: args.projectId, runId: null },
                });
              default:
                return Effect.die(`unexpected ${tool} call`);
            }
          },
        }),
      );

      for (const [identifier, expectedProjectId] of [
        ["intended-project", "intended-project"],
        ["~/literal-id", "~/literal-id"],
        [workspaceRoot, "intended-project"],
        [path.relative(cwd, workspaceRoot), "intended-project"],
        [aliasRoot, "alias-project"],
        [path.join(aliasRoot, "nested"), "nested-project"],
        [path.join(aliasRoot, "nested", "not-created", "plan.ts"), "nested-project"],
        [path.join(aliasRoot, "not-created", "plan.ts"), "alias-project"],
        [path.join(aliasRoot, "absent", "plan.ts"), "absent-project"],
        [path.join(aliasRoot, "absent"), "absent-project"],
        [path.join(workspaceRoot, "absent", "plan.ts"), "physical-absent-project"],
        [path.join(cwd, "outside", "absent", "new.ts"), "outside-absent-project"],
        [path.join(cwd, "models", "new.ts"), "intended-project"],
        [".", "current-project"],
        ["~/My Project", "intended-project"],
        ["~", "home-project"],
        ["~/My Project/nested", "nested-project"],
        ["~/My Project/missing", "intended-project"],
      ] as const) {
        yield* Command.runWith(threadCommand, { version: "0.0.0" })([
          "start",
          identifier,
          "Inspect this project",
          "--json",
          "--base-dir",
          baseDir,
          ...(identifier === "~" ? ["--tag", " paperclip ", "--tag", "operations"] : []),
        ]).pipe(
          Effect.provideService(HostProcess.HomeDirectory, home),
          Effect.provideService(HostProcess.WorkingDirectory, cwd),
        );
        assert.strictEqual(
          (yield* TestConsole.logLines).at(-1),
          JSON.stringify({ threadId, projectId: expectedProjectId, runId: null }),
          identifier,
        );
        assert.deepStrictEqual(
          launchedTags.at(-1),
          identifier === "~" ? ["paperclip", "operations"] : undefined,
        );
      }

      const outsideError = yield* Command.runWith(threadCommand, { version: "0.0.0" })([
        "start",
        path.join(cwd, "outside", "new.ts"),
        "Inspect this project",
        "--json",
        "--base-dir",
        baseDir,
      ]).pipe(
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.provideService(HostProcess.WorkingDirectory, cwd),
        Effect.flip,
      );
      assert.strictEqual(outsideError._tag, "ThreadProjectNotFoundError");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          NetService.layer,
          ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
        ),
      ),
    ),
);

/** Answers each tool call with the next scripted response for that tool. */
const scriptedTools = (script: Record<string, Array<unknown>>) => {
  const calls: Array<{ readonly tool: string; readonly args: unknown }> = [];
  const call = ((tool: string, args: unknown) => {
    calls.push({ tool, args });
    const next = script[tool]?.shift();
    return next === undefined ? Effect.die(`unscripted ${tool} call`) : Effect.succeed(next);
  }) as ThreadTools["call"];
  return { tools: { call } satisfies ThreadTools, calls };
};

it.effect("--wait ignores a runless card and follows the sent run to its continuation", () =>
  Effect.gen(function* () {
    const continuation = RunId.make("run-2");
    const { tools, calls } = scriptedTools({
      t3_thread_wait: [
        { threadId, runId, status: "running", timedOut: true, needsInput: false },
        { threadId, runId, status: "running", timedOut: true, needsInput: false },
        { threadId, runId: continuation, status: "failed", timedOut: false },
      ],
      t3_thread_read: [{ thread: { pendingRequestCount: 1 } }],
    });

    const outcome = yield* waitForRun(tools, threadId, runId);

    assert.deepStrictEqual(outcome, { type: "ended", runId: continuation, status: "failed" });
    assert.deepStrictEqual(calls, [
      { tool: "t3_thread_wait", args: { threadId, runId, timeoutMs: 15_000 } },
      { tool: "t3_thread_wait", args: { threadId, runId, timeoutMs: 15_000 } },
      { tool: "t3_thread_wait", args: { threadId, runId, timeoutMs: 15_000 } },
    ]);
  }),
);

it.effect.each([false, true])(
  "--wait rejects an older server that omits needsInput on an exact-run timeout (follow wakes: %s)",
  (followWakes) =>
    Effect.gen(function* () {
      const completed = { threadId, runId, status: "completed", timedOut: false };
      const { tools, calls } = scriptedTools({
        t3_thread_wait: [
          ...(followWakes ? [completed] : []),
          { threadId, runId, status: followWakes ? "completed" : "running", timedOut: true },
          completed,
        ],
        t3_thread_read: [{ thread: { pendingRequestCount: 1 } }],
      });

      const error = yield* waitForRun(tools, threadId, runId, followWakes).pipe(Effect.flip);

      assert.match(error.message, /server does not support run-scoped input signaling.*Update/);
      assert.deepStrictEqual(
        calls.map(({ tool }) => tool),
        ["t3_thread_wait", ...(followWakes ? ["t3_thread_wait"] : [])],
      );
    }),
);

/** The reads that ask whether a run after `runId` holds a message someone sent. */
const laterRunReads = (
  laterRun: RunId,
  items: ReadonlyArray<{ readonly runId: RunId; readonly type: string }>,
) => [
  {
    recentRuns: [
      { runId, ordinal: 1 },
      { runId: laterRun, ordinal: 2 },
    ],
  },
  { thread: {}, items, nextPosition: null, hasMore: false },
];

it.effect("--wait lasts until background work the agent waits on wakes it and that run ends", () =>
  Effect.gen(function* () {
    const wakeRun = RunId.make("run-2");
    const { tools, calls } = scriptedTools({
      t3_thread_wait: [
        { threadId, runId, status: "completed", timedOut: false },
        {
          threadId,
          runId,
          status: "completed",
          timedOut: false,
          resultRun: { runId: wakeRun, status: "completed" },
          // The wake run submits the result the first run owes, which the server stores there.
          output: { head: "abc" },
        },
      ],
      // The wake run starts from a notification, which the messages view leaves out.
      t3_thread_read: laterRunReads(wakeRun, []),
    });

    const outcome = yield* waitForRun(tools, threadId, runId, true);

    assert.deepStrictEqual(
      calls.filter((entry) => entry.tool === "t3_thread_wait").map((entry) => entry.args),
      [
        { threadId, runId, timeoutMs: 15_000 },
        { threadId, runId, timeoutMs: 15_000, untilDelegatedWorkSettled: true },
      ],
    );
    assert.deepStrictEqual(outcome, {
      type: "ended",
      runId: wakeRun,
      status: "completed",
      output: { head: "abc" },
    });
  }),
);

it.effect.each([false, true])("prints the admitted run separately from its wake (%s)", (admitted) =>
  Effect.gen(function* () {
    const wakeRun = RunId.make("wake");
    const { tools } = scriptedTools({
      t3_thread_wait: [
        { threadId, runId, status: "completed", timedOut: false },
        {
          threadId,
          runId,
          status: "completed",
          timedOut: false,
          resultRun: { runId: wakeRun, status: "completed" },
        },
      ],
      t3_thread_read: [
        ...laterRunReads(wakeRun, []),
        { thread: {}, items: [], nextPosition: null, hasMore: false },
      ],
    });
    yield* finishRun(tools, {
      threadId,
      runId,
      ...(admitted ? { admittedRunId: runId } : {}),
      followWakes: true,
      json: true,
    });
    assert.deepEqual(JSON.parse(String((yield* TestConsole.logLines).at(-1))), {
      threadId,
      runId: wakeRun,
      ...(admitted ? { admittedRunId: runId } : {}),
      status: "completed",
      reply: null,
      error: null,
    });
  }),
);

it.effect(
  "--wait waits out the moment between background work ending and its wake run starting",
  () =>
    Effect.gen(function* () {
      const wakeRun = RunId.make("run-2");
      const ownOnly = { recentRuns: [{ runId, ordinal: 1, status: "completed" }] };
      const withWake = (status: string) => [
        {
          recentRuns: [
            { runId, ordinal: 1, status: "completed" },
            { runId: wakeRun, ordinal: 2, status },
          ],
        },
        { thread: {}, items: [], nextPosition: null, hasMore: false },
      ];
      const { tools } = scriptedTools({
        t3_thread_wait: [
          { threadId, runId, status: "completed", timedOut: false },
          { threadId, runId, status: "completed", timedOut: true, needsInput: false },
          // The work ended, and the run it wakes is not recorded yet.
          {
            threadId,
            runId,
            status: "completed",
            timedOut: false,
            resultRun: { runId, status: "completed" },
          },
          {
            threadId,
            runId,
            status: "completed",
            timedOut: false,
            resultRun: { runId: wakeRun, status: "completed" },
          },
        ],
        t3_thread_read: [ownOnly, ownOnly, ...withWake("running"), ...withWake("completed")],
      });

      const fiber = yield* Effect.forkChild(waitForRun(tools, threadId, runId, true));
      yield* TestClock.adjust("500 millis");

      assert.deepStrictEqual(yield* Fiber.join(fiber), {
        type: "ended",
        runId: wakeRun,
        status: "completed",
      });
    }),
);

it.effect("--wait exits 2 when the watched queued run is blocked on an answer", () =>
  Effect.gen(function* () {
    const { tools } = scriptedTools({
      t3_thread_wait: [{ threadId, runId, status: "queued", timedOut: true, needsInput: true }],
    });

    const error = yield* finishRun(tools, {
      threadId,
      runId,
      json: false,
      followWakes: false,
    }).pipe(Effect.flip);
    assert.equal(error[Runtime.errorExitCode], 2);
  }),
);

it.effect("start sends each --option as a typed model option", () =>
  Effect.gen(function* () {
    const selection = yield* launchModelSelection({
      provider: Option.some("codex"),
      model: Option.some("gpt-6.1-sol"),
      option: ["reasoningEffort=high", " fastMode = false ", "note=a=b"],
    });

    assert.deepStrictEqual(selection, {
      instanceId: "codex",
      model: "gpt-6.1-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "fastMode", value: false },
        { id: "note", value: "a=b" },
      ],
    });
  }),
);

/** Serves t3_thread_read pages the way the server does: positions count every item, and a cursorless read is the newest page. */
const timelineTools = (types: ReadonlyArray<string>) => {
  const items = types.map((type, position) => ({ position, itemId: `item-${position}`, type }));
  const served: Array<number> = [];
  const call = ((_tool: string, input: unknown) => {
    const args = input as { readonly afterPosition?: number; readonly limit: number };
    const isMessage = (item: (typeof items)[number]) =>
      ["user_message", "assistant_message", "proposed_plan"].includes(item.type);
    if (args.afterPosition === undefined) {
      const page = items.filter(isMessage).slice(-args.limit);
      served.push(page.length);
      return Effect.succeed({
        thread: { itemCount: items.length },
        items: page,
        nextPosition: null,
        hasMore: false,
      });
    }
    // Scanning one match past the page keeps reads of huge fixtures linear.
    const matching: typeof items = [];
    for (let position = args.afterPosition + 1; position < items.length; position++) {
      const item = items[position]!;
      if (isMessage(item)) {
        matching.push(item);
        if (matching.length > args.limit) break;
      }
    }
    const page = matching.slice(0, args.limit);
    served.push(page.length);
    return Effect.succeed({
      thread: { itemCount: items.length },
      items: page,
      nextPosition: page.at(-1)?.position ?? null,
      hasMore: matching.length > page.length,
    });
  }) as ThreadTools["call"];
  const latest = (count: number) =>
    items
      .filter((item) => item.type === "user_message" || item.type === "assistant_message")
      .slice(-count)
      .map((item) => item.itemId);
  return { tools: { call } satisfies ThreadTools, served, latest };
};

const tail = (tools: number) => [...Array<string>(tools).fill("tool_call"), "assistant_message"];

it.effect("show reads the end of a long thread, not its whole history", () =>
  Effect.gen(function* () {
    const { tools, served, latest } = timelineTools([
      ...Array.from({ length: 1000 }, (_, index) =>
        index % 2 === 0 ? "user_message" : "assistant_message",
      ),
      ...Array.from({ length: 10 }, () => tail(30)).flat(),
      "proposed_plan",
    ]);

    const { messages } = yield* readLatestMessages(tools, threadId, 10);

    assert.deepStrictEqual(
      messages.map((item) => item.itemId),
      latest(10),
    );
    assert.isBelow(
      served.reduce((sum, count) => sum + count, 0),
      100,
    );
  }),
);

it.effect("show widens back to the first item when the thread has fewer messages", () =>
  Effect.gen(function* () {
    const { tools, latest } = timelineTools([
      "user_message",
      ...Array.from({ length: 4 }, () => tail(150)).flat(),
    ]);

    const { messages } = yield* readLatestMessages(tools, threadId, 10);

    assert.deepStrictEqual(
      messages.map((item) => item.itemId),
      latest(10),
    );
    assert.lengthOf(messages, 5);
  }),
);

it.live("resolves a path inside a git worktree of the project's repository to that project", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-thread-worktree-" });
    const config = yield* fileSystem.makeTempFileScoped({ prefix: "t3-thread-gitconfig-" });
    const git = Effect.fn("test.git")(function* (cwd: string, args: ReadonlyArray<string>) {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const exitCode = yield* spawner.exitCode(
        ChildProcess.make("git", args, {
          cwd,
          env: { GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: "1" },
          extendEnv: true,
          stderr: "inherit",
        }),
      );
      assert.strictEqual(Number(exitCode), 0, `git ${args.join(" ")}`);
    });
    const repo = path.join(root, "sample");
    const worktree = path.join(root, "worktrees", "sample", "t3-8ff64c24");
    const feature = path.join(root, "wt", "feature");
    const featureWorktree = path.join(root, "worktrees", "feature", "t3-1a2b3c4d");
    yield* fileSystem.makeDirectory(path.join(repo, "pkg"), { recursive: true });
    yield* fileSystem.writeFileString(path.join(repo, "pkg", "index.ts"), "export {};\n");
    yield* git(repo, ["init", "--quiet", "-b", "main"]);
    yield* git(repo, ["add", "."]);
    yield* git(repo, [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.test",
      "commit",
      "--quiet",
      "-m",
      "initial",
    ]);
    yield* git(repo, ["worktree", "add", "--quiet", "-b", "t3/8ff64c24", worktree]);
    yield* git(repo, ["worktree", "add", "--quiet", "-b", "feature", feature]);
    yield* git(feature, ["worktree", "add", "--quiet", "-b", "t3/1a2b3c4d", featureWorktree]);

    const project = (id: string, workspaceRoot: string) => ({
      id: ProjectId.make(id),
      title: path.basename(workspaceRoot),
      workspaceRoot,
    });
    const sample = project("project-sample", repo);
    const featureProject = project("project-feature", feature);
    const resolveFrom = (
      projects: ReadonlyArray<ReturnType<typeof project>>,
      workingDirectory: string,
      identifier = ".",
    ) =>
      resolveProject(
        scriptedTools({ t3_project_list: [{ projects, nextCursor: null }] }).tools,
        identifier,
      ).pipe(Effect.provideService(HostProcess.WorkingDirectory, workingDirectory));

    assert.deepStrictEqual(yield* resolveFrom([sample], worktree), sample);
    assert.deepStrictEqual(yield* resolveFrom([sample], path.join(worktree, "pkg")), sample);
    assert.deepStrictEqual(yield* resolveFrom([sample], worktree, "pkg/index.ts"), sample);
    const worktreeAlias = path.join(root, "worktree-alias");
    yield* Effect.promise(() => NodeFSP.symlink(worktree, worktreeAlias, "junction"));
    assert.deepStrictEqual(
      yield* resolveFrom([sample], worktreeAlias, "pkg/not-created/yet.ts"),
      sample,
    );
    assert.deepStrictEqual(yield* resolveFrom([featureProject], featureWorktree), featureProject);
    const ambiguous = yield* Effect.flip(resolveFrom([sample, featureProject], featureWorktree));
    assert.strictEqual(ambiguous._tag, "ThreadUsageError");
    assert.include(ambiguous.message, "sample (project-sample)");
    assert.include(ambiguous.message, "feature (project-feature)");

    const aliasRoot = path.join(root, "sample-alias");
    yield* Effect.promise(() => NodeFSP.symlink(repo, aliasRoot, "junction"));
    const alias = project("project-alias", aliasRoot);
    const nested = project("project-nested", path.join(repo, "pkg"));
    assert.deepStrictEqual(
      yield* resolveFrom([sample, alias, nested], path.join(worktree, "pkg")),
      nested,
    );
    const aliased = yield* Effect.flip(resolveFrom([sample, alias], worktree));
    assert.strictEqual(aliased._tag, "ThreadUsageError");
    assert.include(aliased.message, "sample (project-sample)");
    assert.include(aliased.message, "sample-alias (project-alias)");

    // A moved checkout stays listed as prunable, even once its old path exists again.
    yield* fileSystem.rename(feature, path.join(root, "moved-feature"));
    yield* fileSystem.makeDirectory(feature);
    assert.deepStrictEqual(yield* resolveFrom([sample, featureProject], featureWorktree), sample);

    // An inherited relative GIT_DIR resolves against Git's cwd, where no repository is.
    vi.stubEnv("GIT_DIR", ".git");
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
    assert.deepStrictEqual(yield* resolveFrom([sample], path.join(worktree, "pkg")), sample);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

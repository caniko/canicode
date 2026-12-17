import { expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import {
  EnvironmentId,
  isOperatorRequestTerminalStatus,
  type OrchestrationV2TurnItem,
  OrchestratorMcpFailure,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { HttpBody, HttpClient, HttpRouter } from "effect/http";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { McpSchema, McpServer, Tool, Toolkit } from "effect/ai";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as OperatorRequests from "../operatorRequests/OperatorRequests.ts";
import {
  DispatchModeLimit,
  exceededDispatchModeLimit,
} from "../orchestration-v2/DispatchModeLimit.ts";
import { OrchestratorDispatchError } from "../orchestration-v2/Orchestrator.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  layerInProcessMcpServer,
  layerMcpTransport,
  layerOperatorRequestToolkit,
  toolkitRegistration,
} from "./McpHttpServer.ts";
import { McpInvocationContext, type McpInvocationScope } from "./McpInvocationContext.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import { OperatorRequestToolkit } from "./toolkits/operatorRequest/tools.ts";
import * as Testkit from "./McpToolAccess.testkit.ts";

const operator = {
  environmentId: EnvironmentId.make("operator-request-mcp"),
  capabilities: new Set(["orchestration"] as const),
  issuedAt: 1,
  requestNamespace: "operator",
  thread: undefined,
  client: { sessionId: "operator", label: "CLI", access: "full-access", localOperator: true },
} satisfies McpInvocationScope;

const profile = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "operator-request-test", version: "1" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "operator-request-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const create = {
  kind: "custom",
  privilege: "user",
  title: "Review output",
  summary: "Check the generated report.",
  externalId: "report-1",
};
const ownThread = ThreadId.make("caller");
const otherThread = ThreadId.make("another-thread");
const caller = {
  ...operator,
  client: undefined,
  thread: {
    threadId: ownThread,
    providerInstanceId: Testkit.liveThreadShell(ownThread).providerInstanceId,
    providerSessionId: "caller",
    operatorRequestRunId: RunId.make("run:mcp-test"),
  },
};
const RequestCreated = Context.Reference<Deferred.Deferred<void> | undefined>(
  "test/OperatorRequestMcp/RequestCreated",
  { defaultValue: () => undefined },
);
const ActiveRun = Context.Reference<RunId>("test/OperatorRequestMcp/ActiveRun", {
  defaultValue: () => caller.thread.operatorRequestRunId,
});

const call = (name: string, args: Record<string, unknown>, scope: McpInvocationScope = operator) =>
  McpServer.McpServer.pipe(
    Effect.flatMap((server) => server.callTool({ name, arguments: args })),
    Effect.provideService(McpInvocationContext, scope),
    Effect.provideService(McpSchema.McpServerClient, profile),
  );

const layerRequestFixtures = Layer.merge(
  Layer.mock(ThreadManagementService)({
    getThreadShell: (threadId) =>
      ActiveRun.pipe(
        Effect.map((activeRunId) => Testkit.liveThreadShell(threadId, { activeRunId })),
      ),
  }),
  Layer.effect(
    OperatorRequests.OperatorRequests,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cards = new Map<
        string,
        Extract<OrchestrationV2TurnItem, { type: "operator_request" }>
      >();
      return yield* OperatorRequests.make({
        stateDir: yield* fs.makeTempDirectoryScoped(),
        desktop: { getUid: () => 1000 },
        projection: {
          listOperatorRequests: (input) =>
            Effect.sync(() =>
              [...cards.values()].filter(
                (card) =>
                  (input.threadId === undefined || input.threadId === card.threadId) &&
                  (input.turnItemId === undefined || input.turnItemId === card.id) &&
                  (input.requestId === undefined || input.requestId === card.request.requestId) &&
                  (input.externalId === undefined ||
                    input.externalId === card.request.externalId) &&
                  (input.includeTerminal === true ||
                    !isOperatorRequestTerminalStatus(card.request.status)),
              ),
            ),
        },
        orchestrator: {
          dispatch: (command) =>
            Effect.gen(function* () {
              if (command.type !== "operator_request.record")
                throw new Error("Unexpected command.");
              const limit = yield* DispatchModeLimit;
              const modes = { runtimeMode: "full-access", interactionMode: "default" } as const;
              const mode =
                limit === undefined ? undefined : exceededDispatchModeLimit(limit, modes);
              if (mode !== undefined) {
                if (limit?.refused !== undefined) {
                  yield* Ref.set(limit.refused, { threadId: command.threadId, ...modes, mode });
                }
                return yield* new OrchestratorDispatchError({
                  commandId: command.commandId,
                  commandType: command.type,
                  cause: "Above caller limit",
                });
              }
              const { request } = command;
              const now = DateTime.makeUnsafe(request.updatedAt);
              const terminal = isOperatorRequestTerminalStatus(request.status);
              cards.set(command.turnItemId, {
                type: "operator_request",
                id: command.turnItemId,
                threadId: command.threadId,
                title: request.title,
                status: terminal ? "completed" : "waiting",
                request,
                runId: request.runId ?? null,
                nodeId: null,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1,
                startedAt: now,
                completedAt: terminal ? now : null,
                updatedAt: now,
              });
              const created = yield* RequestCreated;
              if (created !== undefined) yield* Deferred.succeed(created, undefined);
              return { sequence: cards.size, storedEvents: [] };
            }),
        },
      });
    }),
  ),
).pipe(Layer.provide(NodeServices.layer), Layer.provide(NodeCrypto.layer));

const layerTest = layerOperatorRequestToolkit.pipe(
  Layer.provideMerge(layerInProcessMcpServer),
  Layer.provideMerge(layerRequestFixtures),
);

it.live("filters wrapped and create-only credentials on MCP discovery and invocation", () =>
  Effect.gen(function* () {
    const otherTool = Toolkit.make(
      Tool.make("t3_thread_send", {
        description: "Test a registered tool outside the create grant.",
        success: Schema.String,
        failure: OrchestratorMcpFailure,
        failureMode: "return",
      }),
    );
    const registry = yield* McpSessionRegistry.__testing.make().pipe(
      Effect.provideService(ServerEnvironment.ServerEnvironment, {
        getEnvironmentId: Effect.succeed(operator.environmentId),
        getDescriptor: Effect.die("unused"),
      }),
    );
    const openCode = yield* registry.issue({
      threadId: ownThread,
      providerInstanceId: ProviderInstanceId.make("custom-opencode-instance"),
      operatorRequestRunId: caller.thread.operatorRequestRunId,
      toolPolicy: "wrapped",
    });
    const grant = yield* registry.issue({
      threadId: ownThread,
      providerInstanceId: caller.thread.providerInstanceId,
      operatorRequestCreateFor: {
        runId: caller.thread.operatorRequestRunId,
        providerSessionId: "codex-session",
      },
    });
    const transport = layerMcpTransport(
      Layer.merge(
        layerOperatorRequestToolkit,
        toolkitRegistration(
          otherTool,
          McpToolAccess.toLayer(otherTool, {
            t3_thread_send: McpToolAccess.reads(() => Effect.succeed("other-tool-result")),
          }),
        ),
      ),
    ).pipe(
      Layer.provide(layerRequestFixtures),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(Layer.succeed(McpSessionRegistry.McpSessionRegistry, registry)),
    );
    yield* HttpRouter.serve(transport, { disableListenLog: true, disableLogger: true }).pipe(
      Layer.build,
    );
    const client = yield* HttpClient.HttpClient;
    const connect = Effect.fnUntraced(function* (authorization: string) {
      const base = { accept: "application/json, text/event-stream", authorization };
      const request = (method: string, params: object, headers: Record<string, string> = base) =>
        client.post("/mcp", {
          headers,
          body: HttpBody.text(
            JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
            "application/json",
          ),
        });
      const init = yield* request("initialize", profile.initializePayload);
      return (method: string, params: object) =>
        request(method, params, {
          ...base,
          "mcp-session-id": init.headers["mcp-session-id"]!,
          "mcp-protocol-version": "2025-06-18",
        }).pipe(Effect.flatMap((response) => response.json));
    });
    const wrapped = yield* connect(openCode.config.authorizationHeader);
    const narrow = yield* connect(grant.config.authorizationHeader);
    expect(yield* wrapped("tools/list", {})).toMatchObject({
      result: { tools: [{ name: "t3_thread_send" }] },
    });
    expect(yield* narrow("tools/list", {})).toMatchObject({
      result: { tools: [{ name: "t3_operator_request" }] },
    });
    const previewUrl = "http://127.0.0.1:4321/review?token=private-preview";
    const input = { ...create, surfaces: { previewUrl } };
    const blocked = (name: string) => ({
      error: { message: expect.stringContaining(name) },
    });
    for (const [name, args] of [
      ["t3_operator_request", input],
      ["t3_operator_request_status", { externalId: create.externalId }],
      ["t3_operator_request_list", {}],
      [
        "t3_operator_request_resolve",
        { externalId: create.externalId, status: "submitted", decidedVia: "cli" },
      ],
      ["t3_operator_request_cancel", { externalId: create.externalId }],
    ] as const satisfies ReadonlyArray<
      readonly [keyof typeof OperatorRequestToolkit.tools, object]
    >) {
      expect(yield* wrapped("tools/call", { name, arguments: args })).toMatchObject(blocked(name));
      if (name !== "t3_operator_request") {
        expect(yield* narrow("tools/call", { name, arguments: args })).toMatchObject(blocked(name));
      }
    }
    expect(yield* narrow("tools/call", { name: "t3_thread_send", arguments: {} })).toMatchObject(
      blocked("t3_thread_send"),
    );
    expect(
      yield* narrow("tools/call", {
        name: "t3_operator_request",
        arguments: { ...input, threadId: otherThread },
      }),
    ).toMatchObject({ result: { isError: true } });
    const created = yield* narrow("tools/call", { name: "t3_operator_request", arguments: input });
    expect(created).toMatchObject({
      result: {
        structuredContent: {
          threadId: ownThread,
          runId: caller.thread.operatorRequestRunId,
          status: "pending",
        },
      },
    });
    expect(JSON.stringify(created)).not.toMatch(/privateReceipt|previewUrl|private-preview/);
    const requests = yield* OperatorRequests.OperatorRequests;
    const record = yield* requests.status(
      { externalId: create.externalId, threadId: ownThread },
      { issuerNamespace: `agent:${ownThread}` },
    );
    expect(record.issuerNamespace).toBe(`agent:${ownThread}`);
    const staleGrant = yield* registry.issue({
      threadId: ownThread,
      providerInstanceId: caller.thread.providerInstanceId,
      operatorRequestCreateFor: {
        runId: RunId.make("run:completed"),
        providerSessionId: "stale-session",
      },
    });
    const stale = yield* connect(staleGrant.config.authorizationHeader);
    expect(
      yield* stale("tools/call", {
        name: "t3_operator_request",
        arguments: { ...input, externalId: "stale-request" },
      }),
    ).toMatchObject({ result: { isError: true } });

    const previousRunId = caller.thread.operatorRequestRunId;
    const runId = RunId.make("run:continuation");
    const rawToken = grant.config.authorizationHeader.slice("Bearer ".length);
    expect(
      yield* registry.rebindOperatorRequestCreate({
        rawToken,
        providerSessionId: grant.config.providerSessionId,
        previousRunId,
        runId,
      }),
    ).toBe(true);
    const rebound = yield* registry.resolve(rawToken);
    if (rebound === undefined) throw new Error("The live stdio grant was revoked.");
    const continuationInput = { ...input, externalId: "continuation" };
    const createFromLiveServer = call("t3_operator_request", continuationInput, rebound);
    expect(
      (yield* createFromLiveServer.pipe(Effect.provideService(ActiveRun, previousRunId))).isError,
    ).toBe(true);
    expect(
      (yield* createFromLiveServer.pipe(Effect.provideService(ActiveRun, runId))).structuredContent,
    ).toMatchObject({ runId, status: "pending" });
  }).pipe(Effect.provide(Layer.mergeAll(layerTest, NodeHttpServer.layerTest, NodeCrypto.layer))),
);

it.live("advertises the five tools and round-trips a demoted request by external ID", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    expect(server.tools.map(({ tool }) => tool.name).sort()).toEqual([
      "t3_operator_request",
      "t3_operator_request_cancel",
      "t3_operator_request_list",
      "t3_operator_request_resolve",
      "t3_operator_request_status",
    ]);
    const tool = server.tools.find(({ tool }) => tool.name === "t3_operator_request")?.tool;
    expect(tool?.inputSchema).toMatchObject({
      required: expect.arrayContaining(["kind", "privilege", "title", "summary"]),
      properties: { threadId: expect.any(Object), waitPolicy: expect.any(Object) },
    });
    const schemas = Object.fromEntries(
      server.tools.map(({ tool }) => [tool.name, tool.inputSchema]),
    );
    expect(schemas).toMatchObject({
      t3_operator_request_status: {
        properties: { requestId: expect.any(Object), externalId: expect.any(Object) },
      },
      t3_operator_request_list: {
        properties: { pending: expect.any(Object), kind: expect.any(Object) },
      },
      t3_operator_request_resolve: { required: expect.arrayContaining(["status", "decidedVia"]) },
      t3_operator_request_cancel: {
        properties: { requestId: expect.any(Object), reason: expect.any(Object) },
      },
    });
    const failed = yield* call("t3_operator_request", { ...create, kind: "invalid" }).pipe(
      Effect.result,
    );
    expect(failed._tag === "Failure" || failed.success.isError).toBe(true);
    const created = yield* call("t3_operator_request", {
      ...create,
      expiresAt: "2099-01-01T00:00:00Z",
      metadata: { source: "mcp" },
      waitPolicy: { mode: "sync", syncTimeoutMs: 1, onTimeout: "demote_to_async" },
    });
    const lookup = { externalId: create.externalId };
    expect(created.structuredContent).toMatchObject({
      status: "pending",
      demotedToAsync: true,
      expiresAt: "2099-01-01T00:00:00Z",
      metadata: { source: "mcp" },
    });
    expect((yield* call("t3_operator_request_status", lookup)).structuredContent).toEqual(
      created.structuredContent,
    );
    expect(
      (yield* call("t3_operator_request_list", { pending: true, kind: "custom" }))
        .structuredContent,
    ).toEqual({ requests: [created.structuredContent] });
    const resolved = yield* call("t3_operator_request_resolve", {
      ...lookup,
      status: "submitted",
      decidedVia: "cli",
      answers: { accepted: true },
    });
    expect(resolved.structuredContent).toMatchObject({
      status: "submitted",
      receipt: { decidedVia: "cli" },
    });
    expect(resolved.structuredContent).not.toHaveProperty("receipt.answers");
    expect((yield* call("t3_operator_request_list", { pending: true })).structuredContent).toEqual({
      requests: [],
    });
    const other = { externalId: "report-2" };
    yield* call("t3_operator_request", { ...create, ...other });
    expect((yield* call("t3_operator_request_cancel", other)).structuredContent).toMatchObject({
      status: "cancelled",
    });
  }).pipe(Effect.provide(layerTest)),
);

it.live("allows read-only lookups but reserves decisions for non-linked writable clients", () =>
  Effect.gen(function* () {
    const readOnly = { ...operator, client: { ...operator.client, access: "read-only" as const } };
    const linked = { ...operator, client: { ...operator.client, linked: true } };
    yield* call("t3_operator_request", create);
    const lookup = { externalId: create.externalId };
    expect((yield* call("t3_operator_request_status", lookup, readOnly)).isError).not.toBe(true);
    expect((yield* call("t3_operator_request_list", {}, readOnly)).isError).not.toBe(true);
    expect((yield* call("t3_operator_request", create, readOnly)).isError).toBe(true);
    for (const scope of [readOnly, linked, caller]) {
      expect((yield* call("t3_operator_request_cancel", lookup, scope)).isError).toBe(true);
      expect(
        (yield* call(
          "t3_operator_request_resolve",
          {
            ...lookup,
            status: "submitted",
            decidedVia: "cli",
          },
          scope,
        )).isError,
      ).toBe(true);
    }
    expect((yield* call("t3_operator_request_status", lookup, caller)).isError).toBe(true);
    expect((yield* call("t3_operator_request_status", lookup)).structuredContent).toMatchObject({
      status: "pending",
    });
  }).pipe(Effect.provide(layerTest)),
);

const decodeCreated = Schema.decodeUnknownSync(
  OperatorRequestToolkit.tools.t3_operator_request.successSchema,
);

it.effect("keeps the operator preview URL in the turn item but out of every MCP reply", () =>
  Effect.gen(function* () {
    const previewUrl = "http://127.0.0.1:8123/request?token=operator-only";
    const cliCommand = "vagrant request status";
    const input = { ...create, surfaces: { previewUrl, cliCommand } };
    const thread = { threadId: ownThread };
    const operatorScope = operator;
    const created = yield* call("t3_operator_request", input, caller);
    const id = { ...thread, requestId: decodeCreated(created.structuredContent).requestId };
    const requests = yield* OperatorRequests.OperatorRequests;
    const record = yield* requests.status(
      { ...thread, externalId: input.externalId },
      {
        issuerNamespace: `agent:${ownThread}`,
      },
    );
    expect(record.surfaces?.previewUrl).toBe(previewUrl);
    expect(created.structuredContent).toMatchObject({
      ...thread,
      requestId: record.requestId,
      status: "pending",
      surfaces: { cliCommand },
    });
    const listed = yield* call("t3_operator_request_list", { pending: true }, caller);
    expect(listed.structuredContent).toEqual({ requests: [created.structuredContent] });
    const resolved = yield* call(
      "t3_operator_request_resolve",
      { ...id, status: "submitted", decidedVia: "inline" },
      operatorScope,
    );
    const status = yield* call("t3_operator_request_status", id, operatorScope);
    expect(status.structuredContent).toMatchObject({
      ...id,
      requestId: expect.any(String),
      status: "submitted",
      receipt: { decidedVia: "inline", status: "submitted" },
    });
    const other = yield* call("t3_operator_request", { ...input, externalId: "report-2" }, caller);
    const cancelled = yield* call(
      "t3_operator_request_cancel",
      { ...thread, requestId: decodeCreated(other.structuredContent).requestId },
      operatorScope,
    );
    expect(resolved.structuredContent).toMatchObject({ status: "submitted" });
    expect(cancelled.structuredContent).toMatchObject({ status: "cancelled" });
    for (const reply of [created, listed, resolved, status, cancelled]) {
      expect(JSON.stringify(reply)).not.toMatch(/previewUrl|operator-only/);
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("lets a live agent withdraw only its thread's own requests, even after a new run", () =>
  Effect.gen(function* () {
    const lookup = { externalId: create.externalId };
    const target = { ...lookup, threadId: ownThread };
    const operatorCard = yield* call("t3_operator_request", { ...create, ...target }, operator);
    expect(operatorCard.structuredContent).toMatchObject({ ...target, status: "pending" });
    for (const selector of [lookup, target]) {
      expect((yield* call("t3_operator_request_status", selector, caller)).isError).toBe(true);
    }

    const agentCard = yield* call("t3_operator_request", { ...create, ...target }, caller);
    expect(agentCard.structuredContent).toMatchObject({
      ...target,
      requestId: expect.any(String),
      status: "pending",
    });
    expect(decodeCreated(agentCard.structuredContent).requestId).not.toBe(
      decodeCreated(operatorCard.structuredContent).requestId,
    );
    for (const selector of [lookup, target]) {
      const status = yield* call("t3_operator_request_status", selector, caller);
      expect(status.structuredContent).toEqual(agentCard.structuredContent);
    }
    const requestId = decodeCreated(agentCard.structuredContent).requestId;
    const operatorId = decodeCreated(operatorCard.structuredContent).requestId;
    expect(
      (yield* call("t3_operator_request_cancel", { requestId: operatorId }, caller)).isError,
    ).toBe(true);
    const other = { ...caller, thread: { ...caller.thread, threadId: otherThread } };
    expect(
      (yield* call("t3_operator_request_cancel", { requestId, threadId: ownThread }, other))
        .isError,
    ).toBe(true);

    const nextRun = RunId.make("run:next");
    const resumed = { ...caller, thread: { ...caller.thread, operatorRequestRunId: nextRun } };
    const cancel = (scope: McpInvocationScope) =>
      call("t3_operator_request_cancel", { requestId, reason: "No longer needed" }, scope).pipe(
        Effect.provideService(ActiveRun, nextRun),
      );
    expect((yield* cancel(caller)).isError).toBe(true);
    expect((yield* cancel(resumed)).structuredContent).toMatchObject({
      requestId,
      status: "cancelled",
      receipt: { status: "cancelled", summary: "No longer needed" },
    });
    expect((yield* cancel(resumed)).isError).toBe(true);
    expect(
      (yield* call("t3_operator_request_list", { pending: true }, caller)).structuredContent,
    ).toMatchObject({ requests: [{ requestId: operatorId }] });
  }).pipe(Effect.provide(layerTest)),
);

it.live(
  "binds agent requests to their active run and requires a local operator to decide them",
  () =>
    Effect.gen(function* () {
      const alice = operator;
      const bob = {
        ...operator,
        client: { ...operator.client, sessionId: "bob", localOperator: false },
      };
      const bare = { externalId: create.externalId };
      const agentLookup = { ...bare, threadId: ownThread };
      const created = yield* call("t3_operator_request", create, caller);
      expect(created.structuredContent).toMatchObject({
        threadId: ownThread,
        runId: Testkit.liveThreadShell(ownThread).activeRunId,
        status: "pending",
      });
      const id = {
        requestId: decodeCreated(created.structuredContent).requestId,
        threadId: ownThread,
      };
      expect(
        (yield* call("t3_operator_request", { ...create, threadId: otherThread }, caller)).isError,
      ).toBe(true);
      expect(
        (yield* call("t3_operator_request", { ...create, threadId: otherThread }, bob)).isError,
      ).toBe(true);
      expect((yield* call("t3_operator_request_status", id, bob)).isError).toBe(true);
      expect((yield* call("t3_operator_request_cancel", id, bob)).isError).toBe(true);
      const decision = {
        ...id,
        status: "submitted",
        decidedVia: "cli",
        answers: { approved: true },
      };
      const bareDecision = {
        ...bare,
        status: "submitted",
        decidedVia: "cli",
        answers: { approved: true },
      };
      expect((yield* call("t3_operator_request_resolve", decision, caller)).isError).toBe(true);
      expect((yield* call("t3_operator_request_status", bare, alice)).isError).toBe(true);
      expect((yield* call("t3_operator_request_resolve", bareDecision, alice)).isError).toBe(true);
      for (const scope of [caller, bob]) {
        expect(
          (yield* call(
            "t3_operator_request",
            {
              ...create,
              externalId: "ops:reserved",
            },
            scope,
          )).isError,
        ).toBe(true);
      }
      expect(
        (yield* call("t3_operator_request_status", id, alice)).structuredContent,
      ).toMatchObject({
        status: "pending",
      });
      expect((yield* call("t3_operator_request_list", {}, alice)).structuredContent).toMatchObject({
        requests: [{ threadId: ownThread }],
      });
      const narrowed = {
        ...alice,
        client: {
          ...alice.client,
          narrowedTo: { runtimeMode: "approval-required", interactionMode: "plan" },
        },
      } satisfies McpInvocationScope;
      const denied = yield* call("t3_operator_request_resolve", decision, narrowed);
      expect(denied.isError).toBe(true);
      expect(JSON.stringify(denied.content)).toContain("above this caller");
      expect(
        (yield* call("t3_operator_request_resolve", decision, alice)).structuredContent,
      ).toMatchObject({
        status: "submitted",
      });
      for (const scope of [alice, caller]) {
        expect(
          (yield* call("t3_operator_request_status", id, scope)).structuredContent,
        ).toMatchObject({
          privateReceipt: { answers: { approved: true } },
        });
      }
      const laterRunId = RunId.make("run:mcp-later");
      const later = {
        ...caller,
        thread: { ...caller.thread, operatorRequestRunId: laterRunId, providerSessionId: "later" },
      };
      expect(
        (yield* call(
          "t3_operator_request",
          {
            ...create,
            externalId: "stale-credential",
          },
          caller,
        ).pipe(Effect.provideService(ActiveRun, laterRunId))).isError,
      ).toBe(true);
      expect(
        (yield* call("t3_operator_request", create, later).pipe(
          Effect.provideService(ActiveRun, laterRunId),
        )).isError,
      ).toBe(true);
      const laterStatus = yield* call("t3_operator_request_status", agentLookup, later);
      expect(laterStatus.structuredContent).toMatchObject({ status: "submitted" });
      expect(laterStatus.structuredContent).not.toHaveProperty("privateReceipt");
      expect(
        (yield* call("t3_operator_request", { ...create, externalId: "new-card" }, later).pipe(
          Effect.provideService(ActiveRun, laterRunId),
        )).structuredContent,
      ).toMatchObject({ runId: laterRunId, status: "pending" });
      expect((yield* call("t3_operator_request_list", {}, alice)).structuredContent).toMatchObject({
        requests: [
          expect.not.objectContaining({ privateReceipt: expect.anything() }),
          expect.not.objectContaining({ privateReceipt: expect.anything() }),
        ],
      });
      const explicit = { threadId: ownThread, externalId: "principal-created" };
      expect(
        (yield* call("t3_operator_request", { ...create, ...explicit }, alice)).structuredContent,
      ).toMatchObject({
        threadId: ownThread,
        status: "pending",
      });
      expect(
        (yield* call("t3_operator_request_cancel", explicit, alice)).structuredContent,
      ).toMatchObject({
        status: "cancelled",
      });
    }).pipe(Effect.provide(layerTest)),
);

it.live("includes the private receipt in a synchronous agent response", () =>
  Effect.gen(function* () {
    const created = yield* Deferred.make<void>();
    const waiting = yield* call(
      "t3_operator_request",
      { ...create, waitPolicy: { mode: "sync" } },
      caller,
    ).pipe(Effect.provideService(RequestCreated, created), Effect.forkChild);
    yield* Deferred.await(created);
    const requests = yield* OperatorRequests.OperatorRequests;
    const pending = yield* requests.status(
      { threadId: ownThread, externalId: create.externalId },
      { issuerNamespace: `agent:${ownThread}` },
    );
    const resolved = yield* call(
      "t3_operator_request_resolve",
      {
        threadId: ownThread,
        requestId: pending.requestId,
        status: "submitted",
        decidedVia: "inline",
        answers: { accepted: true },
        artifacts: [{ label: "Report", path: "/report" }],
      },
      operator,
    );
    expect(resolved.structuredContent).not.toHaveProperty("privateReceipt");
    expect((yield* Fiber.join(waiting)).structuredContent).toMatchObject({
      status: "submitted",
      privateReceipt: {
        answers: { accepted: true },
        artifacts: [{ label: "Report", path: "/report" }],
      },
    });
  }).pipe(Effect.provide(layerTest)),
);

it.live("isolates standalone requests between principal credentials", () =>
  Effect.gen(function* () {
    const alice = {
      ...operator,
      client: { ...operator.client, sessionId: "alice", localOperator: false },
    };
    const bob = {
      ...operator,
      client: { ...operator.client, sessionId: "bob", localOperator: false },
    };
    const id = { externalId: "standalone" };
    const request = yield* call("t3_operator_request", { ...create, ...id }, alice);
    expect(request.structuredContent).toMatchObject({ ...id, status: "pending" });
    expect(request.structuredContent).not.toHaveProperty("threadId");
    for (const scope of [operator, bob]) {
      expect((yield* call("t3_operator_request_status", id, scope)).isError).toBe(true);
      expect((yield* call("t3_operator_request_cancel", id, scope)).isError).toBe(true);
      expect((yield* call("t3_operator_request_list", {}, scope)).structuredContent).toEqual({
        requests: [],
      });
    }
    expect((yield* call("t3_operator_request_status", id, alice)).structuredContent).toEqual(
      request.structuredContent,
    );
    expect((yield* call("t3_operator_request_cancel", id, alice)).structuredContent).toMatchObject({
      status: "cancelled",
    });
  }).pipe(Effect.provide(layerTest)),
);

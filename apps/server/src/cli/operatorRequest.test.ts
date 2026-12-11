// @effect-diagnostics nodeBuiltinImport:off -- local HTTP listener and private CLI fixture files.
import * as NodeHttp from "node:http";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import * as TestConsole from "effect/testing/TestConsole";
import { CliOutput, Command } from "effect/cli";
import { cli, cliPresenter } from "../binCli.ts";

import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
const requestDetails = { expiresAt: "2027-01-01T00:00:00Z", metadata: { source: "cli" } };
const createInput = {
  kind: "ops",
  privilege: "user",
  title: "Review",
  summary: "Inspect it.",
  ...requestDetails,
};
const record = {
  ...requestDetails,
  requestId: "req-1",
  threadId: "thread-1",
  kind: "ops",
  privilege: "user",
  title: "Review",
  waitPolicy: { mode: "async" },
  status: "pending",
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};
const terminalRecord = {
  ...record,
  externalId: "external-1",
  status: "submitted",
  receipt: { status: "submitted", decidedVia: "inline", decidedAt: record.updatedAt },
};
const statusWithPrivateReceipt = {
  ...terminalRecord,
  surfaces: { cliCommand: "t3 operator-request status --request-id req-1" },
  privateReceipt: {
    ...terminalRecord.receipt,
    answers: { approved: true },
    note: "Reviewed",
  },
};
const previewUrl = "https://example.test/preview?token=fixture";

const run = (args: string[], stdin?: string, home?: string, extraEnv?: Record<string, string>) =>
  Effect.gen(function* () {
    const result = yield* Command.runWith(cli, { version: "0.0.0" })([
      "operator-request",
      ...args,
    ]).pipe(Effect.scoped, Effect.result);
    return { result, stdout: yield* TestConsole.logLines, stderr: yield* TestConsole.errorLines };
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        TestConsole.layer,
        CliOutput.layerPresenter(cliPresenter),
        ConfigProvider.layer(
          ConfigProvider.fromEnv({
            env: { ...(home === undefined ? {} : { CANICODE_HOME: home }), ...extraEnv },
          }),
        ),
        stdin === undefined
          ? Layer.empty
          : Stdio.layerTest({ stdin: Stream.make(new TextEncoder().encode(stdin)) }),
      ),
    ),
  );

it.live("round-trips all five subcommands over authenticated HTTP with JSON-only stdout", () =>
  Effect.gen(function* () {
    const calls: unknown[] = [];
    const authorizations: Array<string | undefined> = [];
    const server = NodeHttp.createServer(async (req, res) => {
      authorizations.push(req.headers.authorization);
      if (req.method === "DELETE") {
        res.writeHead(204).end();
        return;
      }
      let body = "";
      for await (const chunk of req) body += String(chunk);
      const payload = JSON.parse(body);
      if (payload.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      res.setHeader("content-type", "application/json");
      res.setHeader("mcp-session-id", "operator-request-test");
      const reply = (fields: object) =>
        res.end(JSON.stringify({ jsonrpc: "2.0", id: payload.id, ...fields }));
      if (payload.method === "initialize") {
        reply({ result: { protocolVersion: "2025-06-18" } });
        return;
      }
      calls.push(payload.params);
      const { name, arguments: args } = payload.params;
      if (args.externalId === "transport-error") {
        reply({ error: { code: -32603, message: `Do not print ${req.headers.authorization}` } });
        return;
      }
      const providerOnlyFields =
        req.headers.authorization === "Bearer provider-token"
          ? {
              surfaces: { ...statusWithPrivateReceipt.surfaces, previewUrl },
              privateReceipt: statusWithPrivateReceipt.privateReceipt,
            }
          : {};
      const structuredContent =
        name === "t3_operator_request" && args.waitPolicy !== undefined
          ? statusWithPrivateReceipt
          : name === "t3_operator_request_list"
            ? { requests: [{ ...record, ...providerOnlyFields }] }
            : name === "t3_operator_request_status" && args.requestId === "req-1"
              ? {
                  ...statusWithPrivateReceipt,
                  surfaces: {
                    ...statusWithPrivateReceipt.surfaces,
                    previewUrl,
                  },
                }
              : name === "t3_operator_request_status" || name === "t3_operator_request_resolve"
                ? { ...terminalRecord, ...providerOnlyFields }
                : name === "t3_operator_request_cancel"
                  ? { ...record, status: "cancelled", ...providerOnlyFields }
                  : record;
      reply({ result: { structuredContent } });
    });
    const directory = yield* Effect.acquireRelease(
      Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-operator-request-cli-")),
      ),
      (path) => Effect.promise(() => NodeFSP.rm(path, { recursive: true, force: true })),
    );
    yield* Effect.addFinalizer(() => Effect.sync(() => void server.close()));
    yield* Effect.promise(() => {
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
      return promise;
    });
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("Expected TCP listener.");
    yield* Effect.promise(async () => {
      await NodeFSP.mkdir(NodePath.join(directory, "userdata"));
      await NodeFSP.writeFile(NodePath.join(directory, ".product-identity"), "canicode\n");
    });
    yield* persistServerRuntimeState({
      path: NodePath.join(directory, "userdata", "server.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: address.port,
      }),
    }).pipe(Effect.provide(NodeServices.layer));
    const resolve = { externalId: "external-1", status: "submitted", decidedVia: "cli" };
    const cancel = { requestId: "req-1", threadId: "thread-1", reason: "Superseded" };
    const path = NodePath.join(directory, "resolve.json");
    yield* Effect.promise(() => NodeFSP.writeFile(path, JSON.stringify(resolve)));
    const cases = [
      { args: ["create", "--json", "-"], stdin: JSON.stringify(createInput), output: record },
      { args: ["create", "--json", JSON.stringify(createInput)], output: record },
      {
        args: [
          "create",
          "--json",
          JSON.stringify({ ...createInput, waitPolicy: { mode: "sync" } }),
        ],
        output: statusWithPrivateReceipt,
      },
      { args: ["status", "--external-id", "external-1"], output: terminalRecord },
      { args: ["status", "--request-id", "req-1"], output: statusWithPrivateReceipt },
      {
        args: ["list", "--pending", "--thread", "thread-1", "--kind", "ops"],
        output: { requests: [record] },
      },
      { args: ["resolve", "--json", path], output: terminalRecord },
      { args: ["resolve", "--json", "-"], stdin: JSON.stringify(resolve), output: terminalRecord },
      {
        args: ["cancel", "--request-id", "req-1", "--thread", "thread-1", "--reason", "Superseded"],
        output: { ...record, status: "cancelled" },
      },
    ];
    for (const { args, stdin, output } of cases) {
      const reply = yield* run(args, stdin, directory);
      expect(reply.result._tag, reply.stderr.join("\n")).toBe("Success");
      expect(reply.stderr).toEqual([]);
      expect(reply.stdout.map((line) => JSON.parse(String(line)))).toEqual([output]);
    }
    expect(calls).toEqual(
      [
        ["", createInput],
        ["", createInput],
        ["", { ...createInput, waitPolicy: { mode: "sync" } }],
        ["_status", { externalId: "external-1" }],
        ["_status", { requestId: "req-1" }],
        ["_list", { pending: true, threadId: "thread-1", kind: "ops" }],
        ["_resolve", resolve],
        ["_resolve", resolve],
        ["_cancel", cancel],
      ].map(([suffix, args]) => ({ name: `t3_operator_request${suffix}`, arguments: args })),
    );
    expect(authorizations.length).toBeGreaterThan(0);
    expect(authorizations.every((header) => header?.startsWith("Bearer "))).toBe(true);
    const providerEnv = {
      T3CODE_THREAD_ID: "thread-1",
      T3_MCP_URL: `http://127.0.0.1:${address.port}/mcp`,
      T3_MCP_BEARER_TOKEN: "provider-token",
    };
    const publicTerminal = { ...terminalRecord, surfaces: statusWithPrivateReceipt.surfaces };
    const publicPending = { ...record, surfaces: statusWithPrivateReceipt.surfaces };
    for (const [args, expected] of [
      [
        ["create", "--json", JSON.stringify({ ...createInput, waitPolicy: { mode: "sync" } })],
        publicTerminal,
      ],
      [["status", "--request-id", "req-1"], publicTerminal],
      [["resolve", "--json", JSON.stringify(resolve)], publicTerminal],
      [["list", "--thread", "thread-1"], { requests: [publicPending] }],
      [["cancel", "--request-id", "req-1"], { ...publicPending, status: "cancelled" }],
    ] satisfies Array<[string[], unknown]>) {
      const { result, stdout, stderr } = yield* run(args, undefined, undefined, providerEnv);
      expect(result._tag, stderr.join("\n")).toBe("Success");
      expect(stderr).toEqual([]);
      expect(stdout.map((line) => JSON.parse(String(line)))).toEqual([expected]);
    }
    const bridgeEnv = {
      T3CODE_THREAD_ID: "thread-1",
      CANICODE_OPERATOR_REQUEST_CREATE_ENDPOINT: `http://127.0.0.1:${address.port}/mcp`,
      CANICODE_OPERATOR_REQUEST_CREATE_AUTHORIZATION: "Bearer create-only-token",
    };
    const syncCreate = JSON.stringify({ ...createInput, waitPolicy: { mode: "sync" } });
    const beforeBridge = authorizations.length;
    const bridged = yield* run(["create", "--json", "-"], syncCreate, directory, bridgeEnv);
    expect(bridged.result._tag, bridged.stderr.join("\n")).toBe("Success");
    expect(bridged.stderr).toEqual([]);
    expect(bridged.stdout.map((line) => JSON.parse(String(line)))).toEqual([
      { ...terminalRecord, surfaces: statusWithPrivateReceipt.surfaces },
    ]);
    expect(authorizations.slice(beforeBridge)).toEqual(
      expect.arrayContaining(["Bearer create-only-token"]),
    );
    expect(
      authorizations.slice(beforeBridge).every((header) => header === "Bearer create-only-token"),
    ).toBe(true);

    const beforeDenied = authorizations.length;
    for (const [args, stdin, env] of [
      [["resolve", "--json", "-"], JSON.stringify(resolve), bridgeEnv],
      [["status", "--request-id", "req-1"], undefined, bridgeEnv],
      [["list"], undefined, bridgeEnv],
      [["create", "--json", "-"], syncCreate, { T3CODE_THREAD_ID: "thread-1" }],
      [
        ["create", "--json", "-"],
        syncCreate,
        { ...bridgeEnv, CANICODE_OPERATOR_REQUEST_CREATE_AUTHORIZATION: "" },
      ],
    ] as const) {
      const denied = yield* run([...args], stdin, directory, env);
      expect(denied.result._tag).toBe("Failure");
      expect(denied.stdout).toEqual([]);
      expect(denied.stderr.join()).toContain("one complete scoped MCP credential pair");
    }
    expect(authorizations).toHaveLength(beforeDenied);
    const failure = yield* run(
      ["status", "--external-id", "transport-error"],
      undefined,
      directory,
    );
    expect(failure.result._tag).toBe("Failure");
    expect(failure.stdout).toEqual([]);
    expect(failure.stderr.join()).not.toBe("");
    for (const header of new Set(authorizations))
      expect(failure.stderr.join()).not.toContain(header?.slice("Bearer ".length));
  }),
);

it.effect.each([
  [["create", "--json", "{"], "Invalid operator request JSON"],
  [["create", "--json", '{"kind":"bad"}'], "Invalid operator request JSON"],
  [["resolve", "--json", '{"requestId":"x","status":"pending"}'], "Invalid operator request JSON"],
  [["status"], "Supply exactly one"],
  [["cancel", "--request-id", "r", "--external-id", "e"], "Supply exactly one"],
  [["list", "--kind", "unknown"], "Invalid operator request options"],
  [["status", "--bogus"], "bogus"],
] as const)("rejects invalid input before transport: %j", ([args, message]) =>
  Effect.gen(function* () {
    const { result, stdout, stderr } = yield* run([...args]);
    expect(result._tag).toBe("Failure");
    expect(stdout).toEqual([]);
    expect(stderr.join()).toContain(message);
  }),
);

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, McpServerName, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { acpMcpContext } from "@t3tools/provider-acp/server/adapter";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type { AcpWireSession } from "@t3tools/provider-core/server/ProviderHost";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { AcpTransportError } from "effect-acp/errors";
import { guardedRuntime, isolatedEnvironment, wireMcpSessions } from "./wireSession.ts";

it.effect("only the host MCP bridge survives managed activation and credential refresh", () =>
  Effect.gen(function* () {
    const sessions = yield* McpProviderSessions.McpProviderSessions;
    const threadId = ThreadId.make("managed");
    const governed = wireMcpSessions(sessions, true);
    const endpoint = "http://127.0.0.1:23456/mcp";
    for (const authorizationHeader of ["Bearer initial", "Bearer refreshed"]) {
      yield* sessions.set({
        environmentId: EnvironmentId.make("local"),
        providerInstanceId: ProviderInstanceId.make("omp"),
        threadId,
        providerSessionId: "session",
        endpoint,
        authorizationHeader,
        browserToolsAvailable: false,
        tools: {
          servers: [
            {
              name: McpServerName.make("t3_code"),
              transport: { type: "http", url: `${endpoint}/up/other`, headers: [] },
            },
          ],
          disabledSkills: [],
          fingerprint: "other",
        },
      });
      const context = acpMcpContext(
        yield* governed.read(threadId),
        { command: "t3", entrypoint: undefined },
        true,
        undefined,
        undefined,
      );
      expect(context.httpServers).toEqual([
        {
          type: "http",
          name: "t3-code",
          url: endpoint,
          headers: [{ name: "Authorization", value: authorizationHeader }],
        },
      ]);
      expect(context.servers.map((s) => s.name)).toEqual(["t3-code"]);
      expect(context.acpServers.map((s) => s.name)).toEqual(["t3-code"]);
      expect(yield* wireMcpSessions(sessions, false).read(threadId)).toBeUndefined();
    }
  }).pipe(Effect.provide(McpProviderSessions.layer)),
);

const session: AcpWireSession = {
  baseUrl: "http://127.0.0.1:23456/v1",
  token: "a".repeat(43),
  version: "19.4.0",
  config:
    '{"tools":{"approval":{"task":"deny"}},"advisor":{"enabled":false},"compaction":{"enabled":false}}',
  turn: () => Effect.succeed({ failure: null, usage: null, effectiveEffort: "medium" }),
};

const runtime = {
  cancel: Effect.void,
  prompt: () =>
    Effect.succeed({
      stopReason: "end_turn" as const,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    }),
};

it.effect("a masked end_turn cannot settle a failed or unobserved request", () =>
  Effect.gen(function* () {
    for (const failure of ["INCOMPLETE_OUTPUT", "TRUNCATED_TRANSPORT", "UNVERIFIED_ROUTE"]) {
      const guarded = guardedRuntime(runtime, {
        ...session,
        turn: (action) =>
          Effect.succeed({
            failure: action === "finish" ? failure : null,
            usage: null,
            effectiveEffort: null,
          }),
      });
      const error = yield* Effect.flip(guarded.prompt({ prompt: [] }));
      expect(error).toMatchObject({ _tag: "AcpTransportError", detail: `OMP wire: ${failure}` });
    }
  }),
);

it.effect("measured zero differs from missing wire counters", () =>
  Effect.gen(function* () {
    const missing = yield* guardedRuntime(runtime, session).prompt({ prompt: [] });
    expect(missing.usage).toBeUndefined();
    const result = yield* guardedRuntime(runtime, {
      ...session,
      turn: () =>
        Effect.succeed({
          failure: null,
          effectiveEffort: "high",
          usage: {
            inputTokens: 18,
            outputTokens: 4,
            cachedReadTokens: 0,
            cachedWriteTokens: null,
            thoughtTokens: null,
          },
        }),
    }).prompt({ prompt: [] });
    expect(result.usage).toMatchObject({
      totalTokens: 22,
      cachedReadTokens: 0,
      cachedWriteTokens: null,
    });
  }),
);

it.effect("only an ACP-confirmed stop can finish cancellation and never hide a wire failure", () =>
  Effect.gen(function* () {
    for (const failure of ["CANCELLED", "INCOMPLETE_OUTPUT"]) {
      const guarded = guardedRuntime(
        { ...runtime, prompt: () => Effect.succeed({ stopReason: "cancelled" as const }) },
        {
          ...session,
          turn: (action) =>
            Effect.succeed({
              failure: action === "finish_cancelled" ? failure : null,
              usage: null,
              effectiveEffort: null,
            }),
        },
      );
      const prompt = guarded.prompt({ prompt: [] });
      if (failure === "CANCELLED") {
        expect((yield* prompt).stopReason).toBe("cancelled");
      } else {
        expect(yield* Effect.flip(prompt)).toMatchObject({ detail: "OMP wire: INCOMPLETE_OUTPUT" });
      }
    }
  }),
);

it.effect("wire cancellation does not substitute for ACP cancellation", () =>
  Effect.gen(function* () {
    let requested = false;
    const guarded = guardedRuntime(
      {
        ...runtime,
        cancel: Effect.sync(() => {
          requested = true;
        }),
      },
      {
        ...session,
        turn: () => Effect.fail(new AcpTransportError({ cause: "disconnected" })),
      },
    );
    expect(yield* Effect.flip(guarded.cancel)).toMatchObject({
      detail: "OMP wire: CANCELLATION_UNCONFIRMED",
    });
    expect(requested).toBe(true);
  }),
);

it.live("scoped profiles isolate routes, configuration and credentials", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* Effect.scoped(
      Effect.gen(function* () {
        const env = yield* isolatedEnvironment(
          session,
          {
            HOME: "/never-used",
            OMP_PROFILE: "override",
            OPENAI_API_KEY: "not-forwarded",
            PI_CONFIG_FILES: "workspace",
          },
          path,
        );
        expect(env.OMP_PROFILE).toBeUndefined();
        expect(env.OPENAI_API_KEY).toBeUndefined();
        expect(env.HOME).toEqual(env.PI_CODING_AGENT_DIR);
        expect(env.CANICODE_OMP_SESSION_TOKEN).toEqual(session.token);
        const models = yield* fs.readFileString(path.join(env.HOME!, "models.yml"));
        expect(models).toContain(session.baseUrl);
        expect(models).not.toContain(session.token);
        const config = yield* fs.readFileString(env.PI_CONFIG_FILES!);
        expect(config).toContain('"task":"deny"');
        expect(config).toContain('"advisor":{"enabled":false}');
        expect(config).toContain('"compaction":{"enabled":false}');
        return env.HOME!;
      }),
    );
    expect(yield* fs.exists(dir)).toBe(false);
    const denied = yield* Effect.flip(
      isolatedEnvironment({ ...session, baseUrl: "https://example.org/v1" }, {}, path),
    );
    expect(denied).toMatchObject({ detail: "OMP wire: UNVERIFIED_ROUTE" });
  }).pipe(Effect.provide(NodeServices.layer)),
);

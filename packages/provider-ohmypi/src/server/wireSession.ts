import type { AcpSessionRuntime } from "@t3tools/provider-acp/server/AcpSessionRuntime";
import type { McpProviderSessions } from "@t3tools/provider-core/server/McpProviderSessions";
import { EMPTY_MCP_PROVIDER_SESSION_TOOLS } from "@t3tools/provider-core/server/mcpSession";
import type { AcpWireSession } from "@t3tools/provider-core/server/ProviderHost";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Errors from "effect-acp/errors";

const blocked = (detail: string) =>
  new Errors.AcpTransportError({ detail: `OMP wire: ${detail}`, cause: detail });
const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

// Scope every ACP activation, including credential refreshes, before OMP sanitizes server names.
export function wireMcpSessions(
  sessions: McpProviderSessions["Service"],
  governed: boolean,
): McpProviderSessions["Service"] {
  return {
    ...sessions,
    read: (id) =>
      governed
        ? sessions
            .read(id)
            .pipe(
              Effect.map((session) =>
                session?.tools ? { ...session, tools: EMPTY_MCP_PROVIDER_SESSION_TOOLS } : session,
              ),
            )
        : Effect.undefined,
  };
}

export const isolatedEnvironment = Effect.fn("OMP.isolatedEnvironment")(function* (
  wire: AcpWireSession,
  host: NodeJS.ProcessEnv,
  path: Path.Path,
) {
  if (
    !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/v1$/.test(wire.baseUrl) ||
    !/^[\w-]{43}$/.test(wire.token)
  ) {
    return yield* blocked("UNVERIFIED_ROUTE");
  }
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "canicode-omp-" });
  const config = path.join(dir, "config.yml");
  // JSON is a YAML subset. Only the name of the ephemeral key goes on disk.
  yield* fs.writeFileString(
    path.join(dir, "models.yml"),
    yield* encode({
      providers: { openai: { baseUrl: wire.baseUrl, apiKey: "CANICODE_OMP_SESSION_TOKEN" } },
    }),
    { mode: 0o600 },
  );
  yield* fs.writeFileString(config, wire.config, { mode: 0o600 });
  const env: NodeJS.ProcessEnv = {
    HOME: dir,
    USERPROFILE: dir,
    PI_CODING_AGENT_DIR: dir,
    PI_CONFIG_FILES: config,
    CANICODE_OMP_SESSION_TOKEN: wire.token,
    NO_PROXY: "127.0.0.1",
  };
  for (const key of ["PATH", "LANG", "SystemRoot", "PATHEXT"]) {
    if (host[key] !== undefined) env[key] = host[key];
  }
  return env;
});

type Runtime = AcpSessionRuntime["Service"];
export function guardedRuntime(
  runtime: Pick<Runtime, "prompt" | "cancel">,
  wire: AcpWireSession,
): Pick<Runtime, "prompt" | "cancel" | "loadSession" | "resumeSession" | "forkSession"> {
  const action = (name: Parameters<typeof wire.turn>[0]) =>
    wire.turn(name).pipe(Effect.mapError(() => blocked("UNVERIFIED_ROUTE")));
  const noResume = () => Effect.fail(blocked("CHECKPOINT_RECONCILIATION_REQUIRED"));
  return {
    loadSession: noResume,
    resumeSession: noResume,
    forkSession: noResume,
    cancel: Effect.all([action("cancel"), runtime.cancel], {
      concurrency: "unbounded",
      mode: "result",
    }).pipe(
      Effect.flatMap(([guard, acp]) =>
        Result.isFailure(guard) || Result.isFailure(acp)
          ? Effect.fail(blocked("CANCELLATION_UNCONFIRMED"))
          : Effect.void,
      ),
    ),
    prompt: Effect.fn("OMP.guardedPrompt")(function* (payload, options) {
      const begin = yield* action("begin");
      if (begin.failure !== null) return yield* blocked(begin.failure);
      const outcome = yield* runtime.prompt(payload, options).pipe(
        Effect.result,
        Effect.onInterrupt(() => action("cancel").pipe(Effect.ignore)),
      );
      if (Result.isSuccess(outcome) && outcome.success.stopReason === "cancelled") {
        const stopped = yield* action("finish_cancelled");
        if (stopped.failure !== "CANCELLED")
          return yield* blocked(stopped.failure ?? "CANCELLATION_UNCONFIRMED");
        return outcome.success;
      }
      const receipt = yield* action("finish");
      // OMP 19.4 can map an incomplete upstream response to end_turn.
      if (receipt.failure !== null) return yield* blocked(receipt.failure);
      if (Result.isFailure(outcome)) return yield* outcome.failure;
      if (receipt.visualHeuristic) {
        yield* Effect.logInfo("OMP visual heuristic; rendered verification required", {
          motif: receipt.visualHeuristic,
        });
      }
      const { usage: _, ...response } = outcome.success;
      const usage = receipt.usage;
      if (usage?.inputTokens == null || usage.outputTokens == null) return response;
      return {
        ...response,
        usage: {
          ...usage,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          totalTokens: usage.inputTokens + usage.outputTokens,
        },
      };
    }),
  };
}

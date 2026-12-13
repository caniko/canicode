import {
  ExecutionEnvironmentDescriptor,
  ORCHESTRATION_PROTOCOL_VERSION,
  PortSchema,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import packageJson from "../../package.json" with { type: "json" };
import { deriveServerPaths } from "../config.ts";
import { isServerOwnershipHeld } from "../serverOwnership.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";

class ManagedSocketError extends Schema.TaggedError<ManagedSocketError>()("ManagedSocketError", {
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message() {
    return "Cannot reach the managed Canicode service. Check canicode.socket and canicode.service.";
  }
}
const isManagedSocketError = Schema.is(ManagedSocketError);

export type EnvironmentProbeResult =
  | { readonly _tag: "descriptor"; readonly descriptor: ExecutionEnvironmentDescriptor }
  | { readonly _tag: "unreachable" }
  | { readonly _tag: "not-a-t3-server" };

export const probeEnvironmentDescriptor = Effect.fn("pair.probeEnvironmentDescriptor")(
  function* (baseUrl: string, timeout = 2_500) {
    const client = yield* HttpClient.HttpClient;
    const request = HttpClientRequest.get(
      new URL("/.well-known/t3/environment", baseUrl).toString(),
    );
    const response = yield* client.execute(request).pipe(
      Effect.timeout(timeout),
      Effect.mapError(() => ({ _tag: "unreachable" }) as const),
    );
    // Gateway errors identify stale proxy mappings that pairing may repair.
    if (response.status === 502 || response.status === 503 || response.status === 504) {
      return { _tag: "unreachable" } as const;
    }
    const descriptor = yield* HttpClientResponse.filterStatusOk(response).pipe(
      Effect.flatMap(HttpClientResponse.schemaBodyJson(ExecutionEnvironmentDescriptor)),
      Effect.timeout(timeout),
      Effect.mapError(() => ({ _tag: "not-a-t3-server" }) as const),
    );
    return { _tag: "descriptor", descriptor } as const;
  },
  Effect.catch((outcome) => Effect.succeed(outcome)),
);

const decodeHint = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      baseDir: Schema.String,
      port: PortSchema,
    }),
  ),
);

export const wakeManagedServer = Effect.fn("cli.wakeManagedServer")(
  function* (baseDir: string) {
    if ((yield* HostProcess.Platform) !== "linux") return;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const xdg = (yield* HostProcess.Environment).XDG_CONFIG_HOME;
    const root =
      xdg && path.isAbsolute(xdg) ? xdg : path.join(yield* HostProcess.HomeDirectory, ".config");
    const raw = yield* fs.readFileString(path.join(root, "canicode", "activation.json")).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
    );
    if (raw === undefined) return;
    const hint = yield* decodeHint(raw);
    if (!path.isAbsolute(hint.baseDir)) return yield* new ManagedSocketError({});
    if (path.resolve(baseDir) !== path.resolve(hint.baseDir)) {
      if (
        !(yield* fs.exists(baseDir)) ||
        (yield* fs.realPath(baseDir)) !== (yield* fs.realPath(hint.baseDir))
      )
        return;
    }

    // Only the unauthenticated descriptor request may use the hint. Trust the live owner afterwards.
    const origin = `http://127.0.0.1:${hint.port}`;
    const probed = yield* probeEnvironmentDescriptor(origin, 30_000).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.timeout("30 seconds"),
    );
    const paths = yield* deriveServerPaths(baseDir, undefined, {});
    const state = yield* readLiveServerRuntimeState(paths.serverRuntimeStatePath);
    if (
      probed._tag !== "descriptor" ||
      Option.isNone(state) ||
      state.value.origin !== origin ||
      state.value.port !== hint.port ||
      state.value.devUrl ||
      state.value.serverVersion !== packageJson.version ||
      !state.value.ownerId ||
      !isServerOwnershipHeld(paths.serverRuntimeStatePath) ||
      probed.descriptor.serverVersion !== packageJson.version ||
      probed.descriptor.orchestrationProtocolVersion !== ORCHESTRATION_PROTOCOL_VERSION ||
      probed.descriptor.environmentId !== (yield* fs.readFileString(paths.environmentIdPath)).trim()
    )
      return yield* new ManagedSocketError({});
    return { state: state.value, descriptor: probed.descriptor };
  },
  Effect.mapError((cause) =>
    isManagedSocketError(cause) ? cause : new ManagedSocketError({ cause }),
  ),
);

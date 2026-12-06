import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { resolveBinary } from "./CanicodeNativeBinary.ts";
import {
  type EdgeEndpoint,
  type NativeRuntimeOptions,
  parseEdgeUrl,
} from "./NativeRuntimeConfig.ts";

const decodeListening = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      event: Schema.Literal("listening"),
      addresses: Schema.NonEmptyArray(Schema.String),
      wgAddresses: Schema.Array(Schema.String),
      wgInterface: Schema.NullOr(Schema.String),
      tls: Schema.Boolean,
    }),
  ),
);

export class EdgeError extends Schema.TaggedError<EdgeError>()("EdgeError", {
  reason: Schema.Literals([
    "unavailable",
    "unsupported",
    "spawn",
    "readiness",
    "timeout",
    "exit",
    "external-url",
  ]),
  status: Schema.optional(Schema.String),
  detail: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    switch (this.reason) {
      case "unavailable":
        return "WireGuard edge requires canicode-native; set CANICODE_NATIVE_BIN to the executable.";
      case "unsupported":
        return "Interface-bound WireGuard ingress is not supported on Windows; use an external CANICODE_EDGE_URL.";
      case "spawn":
        return "Could not start canicode-native edge.";
      case "readiness":
        return "Canicode edge did not report valid listening addresses.";
      case "timeout":
        return "Timed out waiting for canicode-native edge to listen.";
      case "exit":
        return `Canicode edge exited unexpectedly${this.status ? ` (${this.status})` : ""}.${this.detail ? ` ${this.detail}` : ""}`;
      case "external-url":
        return "CANICODE_EDGE_URL must be an HTTP(S) origin.";
    }
  }
}

export const start = Effect.fn("CanicodeEdgeSupervisor.start")(function* (input: {
  readonly upstreamPort: number;
  readonly edgePort: number;
  readonly requireWireguard: boolean;
  readonly wgInterface?: string | undefined;
  readonly allowedCidrs?: ReadonlyArray<string> | undefined;
  readonly lan?: boolean | undefined;
  readonly tls?: NativeRuntimeOptions["tls"];
}) {
  if ((input.requireWireguard || input.wgInterface) && (yield* HostProcess.Platform) === "win32") {
    return yield* new EdgeError({ reason: "unsupported" });
  }
  const binary = yield* resolveBinary(yield* HostProcess.Environment);
  if (!binary) return yield* new EdgeError({ reason: "unavailable" });
  const args = [
    "edge",
    "--upstream",
    `127.0.0.1:${input.upstreamPort}`,
    "--port",
    String(input.edgePort),
  ];
  if (!input.requireWireguard && !input.wgInterface && !input.lan) args.push("--loopback");
  else if (input.wgInterface) args.push(`--wg=${input.wgInterface}`);
  else if (input.requireWireguard) args.push("--wg");
  for (const cidr of input.allowedCidrs ?? []) args.push(`--wg-cidr=${cidr}`);
  if (input.lan) args.push("--lan");
  if (input.tls) args.push(`--tls-cert=${input.tls.cert}`, `--tls-key=${input.tls.key}`);
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner
    .spawn(
      ChildProcess.make(binary, args, {
        env: {
          CANICODE_WG_INTERFACE: undefined,
          CANICODE_TLS_CERT: undefined,
          CANICODE_TLS_KEY: undefined,
        },
        extendEnv: true,
        stdin: "ignore",
        stderr: "pipe",
        killSignal: "SIGTERM",
        forceKillAfter: "2 seconds",
      }),
    )
    .pipe(Effect.mapError((cause) => new EdgeError({ reason: "spawn", cause })));
  const stderr = yield* child.stderr.pipe(
    Stream.runHead,
    Effect.map(Option.map((chunk) => new TextDecoder().decode(chunk.subarray(0, 4096)).trim())),
    Effect.orElseSucceed(() => Option.none<string>()),
    Effect.forkScoped,
  );
  const awaitUnexpectedExit = child.exitStatus.pipe(
    Effect.mapError((cause) => new EdgeError({ reason: "exit", cause })),
    Effect.flatMap(
      Effect.fnUntraced(function* (status) {
        const detail = yield* Fiber.join(stderr).pipe(
          Effect.timeoutOption("250 millis"),
          Effect.map(Option.flatten),
        );
        return yield* new EdgeError({
          reason: "exit",
          status: status._tag === "Exited" ? `code ${status.code}` : status.signal,
          ...(Option.isSome(detail) && detail.value ? { detail: detail.value } : {}),
        });
      }),
    ),
  );
  const readiness = Stream.decodeText(child.stdout).pipe(
    Stream.splitLines,
    Stream.runHead,
    Effect.mapError((cause) => new EdgeError({ reason: "readiness", cause })),
    Effect.flatMap((line) =>
      Option.isSome(line)
        ? decodeListening(line.value).pipe(
            Effect.mapError((cause) => new EdgeError({ reason: "readiness", cause })),
          )
        : awaitUnexpectedExit,
    ),
    Effect.timeoutOrElse({
      duration: "10 seconds",
      orElse: () => Effect.fail(new EdgeError({ reason: "timeout" })),
    }),
  );
  const report = yield* Effect.raceFirst(readiness, awaitUnexpectedExit);
  if (
    report.tls !== Boolean(input.tls) ||
    (input.requireWireguard && (!report.wgInterface || !report.wgAddresses.length))
  ) {
    return yield* new EdgeError({ reason: "readiness" });
  }
  const address =
    report.wgAddresses[0] ??
    (input.lan
      ? report.addresses.find((address) => !address.startsWith("127.0.0.1:"))
      : undefined) ??
    report.addresses[0];
  const url = parseEdgeUrl(`${report.tls ? "https" : "http"}://${address}`);
  if (report.wgAddresses.some((address) => !report.addresses.includes(address))) {
    return yield* new EdgeError({ reason: "readiness" });
  }
  if (!url) return yield* new EdgeError({ reason: "readiness" });
  const endpoint: EdgeEndpoint = {
    edgeUrl: url.origin,
    ...(report.wgInterface ? { wgInterface: report.wgInterface } : {}),
    tlsEnabled: report.tls,
  };
  return { endpoint, awaitUnexpectedExit };
});

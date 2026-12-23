import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";

import * as ProcessRunner from "../processRunner.ts";

const DesktopEnrollmentPeerSchema = Schema.Struct({
  host: Schema.String,
  routes: Schema.Array(Schema.String),
  urls: Schema.Array(Schema.String),
  cli: Schema.String,
});
type DesktopEnrollmentPeer = typeof DesktopEnrollmentPeerSchema.Type;

const DesktopEnrollmentPlanSchema = Schema.Struct({
  localHost: Schema.String,
  baseDir: Schema.String,
  desktop: Schema.String,
  peers: Schema.Array(DesktopEnrollmentPeerSchema),
});
type DesktopEnrollmentPlan = typeof DesktopEnrollmentPlanSchema.Type;

const DesktopEnrollmentPeerStatusSchema = Schema.Literals([
  "enrolled",
  "unchanged",
  "skipped",
  "failed",
]);

const DesktopEnrollmentPeerResultSchema = Schema.Struct({
  host: Schema.String,
  status: DesktopEnrollmentPeerStatusSchema,
});
export type DesktopEnrollmentPeerResult = typeof DesktopEnrollmentPeerResultSchema.Type;

export class DesktopEnrollmentConfigError extends Schema.TaggedError<DesktopEnrollmentConfigError>()(
  "DesktopEnrollmentConfigError",
  {
    reason: Schema.Literals(["invalid-host", "missing-ssh-route", "invalid-peer-url"]),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "invalid-host":
        return "Invalid desktop enrollment peer host.";
      case "missing-ssh-route":
        return "Missing SSH route for desktop enrollment peer.";
      case "invalid-peer-url":
        return "Invalid base URL for desktop enrollment peer.";
    }
  }
}

export class DesktopEnrollmentPeerError extends Schema.TaggedError<DesktopEnrollmentPeerError>()(
  "DesktopEnrollmentPeerError",
  {
    host: Schema.String,
    stage: Schema.Literals([
      "environment-probe",
      "catalog-read",
      "session-command",
      "descriptor-probe",
      "connection-import",
      "receipt-write",
    ]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.stage) {
      case "environment-probe":
        return `Environment probe failed for desktop peer ${this.host}.`;
      case "catalog-read":
        return `Failed to read desktop connection catalog for peer ${this.host}.`;
      case "session-command":
        return `Session command failed for desktop peer ${this.host}.`;
      case "descriptor-probe":
        return `No reachable matching environment found for desktop peer ${this.host}.`;
      case "connection-import":
        return `Connection import failed for desktop peer ${this.host}.`;
      case "receipt-write":
        return `Failed to write enrollment receipt for desktop peer ${this.host}.`;
    }
  }
}

export class DesktopEnrollmentPlanError extends Schema.TaggedError<DesktopEnrollmentPlanError>()(
  "DesktopEnrollmentPlanError",
  {
    failedHosts: Schema.Array(Schema.String),
    results: Schema.Array(DesktopEnrollmentPeerResultSchema),
  },
) {
  override get message(): string {
    return `Could not refresh desktop peers: ${this.failedHosts.join(", ")}`;
  }
}

export const decodePlan = Schema.decodeEffect(Schema.fromJsonString(DesktopEnrollmentPlanSchema));

const Session = Schema.Struct({
  sessionId: Schema.String,
  subject: Schema.String,
  expiresAt: Schema.String,
});
const Issued = Schema.Struct({ sessionId: Schema.String, token: Schema.NonEmptyString });
const Identity = Schema.Struct({ environmentId: Schema.String, label: Schema.NonEmptyString });
const Catalog = Schema.Struct({
  credentials: Schema.Array(
    Schema.Struct({ connectionId: Schema.String, credential: Schema.Unknown }),
  ),
  profiles: Schema.Array(
    Schema.Struct({
      connectionId: Schema.String,
      httpBaseUrl: Schema.optionalKey(Schema.String),
      wsBaseUrl: Schema.optionalKey(Schema.String),
    }),
  ),
});

const decodeSessions = Schema.decodeEffect(Schema.fromJsonString(Schema.Array(Session)));
const decodeIssued = Schema.decodeEffect(Schema.fromJsonString(Issued));
const decodeIdentity = Schema.decodeEffect(Schema.fromJsonString(Identity));
// Older Tauri builds stored the renderer's JSON as a string literal.
const decodeCatalog = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Union([Catalog, Schema.fromJsonString(Catalog)])),
);
const decodeToken = Schema.decodeUnknownEffect(Schema.Struct({ token: Schema.NonEmptyString }));
const encodeCatalog = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const RENEW_WINDOW_MS = 7 * 86_400_000;

// The login shell must see one literal argument: Nu can't splice single quotes,
// and fish collapses doubled backslashes even inside single quotes.
const posixDoubleQuoteNoSingleQuote = (arg: string) => {
  const escaped = arg.replace(/['\\"$`]/g, (char) => {
    if (char === "'") return '$(printf "\\047")';
    if (char === "\\") return '$(printf "\\134")';
    return `\\${char}`;
  });
  return `"${escaped}"`;
};

export const formatRemoteShellCommand = (program: string, args: ReadonlyArray<string>): string =>
  `sh -c 'exec ${[program, ...args].map(posixDoubleQuoteNoSingleQuote).join(" ")}'`;

const transport =
  /(?:^|[\r\n])ssh: (?:connect to host .+ port \d+: (?:Connection timed out|Operation timed out|No route to host|Network is unreachable|Connection refused|Connection reset)|Could not resolve hostname [^:]+: .+)(?:$|[\r\n])/;
const trust =
  /Permission denied|Authentication failed|Too many authentication failures|Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED|no matching host key type found/;

interface ManagedEndpoints {
  readonly httpBaseUrl: string;
  readonly wsBaseUrl: string;
  readonly descriptorUrl: string;
}

function normalizeUrlWithSchemes(raw: string, schemes: readonly [string, string]): URL | undefined {
  if (raw.includes("\\") || raw.includes("?") || raw.includes("#") || /[\s\p{Cc}]/u.test(raw)) {
    return undefined;
  }
  const schemeSplit = raw.indexOf("://");
  if (schemeSplit <= 0) return undefined;
  const address = raw.slice(schemeSplit + 3);
  if (!address || address.startsWith("/") || address.split("/")[0]?.includes("@")) {
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (
    (url.protocol !== schemes[0] && url.protocol !== schemes[1]) ||
    !url.hostname ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    return undefined;
  }
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/`;
  return url;
}

function normalizePeerBaseUrl(raw: string): ManagedEndpoints | undefined {
  const httpUrl = normalizeUrlWithSchemes(raw, ["http:", "https:"]);
  if (httpUrl === undefined) return undefined;
  const httpBaseUrl = httpUrl.toString();
  const wsUrl = new URL(httpBaseUrl);
  wsUrl.protocol = httpUrl.protocol === "https:" ? "wss:" : "ws:";
  return {
    httpBaseUrl,
    wsBaseUrl: wsUrl.toString(),
    descriptorUrl: new URL(".well-known/t3/environment", httpBaseUrl).toString(),
  };
}

function endpointsMatch(
  saved: { readonly httpBaseUrl: string; readonly wsBaseUrl: string },
  managed: ManagedEndpoints,
): boolean {
  const savedHttp = normalizeUrlWithSchemes(saved.httpBaseUrl, ["http:", "https:"]);
  const savedWs = normalizeUrlWithSchemes(saved.wsBaseUrl, ["ws:", "wss:"]);
  return savedHttp?.toString() === managed.httpBaseUrl && savedWs?.toString() === managed.wsBaseUrl;
}

export class DesktopEnrollment extends Context.Service<
  DesktopEnrollment,
  {
    readonly enrollPeer: (
      plan: DesktopEnrollmentPlan,
      peer: DesktopEnrollmentPeer,
    ) => Effect.Effect<
      "enrolled" | "unchanged" | "skipped",
      DesktopEnrollmentConfigError | DesktopEnrollmentPeerError
    >;
    readonly enrollPlan: (
      plan: DesktopEnrollmentPlan,
    ) => Effect.Effect<ReadonlyArray<DesktopEnrollmentPeerResult>, DesktopEnrollmentPlanError>;
  }
>()("t3/desktop/DesktopEnrollment") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const runner = yield* ProcessRunner.ProcessRunner;

  const fingerprint = Effect.fn("DesktopEnrollment.fingerprint")(function* (token: string) {
    return Hex.encode(yield* digest.digest(Digest.sha256, new TextEncoder().encode(token)));
  });

  // Only a failed connection setup is skippable. A remote command failure, a trust
  // error, or a disconnect after login must not look like an offline machine.
  const runOwner = Effect.fn("DesktopEnrollment.runOwner")(function* (
    route: string,
    program: string,
    args: ReadonlyArray<string>,
  ) {
    const options = { timeout: "30 seconds", maxOutputBytes: 1024 * 1024 } as const;
    if (!route) return yield* runner.run({ ...options, command: program, args });
    return yield* runner.run({
      ...options,
      command: "ssh",
      args: [
        "-n",
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=5",
        "--",
        route,
        formatRemoteShellCommand(program, args),
      ],
      env: { LC_ALL: "C" },
    });
  });

  const existingConnection = Effect.fn("DesktopEnrollment.existingConnection")(function* (
    base: string,
    receipt: string,
    connectionId: string,
    sessions: ReadonlyArray<typeof Session.Type>,
    subject: string,
  ) {
    const file = path.join(base, "desktop-connection-catalog.json");
    if (!(yield* fs.exists(file))) return;
    const catalog = yield* decodeCatalog(yield* fs.readFileString(file));
    const profile = catalog.profiles.find((p) => p.connectionId === connectionId);
    if (!profile?.httpBaseUrl || !profile.wsBaseUrl) return;
    const endpoints = { httpBaseUrl: profile.httpBaseUrl, wsBaseUrl: profile.wsBaseUrl };
    // A missing receipt or stale credential does not invalidate the user's route.
    const saved = yield* Effect.result(fs.readFileString(receipt));
    if (Result.isFailure(saved)) return { endpoints };
    const [session, hash] = saved.success.trim().split(" ");
    const renewBefore = (yield* Clock.currentTimeMillis) + RENEW_WINDOW_MS;
    if (
      !sessions.some(
        (s) =>
          s.sessionId === session && s.subject === subject && Date.parse(s.expiresAt) > renewBefore,
      )
    ) {
      return { endpoints };
    }
    const credential = catalog.credentials.find((c) => c.connectionId === connectionId)?.credential;
    const decoded = yield* Effect.result(decodeToken(credential));
    if (Result.isSuccess(decoded) && (yield* fingerprint(decoded.success.token)) === hash) {
      return { endpoints, token: decoded.success.token };
    }
    return { endpoints };
  });

  const writeReceipt = Effect.fn("DesktopEnrollment.writeReceipt")(function* (
    receipts: string,
    receipt: string,
    issued: typeof Issued.Type,
  ) {
    yield* fs.makeDirectory(receipts, { recursive: true, mode: 0o700 });
    const tmp = path.join(yield* fs.makeTempDirectoryScoped({ directory: receipts }), "session");
    const hash = yield* fingerprint(issued.token);
    yield* fs.writeFileString(tmp, `${issued.sessionId} ${hash}\n`, { flag: "wx", mode: 0o600 });
    yield* fs.rename(tmp, receipt);
  });

  const enrollPeer = Effect.fn("DesktopEnrollment.enrollPeer")(function* (
    { baseDir, desktop, localHost }: DesktopEnrollmentPlan,
    peer: DesktopEnrollmentPeer,
  ) {
    if (!/^[\w.-]+$/.test(peer.host) || peer.host === "." || peer.host === "..") {
      return yield* new DesktopEnrollmentConfigError({ reason: "invalid-host" });
    }
    const peerEndpoints: Array<ManagedEndpoints> = [];
    for (const rawUrl of peer.urls) {
      const normalized = normalizePeerBaseUrl(rawUrl);
      if (normalized === undefined) {
        return yield* new DesktopEnrollmentConfigError({ reason: "invalid-peer-url" });
      }
      peerEndpoints.push(normalized);
    }

    const local = peer.host === localHost;
    let route = "";
    const identityPath = path.join(baseDir, "userdata/environment-id");
    let environmentId = local
      ? yield* fs.readFileString(identityPath).pipe(
          Effect.map((content) => content.trim()),
          Effect.mapError(
            (cause) =>
              new DesktopEnrollmentPeerError({
                host: peer.host,
                stage: "environment-probe",
                cause,
              }),
          ),
        )
      : "";
    let offline = !local && peer.routes.length > 0;
    for (const candidate of local ? [] : peer.routes) {
      if (!candidate) {
        return yield* new DesktopEnrollmentConfigError({ reason: "missing-ssh-route" });
      }
      const probe = yield* runOwner(candidate, "cat", [identityPath]).pipe(
        Effect.mapError(
          (cause) =>
            new DesktopEnrollmentPeerError({
              host: peer.host,
              stage: "environment-probe",
              cause,
            }),
        ),
      );
      if (probe.code === 0 && probe.stdout.trim()) {
        route = candidate;
        environmentId = probe.stdout.trim();
        break;
      }
      if (probe.code !== 255 || !transport.test(probe.stderr) || trust.test(probe.stderr)) {
        offline = false;
      }
    }
    if (!environmentId) {
      if (!offline) {
        return yield* new DesktopEnrollmentPeerError({
          host: peer.host,
          stage: "environment-probe",
        });
      }
      return "skipped" as const;
    }

    const runAuth = Effect.fn("DesktopEnrollment.runAuth")(function* (...args: Array<string>) {
      const result = yield* runOwner(route, peer.cli, [
        "auth",
        "session",
        ...args,
        "--base-dir",
        baseDir,
      ]).pipe(
        Effect.mapError(
          (cause) =>
            new DesktopEnrollmentPeerError({
              host: peer.host,
              stage: "session-command",
              cause,
            }),
        ),
      );
      if (result.code !== 0) {
        return yield* new DesktopEnrollmentPeerError({
          host: peer.host,
          stage: "session-command",
        });
      }
      return result.stdout;
    });

    const subject = `canicode:desktop:${localHost}`;
    const connectionId = `bearer:${environmentId}`;
    const receipts = path.join(baseDir, "desktop-enrollment");
    const receipt = path.join(receipts, `${peer.host}.session`);
    const sessions = yield* runAuth("list", "--json").pipe(
      Effect.flatMap((stdout) =>
        decodeSessions(stdout).pipe(
          Effect.mapError(
            (cause) =>
              new DesktopEnrollmentPeerError({
                host: peer.host,
                stage: "session-command",
                cause,
              }),
          ),
        ),
      ),
    );
    const current = yield* existingConnection(
      baseDir,
      receipt,
      connectionId,
      sessions,
      subject,
    ).pipe(
      Effect.mapError(
        (cause) =>
          new DesktopEnrollmentPeerError({
            host: peer.host,
            stage: "catalog-read",
            cause,
          }),
      ),
    );
    const managedIndex = peerEndpoints.findIndex(
      (endpoints) => current !== undefined && endpointsMatch(current.endpoints, endpoints),
    );
    const reusable = current?.token ? { token: current.token } : undefined;
    // Only upgrade a fallback we own. Probe configured peers, never a custom route.
    if (reusable && (local || managedIndex <= 0)) return "unchanged" as const;

    for (const endpoints of reusable ? peerEndpoints.slice(0, 1) : peerEndpoints) {
      const probe = yield* Effect.result(
        runner.run({
          command: "curl",
          args: [
            "-q",
            "--noproxy",
            "*",
            "--silent",
            "--fail",
            "--max-time",
            "5",
            "--",
            endpoints.descriptorUrl,
          ],
          timeout: "10 seconds",
          maxOutputBytes: 1024 * 1024,
        }),
      );
      if (Result.isFailure(probe) || probe.success.code !== 0) continue;
      const identity = yield* Effect.result(decodeIdentity(probe.success.stdout));
      if (Result.isFailure(identity) || identity.success.environmentId !== environmentId) continue;

      const issued =
        reusable ??
        (yield* runAuth(
          "issue",
          "--ttl",
          "30d",
          "--label",
          subject,
          "--subject",
          subject,
          "--json",
        ).pipe(
          Effect.flatMap((stdout) =>
            decodeIssued(stdout).pipe(
              Effect.mapError(
                (cause) =>
                  new DesktopEnrollmentPeerError({
                    host: peer.host,
                    stage: "session-command",
                    cause,
                  }),
              ),
            ),
          ),
        ));

      const custom = managedIndex < 0 ? current?.endpoints : undefined;
      const target = { connectionId, environmentId, label: identity.success.label };
      const catalog = {
        schemaVersion: 1,
        ...(custom && { credentialsOnly: true }),
        targets: [{ ...target, _tag: "BearerConnectionTarget" }],
        profiles: [
          {
            ...target,
            _tag: "BearerConnectionProfile",
            ...(custom ?? {
              httpBaseUrl: endpoints.httpBaseUrl,
              wsBaseUrl: endpoints.wsBaseUrl,
            }),
          },
        ],
        credentials: [
          {
            connectionId,
            credential: { _tag: "BearerConnectionCredential", token: issued.token },
          },
        ],
        remoteDpopTokens: [],
        disabledEnvironmentIds: [],
      };
      const stdin = yield* encodeCatalog(catalog).pipe(
        Effect.mapError(
          (cause) =>
            new DesktopEnrollmentPeerError({
              host: peer.host,
              stage: "connection-import",
              cause,
            }),
        ),
      );
      const imported = yield* Effect.result(
        runner.run({
          command: desktop,
          args: ["--import-connections", "-", "--base-dir", baseDir],
          stdin,
        }),
      );
      if (Result.isFailure(imported) || imported.success.code !== 0) {
        if ("sessionId" in issued) {
          yield* Effect.result(runAuth("revoke", issued.sessionId));
        }
        return yield* new DesktopEnrollmentPeerError({
          host: peer.host,
          stage: "connection-import",
          ...(Result.isFailure(imported) ? { cause: imported.failure } : {}),
        });
      }
      if ("sessionId" in issued) {
        yield* writeReceipt(receipts, receipt, issued).pipe(
          Effect.mapError(
            (cause) =>
              new DesktopEnrollmentPeerError({
                host: peer.host,
                stage: "receipt-write",
                cause,
              }),
          ),
        );
      }
      return "enrolled" as const;
    }
    if (!reusable) {
      return yield* new DesktopEnrollmentPeerError({
        host: peer.host,
        stage: "descriptor-probe",
      });
    }
    return "unchanged" as const;
  }, Effect.scoped);

  const enrollPlan = Effect.fn("DesktopEnrollment.enrollPlan")(function* (
    plan: DesktopEnrollmentPlan,
  ) {
    const results: Array<DesktopEnrollmentPeerResult> = [];
    const failedHosts: Array<string> = [];
    for (const peer of plan.peers) {
      // Child output and schema errors can contain credentials.
      const outcome = yield* Effect.result(enrollPeer(plan, peer));
      if (Result.isFailure(outcome)) {
        results.push({ host: peer.host, status: "failed" });
        failedHosts.push(peer.host);
      } else {
        results.push({ host: peer.host, status: outcome.success });
      }
    }
    if (failedHosts.length > 0) {
      return yield* new DesktopEnrollmentPlanError({ failedHosts, results });
    }
    return results;
  });

  return DesktopEnrollment.of({
    enrollPeer,
    enrollPlan,
  });
});

export const layer = Layer.effect(DesktopEnrollment, make);

import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";
import * as CliError from "effect/cli/CliError";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";

import * as ProcessRunner from "../processRunner.ts";

const Peer = Schema.Struct({
  host: Schema.String,
  routes: Schema.Array(Schema.String),
  urls: Schema.Array(Schema.String),
  cli: Schema.String,
});
const Config = Schema.Struct({
  localHost: Schema.String,
  baseDir: Schema.String,
  desktop: Schema.String,
  peers: Schema.Array(Peer),
});
const Session = Schema.Struct({ sessionId: Schema.String, subject: Schema.String, expiresAt: Schema.String });
const Issued = Schema.Struct({ sessionId: Schema.String, token: Schema.NonEmptyString });
const Identity = Schema.Struct({ environmentId: Schema.String, label: Schema.NonEmptyString });
const Catalog = Schema.Struct({
  credentials: Schema.Array(Schema.Struct({ connectionId: Schema.String, credential: Schema.Unknown })),
  profiles: Schema.Array(Schema.Struct({
    connectionId: Schema.String,
    httpBaseUrl: Schema.optionalKey(Schema.String),
    wsBaseUrl: Schema.optionalKey(Schema.String),
  })),
});
const decodeConfig = Schema.decodeEffect(Schema.fromJsonString(Config));
const decodeSessions = Schema.decodeEffect(Schema.fromJsonString(Schema.Array(Session)));
const decodeIssued = Schema.decodeEffect(Schema.fromJsonString(Issued));
const decodeIdentity = Schema.decodeEffect(Schema.fromJsonString(Identity));
// Older Tauri builds stored the renderer's JSON as a string literal.
const decodeCatalog = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Union([Catalog, Schema.fromJsonString(Catalog)])),
);
const decodeToken = Schema.decodeUnknownEffect(Schema.Struct({ token: Schema.NonEmptyString }));
const encodeCatalog = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const fingerprint = Effect.fn("Desktop.fingerprint")(function* (token: string) {
  const crypto = yield* Digest.Digest;
  return Hex.encode(yield* crypto.digest(Digest.sha256, new TextEncoder().encode(token)));
});
const quote = (arg: string) => `'${arg.replaceAll("'", "'\\''")}'`;
const transport = /(?:^|[\r\n])ssh: (?:connect to host .+ port \d+: (?:Connection timed out|Operation timed out|No route to host|Network is unreachable|Connection refused|Connection reset)|Could not resolve hostname [^:]+: .+)(?:$|[\r\n])/;
const trust = /Permission denied|Authentication failed|Too many authentication failures|Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED|no matching host key type found/;

// Only a failed connection setup is skippable. A remote command failure, a trust
// error, or a disconnect after login must not look like an offline machine.
const owner = Effect.fn("Desktop.owner")(function* (route: string, program: string, args: string[]) {
  const runner = yield* ProcessRunner.ProcessRunner;
  const options = { timeout: "30 seconds", maxOutputBytes: 1024 * 1024 } as const;
  if (!route) return yield* runner.run({ ...options, command: program, args });
  return yield* runner.run({
    ...options,
    command: "ssh",
    args: ["-n", "-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "--", route,
      [program, ...args].map(quote).join(" ")],
    env: { LC_ALL: "C" },
  });
});

const existingConnection = Effect.fn("Desktop.existingConnection")(function* (
  base: string, receipt: string, connectionId: string, sessions: readonly (typeof Session.Type)[], subject: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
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
  const renewBefore = (yield* Clock.currentTimeMillis) + 7 * 86400_000;
  if (!sessions.some((s) => s.sessionId === session && s.subject === subject && Date.parse(s.expiresAt) > renewBefore)) return { endpoints };
  const credential = catalog.credentials.find((c) => c.connectionId === connectionId)?.credential;
  const decoded = yield* Effect.result(decodeToken(credential));
  if (Result.isSuccess(decoded) && (yield* fingerprint(decoded.success.token)) === hash) {
    return { endpoints, token: decoded.success.token };
  }
  return { endpoints };
});

function managedEndpoints(url: string) {
  return { httpBaseUrl: `${url}/`, wsBaseUrl: `${url.replace(/^http/, "ws")}/` };
}

const connect = Effect.fn("Desktop.connect")(function* ({ baseDir, desktop, localHost }: typeof Config.Type, peer: typeof Peer.Type) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner.ProcessRunner;
  if (!/^[\w.-]+$/.test(peer.host) || peer.host === "." || peer.host === "..") {
    return yield* new CliError.UserError({ cause: "Invalid host" });
  }
  const local = peer.host === localHost;
  let route = "";
  const identityPath = path.join(baseDir, "userdata/environment-id");
  let environmentId = local ? (yield* fs.readFileString(identityPath)).trim() : "";
  let offline = !local && peer.routes.length > 0;
  for (const candidate of local ? [] : peer.routes) {
    if (!candidate) return yield* new CliError.UserError({ cause: "Missing SSH route" });
    const probe = yield* owner(candidate, "cat", [identityPath]);
    if (probe.code === 0 && probe.stdout.trim()) {
      route = candidate;
      environmentId = probe.stdout.trim();
      break;
    }
    if (probe.code !== 255 || !transport.test(probe.stderr) || trust.test(probe.stderr)) offline = false;
  }
  if (!environmentId) {
    if (!offline) return yield* new CliError.UserError({ cause: "Environment probe failed" });
    yield* Console.error(`Canicode desktop: skipping unreachable peer ${peer.host}`);
    return;
  }
  const auth = Effect.fn("Desktop.auth")(function* (...args: string[]) {
    const result = yield* owner(route, peer.cli, ["auth", "session", ...args, "--base-dir", baseDir]);
    if (result.code !== 0) return yield* new CliError.UserError({ cause: "Session command failed" });
    return result.stdout;
  });
  const subject = `canicode:desktop:${localHost}`;
  const connectionId = `bearer:${environmentId}`;
  const receipts = path.join(baseDir, "desktop-enrollment");
  const receipt = path.join(receipts, `${peer.host}.session`);
  const sessions = yield* decodeSessions(yield* auth("list", "--json"));
  const current = yield* existingConnection(baseDir, receipt, connectionId, sessions, subject);
  const managedIndex = peer.urls.findIndex((url) => {
    const endpoints = managedEndpoints(url);
    return current?.endpoints.httpBaseUrl === endpoints.httpBaseUrl && current.endpoints.wsBaseUrl === endpoints.wsBaseUrl;
  });
  const reusable = current?.token ? { token: current.token } : undefined;
  // Only upgrade a fallback we own. Probe configured peers, never a custom route.
  if (reusable && (local || managedIndex <= 0)) return;
  for (const url of reusable ? peer.urls.slice(0, 1) : peer.urls) {
    const probe = yield* Effect.result(runner.run({
      command: "curl",
      args: ["-q", "--noproxy", "*", "--silent", "--fail", "--max-time", "5", "--", `${url}/.well-known/t3/environment`],
      timeout: "10 seconds", maxOutputBytes: 1024 * 1024,
    }));
    if (Result.isFailure(probe) || probe.success.code !== 0) continue;
    const identity = yield* Effect.result(decodeIdentity(probe.success.stdout));
    if (Result.isFailure(identity) || identity.success.environmentId !== environmentId) continue;
    const issued = reusable ?? (yield* decodeIssued(
      yield* auth("issue", "--ttl", "30d", "--label", subject, "--subject", subject, "--json"),
    ));
    const custom = managedIndex < 0 ? current?.endpoints : undefined;
    const target = { connectionId, environmentId, label: identity.success.label };
    const catalog = {
      schemaVersion: 1,
      ...(custom && { credentialsOnly: true }),
      targets: [{ ...target, _tag: "BearerConnectionTarget" }],
      profiles: [{ ...target, _tag: "BearerConnectionProfile", ...(custom ?? managedEndpoints(url)) }],
      credentials: [{ connectionId, credential: { _tag: "BearerConnectionCredential", token: issued.token } }],
      remoteDpopTokens: [], disabledEnvironmentIds: [],
    };
    const imported = yield* Effect.result(runner.run({
      command: desktop, args: ["--import-connections", "-", "--base-dir", baseDir],
      stdin: yield* encodeCatalog(catalog),
    }));
    if (Result.isFailure(imported) || imported.success.code !== 0) {
      if ("sessionId" in issued) yield* auth("revoke", issued.sessionId);
      return yield* new CliError.UserError({ cause: "Connection import failed" });
    }
    if ("sessionId" in issued) {
      yield* fs.makeDirectory(receipts, { recursive: true, mode: 0o700 });
      const tmp = path.join(yield* fs.makeTempDirectoryScoped({ directory: receipts }), "session");
      yield* fs.writeFileString(tmp, `${issued.sessionId} ${yield* fingerprint(issued.token)}\n`, { flag: "wx", mode: 0o600 });
      yield* fs.rename(tmp, receipt);
    }
    return;
  }
  if (!reusable) return yield* new CliError.UserError({ cause: "No reachable matching environment" });
}, Effect.scoped);

const connectCommand = Command.make("connect", { config: Flag.String("config") }).pipe(
  Command.withDescription("Enroll or renew desktop peers from a JSON configuration."),
  Command.withHandler(Effect.fn("Desktop.enroll")(function* ({ config }) {
    const fs = yield* FileSystem.FileSystem;
    const plan = yield* fs.readFileString(config).pipe(
      Effect.flatMap(decodeConfig),
      Effect.mapError(() => new CliError.UserError({ cause: "Invalid desktop enrollment plan" })),
    );
    const failed: string[] = [];
    for (const peer of plan.peers) {
      // Child output and schema errors can contain credentials.
      if (Result.isFailure(yield* Effect.result(connect(plan, peer)))) {
        yield* Console.error(`Canicode desktop: could not refresh ${peer.host}`);
        failed.push(peer.host);
      }
    }
    if (failed.length) return yield* new CliError.UserError({ cause: `Could not refresh desktop peers: ${failed.join(", ")}` });
  }, Effect.provide(ProcessRunner.layer))),
);

export const desktopCommand = Command.make("desktop").pipe(Command.withSubcommands([connectCommand]));

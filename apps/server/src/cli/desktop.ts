import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";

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
const decodeConfig = Schema.decodeUnknownSync(Config);
const decodeSessions = Schema.decodeUnknownSync(Schema.Array(Session));
const decodeIssued = Schema.decodeUnknownSync(Issued);
const decodeIdentity = Schema.decodeUnknownSync(Identity);
const decodeCatalog = Schema.decodeUnknownSync(Catalog);
const decodeToken = Schema.decodeUnknownSync(Schema.Struct({ token: Schema.NonEmptyString }));
const fingerprint = (token: string) => NodeCrypto.createHash("sha256").update(token).digest("hex");
const quote = (arg: string) => `'${arg.replaceAll("'", "'\\''")}'`;
const transport = /(?:^|[\r\n])ssh: (?:connect to host .+ port \d+: (?:Connection timed out|Operation timed out|No route to host|Network is unreachable|Connection refused|Connection reset)|Could not resolve hostname [^:]+: .+)(?:$|[\r\n])/;
const trust = /Permission denied|Authentication failed|Too many authentication failures|Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED|no matching host key type found/;

// Only a failed connection setup is skippable. A remote command failure, a trust
// error, or a disconnect after login must not look like an offline machine.
function owner(route: string, program: string, args: string[]) {
  const options = { encoding: "utf8", input: "", timeout: 30_000 } as const;
  if (!route) return NodeChildProcess.spawnSync(program, args, options);
  return NodeChildProcess.spawnSync("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "--", route,
    [program, ...args].map(quote).join(" ")], { ...options, env: { ...process.env, LC_ALL: "C" } });
}

function existingConnection(base: string, receipt: string, connectionId: string, sessions: readonly (typeof Session.Type)[], subject: string) {
  let catalog: typeof Catalog.Type;
  try {
    const path = NodePath.join(base, "desktop-connection-catalog.json");
    const stored: unknown = JSON.parse(NodeFS.readFileSync(path, "utf8"));
    // Older Tauri builds stored the renderer's JSON as a string literal.
    catalog = decodeCatalog(typeof stored === "string" ? JSON.parse(stored) : stored);
  } catch {
    return;
  }
  const profile = catalog.profiles.find((p) => p.connectionId === connectionId);
  if (!profile?.httpBaseUrl || !profile.wsBaseUrl) return;
  const endpoints = { httpBaseUrl: profile.httpBaseUrl, wsBaseUrl: profile.wsBaseUrl };
  try {
    const [session, hash] = NodeFS.readFileSync(receipt, "utf8").trim().split(" ");
    const renewBefore = Date.now() + 7 * 86400_000;
    if (!sessions.some((s) => s.sessionId === session && s.subject === subject && Date.parse(s.expiresAt) > renewBefore)) return { endpoints };
    const credential = catalog.credentials.find((c) => c.connectionId === connectionId)?.credential;
    const { token } = decodeToken(credential);
    if (fingerprint(token) === hash) return { endpoints, token };
  } catch {
    // A missing receipt or stale credential does not invalidate the user's route.
  }
  return { endpoints };
}

function managedEndpoints(url: string) {
  return { httpBaseUrl: `${url}/`, wsBaseUrl: `${url.replace(/^http/, "ws")}/` };
}

function connect({ baseDir, desktop, localHost }: typeof Config.Type, peer: typeof Peer.Type) {
  if (!/^[\w.-]+$/.test(peer.host) || peer.host === "." || peer.host === "..") throw new Error("Invalid host");
  const local = peer.host === localHost;
  let route = "";
  const identityPath = NodePath.join(baseDir, "userdata/environment-id");
  let environmentId = local ? NodeFS.readFileSync(identityPath, "utf8").trim() : "";
  let offline = !local && peer.routes.length > 0;
  for (const candidate of local ? [] : peer.routes) {
    if (!candidate) throw new Error("Missing SSH route");
    const probe = owner(candidate, "cat", [identityPath]);
    if (probe.status === 0 && probe.stdout.trim()) {
      route = candidate;
      environmentId = probe.stdout.trim();
      break;
    }
    if (probe.status !== 255 || !transport.test(probe.stderr) || trust.test(probe.stderr)) offline = false;
  }
  if (!environmentId) {
    if (!offline) throw new Error("Environment probe failed");
    console.error(`Canicode desktop: skipping unreachable peer ${peer.host}`);
    return;
  }
  const auth = (...args: string[]) => {
    const result = owner(route, peer.cli, ["auth", "session", ...args, "--base-dir", baseDir]);
    if (result.status !== 0) throw new Error("Session command failed");
    return result.stdout;
  };
  const subject = `canicode:desktop:${localHost}`;
  const connectionId = `bearer:${environmentId}`;
  const receipts = NodePath.join(baseDir, "desktop-enrollment");
  const receipt = NodePath.join(receipts, `${peer.host}.session`);
  const sessions = decodeSessions(JSON.parse(auth("list", "--json")));
  const current = existingConnection(baseDir, receipt, connectionId, sessions, subject);
  const managedIndex = peer.urls.findIndex((url) => {
    const endpoints = managedEndpoints(url);
    return current?.endpoints.httpBaseUrl === endpoints.httpBaseUrl && current.endpoints.wsBaseUrl === endpoints.wsBaseUrl;
  });
  const reusable = current?.token ? { token: current.token } : undefined;
  // Only upgrade a fallback we own. Probe configured peers, never a custom route.
  if (reusable && (local || managedIndex <= 0)) return;
  for (const url of reusable ? peer.urls.slice(0, 1) : peer.urls) {
    const probe = NodeChildProcess.spawnSync("curl", ["-q", "--noproxy", "*", "--silent", "--fail", "--max-time", "5", "--", `${url}/.well-known/t3/environment`], { encoding: "utf8" });
    if (probe.status !== 0) continue;
    let label: string;
    try {
      const identity = decodeIdentity(JSON.parse(probe.stdout));
      if (identity.environmentId !== environmentId) continue;
      label = identity.label;
    } catch {
      continue;
    }
    const issued = reusable ?? decodeIssued(JSON.parse(auth("issue", "--ttl", "30d", "--label", subject, "--subject", subject, "--json")));
    const endpoints = current && managedIndex < 0 ? current.endpoints : managedEndpoints(url);
    const target = { connectionId, environmentId, label };
    const catalog = {
      schemaVersion: 1,
      targets: [{ ...target, _tag: "BearerConnectionTarget" }],
      profiles: [{ ...target, _tag: "BearerConnectionProfile", ...endpoints }],
      credentials: [{ connectionId, credential: { _tag: "BearerConnectionCredential", token: issued.token } }],
      remoteDpopTokens: [], disabledEnvironmentIds: [],
    };
    const imported = NodeChildProcess.spawnSync(desktop, ["--import-connections", "-", "--base-dir", baseDir], { input: JSON.stringify(catalog), stdio: ["pipe", "ignore", "ignore"] });
    if (imported.status !== 0) {
      if ("sessionId" in issued) auth("revoke", issued.sessionId);
      throw new Error("Connection import failed");
    }
    if ("sessionId" in issued) {
      NodeFS.mkdirSync(receipts, { recursive: true, mode: 0o700 });
      const tmp = NodePath.join(receipts, `.${NodeCrypto.randomUUID()}`);
      try {
        NodeFS.writeFileSync(tmp, `${issued.sessionId} ${fingerprint(issued.token)}\n`, { flag: "wx", mode: 0o600 });
        NodeFS.renameSync(tmp, receipt);
      } finally {
        NodeFS.rmSync(tmp, { force: true });
      }
    }
    return;
  }
  if (!reusable) throw new Error("No reachable matching environment");
}

const connectCommand = Command.make("connect", { config: Flag.String("config") }).pipe(
  Command.withDescription("Enroll or renew desktop peers from a JSON configuration."),
  Command.withHandler(({ config }) => Effect.try({
    try: () => {
      const plan = decodeConfig(JSON.parse(NodeFS.readFileSync(config, "utf8")));
      const failed: string[] = [];
      for (const peer of plan.peers) {
        try {
          connect(plan, peer);
        } catch {
          // Child output and schema errors can contain credentials.
          console.error(`Canicode desktop: could not refresh ${peer.host}`);
          failed.push(peer.host);
        }
      }
      if (failed.length) throw new Error(`Could not refresh desktop peers: ${failed.join(", ")}`);
    },
    catch: (cause) => cause instanceof Error ? cause : new Error("Invalid desktop enrollment plan"),
  })),
);

export const desktopCommand = Command.make("desktop").pipe(Command.withSubcommands([connectCommand]));

import * as Schema from "effect/Schema";

const strings = Schema.Array(Schema.String);
const optionalString = Schema.optional(Schema.NullOr(Schema.String));

export const envelope = Schema.Union([
  Schema.Struct({ id: Schema.String, ok: Schema.Literal(true), result: Schema.Unknown }),
  Schema.Struct({
    id: Schema.String,
    ok: Schema.Literal(false),
    error: Schema.Struct({ code: Schema.String, message: Schema.String }),
  }),
  Schema.Struct({ event: Schema.String, payload: Schema.Unknown }),
]);

export type NativeEvent = Extract<typeof envelope.Type, { event: string }>;

export const health = Schema.Struct({
  version: Schema.String,
  actors: strings,
  wgInterfaces: strings,
  sqliteVacuum: Schema.optional(Schema.Boolean),
  sqliteHardDeleteThread: Schema.optional(Schema.Boolean),
  sqliteScrubSearch: Schema.optional(Schema.Boolean),
});
export const coreDecision = Schema.Struct({
  decision: Schema.Literals(["allow", "rewrite", "deny", "block", "ack", "follow_up", "error"]),
  code: Schema.String,
  result: Schema.Unknown,
  implementation: Schema.Literals(["declarative", "stdio_rpc", "builtin"]),
});
export const wireEndpoint = Schema.Struct({
  sessionId: Schema.String,
  baseUrl: Schema.String,
  token: Schema.String,
  version: Schema.String,
  config: Schema.String,
});
const wireUsage = Schema.Struct({
  inputTokens: Schema.NullOr(Schema.Int),
  outputTokens: Schema.NullOr(Schema.Int),
  cachedReadTokens: Schema.NullOr(Schema.Int),
  cachedWriteTokens: Schema.NullOr(Schema.Int),
  thoughtTokens: Schema.NullOr(Schema.Int),
});
export const wireTurn = Schema.Struct({
  failure: Schema.NullOr(Schema.String),
  effectiveEffort: Schema.NullOr(Schema.String),
  visualHeuristic: Schema.NullOr(Schema.String),
  usage: Schema.NullOr(wireUsage),
  requests: Schema.Array(Schema.Struct({ requestId: Schema.NonEmptyString, usage: wireUsage })),
});
export const sqliteHardDeleteThread = Schema.Struct({
  removed: Schema.Int,
  invalidOwnership: Schema.Boolean,
  searchNeedsScrub: Schema.optional(Schema.Boolean),
});
export const sqliteScrubSearch = Schema.Struct({
  done: Schema.Boolean,
  startedRound: Schema.Boolean,
});
export const verifyPeerUrl = Schema.Struct({
  allowed: Schema.Boolean,
  transport: Schema.Literals(["https", "loopback", "wireguard", "rejected"]),
  interface: optionalString,
  resolvedIp: optionalString,
  diagnostic: Schema.String,
});
export const wgPeerProxy = Schema.Struct({
  proxyUrl: Schema.String,
  proxyToken: Schema.String,
});
export const wgStatus = Schema.Struct({
  interfaces: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      addresses: strings,
      peers: Schema.Array(Schema.Struct({ publicKey: Schema.String, allowedIps: strings })),
    }),
  ),
  recommendedBindIp: optionalString,
});
export const wgPairingInfo = Schema.Struct({
  url: Schema.String,
  deepLink: Schema.String,
  qrAscii: Schema.String,
  bindIp: Schema.String,
  interface: optionalString,
});
export const ptySpawn = Schema.Struct({
  sessionId: Schema.String,
  pid: Schema.Int,
  device: optionalString,
});
export const ptyWrite = Schema.Struct({ written: Schema.Int });
export const ptyResize = Schema.Struct({ resized: Schema.Boolean });
export const ptySignal = Schema.Struct({ signaled: Schema.Boolean });
export const ptyClose = Schema.Struct({ closed: Schema.Boolean });
export const processSnapshot = Schema.Struct({
  disabled: Schema.Boolean,
  processes: Schema.Array(
    Schema.Struct({
      pid: Schema.Int,
      ppid: Schema.Int,
      name: Schema.String,
      command: Schema.String,
      cpuPercent: Schema.Number,
      residentBytes: Schema.Number,
      virtualBytes: Schema.Number,
    }),
  ),
});
export const workspaceList = Schema.Struct({
  entries: Schema.Array(Schema.Struct({ path: Schema.String, isDir: Schema.Boolean })),
});
export const workspaceSearch = Schema.Struct({
  matches: Schema.Array(
    Schema.Struct({ path: Schema.String, line: Schema.Int, text: Schema.String }),
  ),
});
export const workspaceWatch = Schema.Struct({ watchId: Schema.String, watching: Schema.Boolean });
export const workspaceUnwatch = Schema.Struct({
  watchId: Schema.String,
  unwatched: Schema.Boolean,
});
export const workspaceGitStatus = Schema.Struct({
  branch: optionalString,
  headOid: optionalString,
  isBare: Schema.Boolean,
  dirtyCount: Schema.Int,
  worktrees: strings,
});
export const peerMeshStatus = Schema.Struct({
  peerId: Schema.String,
  listenAddrs: strings,
  allowlist: strings,
  error: Schema.optional(Schema.String),
});

export const peerMeshPingInput = Schema.Struct({
  peerId: Schema.String,
  address: Schema.String,
  nonce: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
});

export const peerMeshPing = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(true),
    peerId: Schema.String,
    rttMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    peerStatus: Schema.String,
  }),
  Schema.Struct({
    ok: Schema.Literal(false),
    peerId: Schema.String,
    error: Schema.String,
  }),
]);

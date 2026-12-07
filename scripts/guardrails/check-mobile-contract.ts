// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - A standalone CI check with no workspace dependencies.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as NodeURL from "node:url";

const baselineCommit = "c0eed7328db2609e5a535be704e90638aef1c111";
const tag = "v0.1.14";
const baselineDigest = "c989e8b345ce216285fb64d2ff61e5801ff25446fc3d3153b190cc8b37454fbb";
const defaultRoot = NodeURL.fileURLToPath(new URL("../..", import.meta.url));
const snapshotPath = "packages/contracts/contract-snapshot.v0.1.14.json";
const terminalMethods = ["Open", "Attach", "Observe", "Write", "Resize", "Clear", "Close"];
const rpcNames = [
  "WsServerGetConfigRpc",
  "WsSubscribeServerConfigRpc",
  "WsSubscribeTerminalMetadataRpc",
  ...terminalMethods.map((method) => `WsTerminal${method}Rpc`),
];
const methodKeys = [
  "serverGetConfig",
  "subscribeServerConfig",
  "subscribeTerminalMetadata",
  ...terminalMethods.map((method) => `terminal${method}`),
];
const terminalEvents = [
  "TerminalAttachSnapshotEvent",
  "TerminalEvent",
  "TerminalStartedEvent",
  "TerminalEventBaseSchema",
  "TerminalMetadataSnapshotEvent",
  "TerminalMetadataUpsertEvent",
  "TerminalMetadataRemoveEvent",
  ...["Output", "Exited", "Closed", "Error", "Cleared", "Restarted", "Activity"].map(
    (event) => `Terminal${event}Event`,
  ),
];
const declarations = {
  "settings.ts": ["ServerSettings"],
  "server.ts": [
    "ServerConfig",
    "ServerObservability",
    "OtlpEndpointSource",
    "CompactServerConfig",
    "ServerConfigStreamEvent",
    "ServerConfigStreamSnapshotEvent",
    "ServerConfigStreamCompactSnapshotEvent",
    "ServerConfigStreamKeybindingsUpdatedEvent",
    "ServerConfigStreamProviderStatusesEvent",
    "ServerConfigStreamProviderStatusDeltasEvent",
    "ServerConfigStreamSettingsUpdatedEvent",
    "ServerConfigStreamEnvironmentThemesUpdatedEvent",
    "ServerConfigStreamUsageLimitSourcesUpdatedEvent",
    "ServerConfigStreamHostPressureUpdatedEvent",
    "ServerConfigKeybindingsUpdatedPayload",
    "ServerConfigProviderStatusesPayload",
    "ServerConfigProviderStatusDeltasPayload",
    "ServerConfigSettingsUpdatedPayload",
    "ServerConfigEnvironmentThemesUpdatedPayload",
    "ServerConfigUsageLimitSourcesUpdatedPayload",
  ],
  "resourceTelemetry.ts": ["HostPressure", "HostPressureAgent"],
  "environment.ts": [
    "ExecutionEnvironmentDescriptor",
    "ExecutionEnvironmentCapabilities",
    "ExecutionEnvironmentPlatform",
    "ExecutionEnvironmentPlatformOs",
    "ExecutionEnvironmentPlatformArch",
    "ServerInstallation",
    "ServerSelfUpdateCapability",
  ],
  "environmentHttp.ts": ["OptionalBearerHeaders", "OptionalDpopProofHeaders"],
  "auth.ts": [
    "ServerAuthDescriptor",
    "ServerAuthPolicy",
    "ServerAuthBootstrapMethod",
    "ServerAuthSessionMethod",
    "AuthTokenExchangeRequest",
    "AuthAccessTokenResult",
    "AuthTokenExchangeGrantType",
    "AuthAccessTokenType",
    "AuthEnvironmentBootstrapTokenType",
    "AuthClientMetadataDeviceType",
    "AuthCreatePairingCredentialInput",
    "AuthPairingCredentialResult",
    "AuthMcpClientAccess",
    "AuthWebSocketTicketParams",
    "AuthWebSocketTicketUse",
    "AuthWebSocketTicketResult",
  ],
  "relay.ts": [
    "RelayDpopAccessTokenRequest",
    "RelayDpopAccessTokenResponse",
    "RelayDpopProofRequestHeaders",
    "RelayDpopRequestHeaders",
    "RelayDpopTokenExchangeGrantType",
    "RelayJwtSubjectTokenType",
    "RelayAccessTokenType",
    "RelayPublicClientId",
  ],
  "terminal.ts": [
    ...terminalMethods.map((method) => `Terminal${method}Input`),
    "TerminalEnvSchema",
    "TerminalEnvKeySchema",
    "TerminalEnvValueSchema",
    "TerminalSummary",
    "TerminalMetadataStreamEvent",
    "TerminalSessionSnapshot",
    "TerminalSessionStatus",
    "TerminalAttachStreamEvent",
    "TerminalSessionInput",
    "TerminalThreadInput",
    "TerminalColsSchema",
    "TerminalRowsSchema",
    "TerminalIdSchema",
    ...terminalEvents,
  ],
};

type Shape = string | number | boolean | { [key: string]: Shape } | Shape[];
type Read = (path: string) => string;
type Group = { open: string; items: Token[] };
type Token = string | Group;

// Read only the Effect schema forms we pin. Never execute source from the checkout or tag.
function tokens(source: string): string[] {
  return Array.from(
    source.matchAll(
      /\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`|[\w$]+|\.\.\.|\S/g,
    ),
    ([token]) => token,
  ).filter((token) => !token.startsWith("//") && !token.startsWith("/*"));
}
const closers: Record<string, string> = { "(": ")", "[": "]", "{": "}" };
function group(input: string[], at: number, stop: string): Group {
  const items: Token[] = [];
  for (let i = at; i < input.length; i++) {
    const token = input[i]!;
    if (token === stop) return { open: String(i), items };
    if (Object.hasOwn(closers, token)) {
      const nested = group(input, i + 1, closers[token]!);
      i = Number(nested.open);
      items.push({ open: token, items: nested.items });
    } else {
      items.push(token);
    }
  }
  throw new Error(`unterminated expression (expected ${stop})`);
}
function isGroup(value: Token | undefined, open?: string): value is Group {
  return typeof value === "object" && (open === undefined || value.open === open);
}
function split(items: Token[]): Token[][] {
  const parts: Token[][] = [];
  let part: Token[] = [];
  for (const token of items) {
    if (token === ",") {
      if (part.length) parts.push(part);
      part = [];
    } else part.push(token);
  }
  if (part.length) parts.push(part);
  return parts;
}
function literal(token: string): string {
  if (token.startsWith('"')) return JSON.parse(token.replace(/\\x([\da-f]{2})/gi, "\\u00$1"));
  if (token.startsWith("'")) return token.slice(1, -1).replace(/\\(['\\])/g, "$1");
  return token;
}
function compact(items: Token[]): string {
  const out: string[] = [];
  for (let i = 0; i < items.length; i++) {
    const token = items[i]!;
    if (token === "." && items[i + 1] === "annotate" && isGroup(items[i + 2], "(")) {
      i += 2;
      continue;
    }
    if (token === "," && i === items.length - 1) continue;
    if (isGroup(token)) out.push(`${token.open}${compact(token.items)}${closers[token.open]}`);
    else if (/^\d[\d_]*$/.test(token)) out.push(token.replaceAll("_", ""));
    else if (/^["']/.test(token)) out.push(JSON.stringify(literal(token)));
    else out.push(token);
  }
  // Whitespace between identifiers is significant; formatting elsewhere is not.
  return out.reduce(
    (result, token) =>
      `${result}${/[\w$]$/.test(result) && /^[\w$]/.test(token) ? " " : ""}${token}`,
    "",
  );
}

class Source {
  input: string[];
  constructor(source: string) {
    this.input = tokens(source);
  }
  find(sequence: string[], from = 0): number {
    return this.input.findIndex(
      (_, i) => i >= from && sequence.every((token, offset) => this.input[i + offset] === token),
    );
  }
  declaration(name: string): Token[] {
    const at = this.find(["const", name, "="]);
    if (at < 0) throw new Error(`missing declaration ${name}`);
    return group(this.input, at + 3, ";").items;
  }
  endpoint(name: string): Shape {
    const at = this.input.findIndex(
      (token, i) =>
        token === "HttpApiEndpoint" &&
        this.input[i + 1] === "." &&
        this.input[i + 3] === "(" &&
        literal(this.input[i + 4] ?? "") === name,
    );
    if (at < 0) throw new Error(`missing HTTP endpoint ${name}`);
    const [_, path, wiring] = split(group(this.input, at + 4, ")").items);
    return {
      method: this.input[at + 2]!.toUpperCase(),
      path: literal(compact(path!)),
      wiring: this.shape(wiring!),
    };
  }
  fields(items: Token[]): Record<string, Shape> {
    const result: Record<string, Shape> = Object.create(null);
    for (const [key, colon, ...value] of split(items)) {
      if (key === "..." && typeof colon === "string") {
        const spread = this.shape(this.declaration(colon));
        if (typeof spread !== "object" || Array.isArray(spread) || !("fields" in spread)) {
          throw new Error(`unsupported field spread ${colon}`);
        }
        Object.assign(result, spread.fields);
      } else {
        if (typeof key !== "string" || colon !== ":")
          throw new Error(`unsupported field ${compact([key!, colon!])}`);
        result[literal(key)] = this.schema(value);
      }
    }
    return result;
  }
  shape(items: Token[]): Shape {
    const [a, dot, member, args] = items;
    if (isGroup(a, "{")) return { fields: this.fields(a.items) };
    if (a === "Schema" && dot === "." && isGroup(args, "(")) {
      const inner = split(args.items)[0] ?? [];
      if ((member === "optional" || member === "optionalKey") && items.length === 4) {
        return { presence: member, schema: this.shape(inner) };
      }
      let shape: { [key: string]: Shape } | undefined;
      if (member === "Struct" && isGroup(inner[0], "{")) {
        shape = { fields: this.fields(inner[0].items) };
      } else if ((member === "Union" || member === "Literals") && isGroup(inner[0], "[")) {
        shape = { [member]: split(inner[0].items).map((part) => this.shape(part)) };
      }
      if (shape !== undefined) {
        const suffix = compact(items.slice(4));
        return suffix ? { ...shape, suffix } : shape;
      }
    }
    const text = compact(
      items.filter(
        (token, i) => !(i >= items.length - 2 && items.at(-2) === "as" && items.at(-1) === "const"),
      ),
    );
    return /^\d+$/.test(text) ? Number(text) : text;
  }
  schema(items: Token[]): Shape {
    // The presence of a decoding default is a wire property; its local value is not.
    for (let i = 0; i + 2 < items.length; i++) {
      const args = items[i + 2];
      if (items[i] !== "." || items[i + 1] !== "pipe" || !isGroup(args, "(")) continue;
      const transforms = split(args.items);
      const kept = transforms.filter(
        (part) => !/^Schema\.withDecodingDefault(?:Key)?\(/.test(compact(part)),
      );
      if (kept.length === transforms.length) continue;
      const tail: Token[] = kept.length
        ? [
            ".",
            "pipe",
            {
              open: "(",
              items: kept.flatMap((part, index) => (index ? [",", ...part] : part)),
            },
          ]
        : [];
      return {
        presence: "decodingDefault",
        schema: this.shape([...items.slice(0, i), ...tail, ...items.slice(i + 3)]),
      };
    }
    const shape = this.shape(items);
    if (typeof shape === "object" && !Array.isArray(shape) && "presence" in shape) return shape;
    return { presence: "required", schema: shape };
  }
}

function effectVersions(yaml: string, lock: string | undefined) {
  const entry = (section: string) => {
    const body = yaml.match(
      new RegExp(`^${section}:[ \\t]*(?:#.*)?\\r?\\n((?:[ \\t].*\\n?|\\r?\\n|#.*\\n?)*)`, "m"),
    )?.[1];
    const versions = [
      ...(body ?? "").matchAll(
        /^  (?:effect|'effect'|"effect"):\s*["']?([^\s"'#]+)["']?[ \t]*(?:#.*)?$/gm,
      ),
    ];
    if (versions.length !== 1)
      throw new Error(`pnpm-workspace.yaml: expected one effect entry in ${section}`);
    return versions[0]![1]!;
  };
  const catalog = entry("catalog");
  const override = entry("overrides");
  if (lock !== undefined) {
    let found = false;
    for (const [, importers] of lock.matchAll(
      /^importers:[ \t]*\r?\n((?:^[ \t][^\r\n]*\r?\n|^\r?\n)*)/gm,
    )) {
      for (const [effect] of importers!.matchAll(
        /^      (?:effect|'effect'|"effect"):[^\n]*(?:\n^ {8}[^\n]*)*/gm,
      )) {
        found = true;
        const version = effect.match(/^ {8}version: ["']?([^(\s"']+)/m)?.[1];
        if (version !== "4.2.0") {
          throw new Error(
            `pnpm-lock.yaml: expected effect importer version 4.2.0, got ${version ?? "missing"}`,
          );
        }
      }
    }
    if (!found) throw new Error("pnpm-lock.yaml: no effect resolutions in importers");
  }
  return { catalog, override: override === "catalog:" ? catalog : override };
}

function capture(read: Read, lock?: string): Shape {
  const contract = (file: string) => new Source(read(`packages/contracts/src/${file}`));
  const schemas: Record<string, Shape> = {};
  for (const [file, names] of Object.entries(declarations)) {
    const source = contract(file);
    for (const name of names) schemas[name] = source.shape(source.declaration(name));
  }
  const rpc = contract("rpc.ts");
  const map = rpc.shape(rpc.declaration("WS_METHODS")) as {
    fields: Record<string, { schema: Shape }>;
  };
  const groupArgs = rpc.declaration("WsRpcGroup")[3];
  if (!isGroup(groupArgs, "(")) throw new Error("missing WsRpcGroup binding");
  const registered = split(groupArgs.items).map(compact);
  const methods: Record<string, Shape> = {};
  for (const [index, name] of rpcNames.entries()) {
    if (!registered.includes(name)) throw new Error(`WsRpcGroup no longer registers ${name}`);
    const key = methodKeys[index]!;
    const [ctor, dot, make, args] = rpc.declaration(name);
    if (ctor !== "Rpc" || dot !== "." || make !== "make" || !isGroup(args, "(")) {
      throw new Error(`missing Rpc.make binding for ${name}`);
    }
    const [method, wiring] = split(args.items);
    const wireName = map.fields[key]?.schema;
    if (compact(method!) !== `WS_METHODS.${key}` || typeof wireName !== "string") {
      throw new Error(`missing RPC method binding ${key}`);
    }
    if (!isGroup(wiring?.[0], "{")) throw new Error(`missing RPC wiring for ${name}`);
    const fields = rpc.fields(wiring[0].items);
    const stream = fields.stream;
    const streamValue =
      typeof stream === "object" && !Array.isArray(stream) ? stream.schema : undefined;
    if (stream !== undefined && streamValue !== "true" && streamValue !== "false") {
      throw new Error(`invalid stream flag for ${name}`);
    }
    delete fields.stream;
    methods[name] = {
      method: literal(wireName),
      stream: streamValue === "true",
      wiring: { fields },
    };
  }
  const environment = contract("environmentHttp.ts");
  const pair = new Source(read("apps/web/src/routes/pair.tsx"));
  const pairArgs = pair.declaration("Route");
  if (pairArgs[0] !== "createFileRoute" || !isGroup(pairArgs[1], "("))
    throw new Error("missing pairing route");
  const remote = new Source(read("packages/shared/src/remote.ts"));
  const pairingToken = literal(compact(remote.declaration("PAIRING_TOKEN_PARAM")));
  const setToken = remote.declaration("setPairingTokenOnUrl").find((item) => isGroup(item, "{"));
  if (
    !isGroup(setToken, "{") ||
    !compact(setToken.items).includes(
      "next.hash=new URLSearchParams([[PAIRING_TOKEN_PARAM,credential]]).toString()",
    )
  )
    throw new Error("pairing token is not written to the fragment");
  const ws = new Source(read("apps/server/src/ws.ts"));
  const wsRoute = ws.input.findIndex(
    (token, i) =>
      token === "HttpRouter" &&
      ws.input[i + 1] === "." &&
      ws.input[i + 2] === "add" &&
      ws.input[i + 3] === "(" &&
      literal(ws.input[i + 4] ?? "") === "GET" &&
      ws.input[i + 5] === "," &&
      literal(ws.input[i + 6] ?? "") === "/ws",
  );
  if (wsRoute < 0) throw new Error("missing /ws GET route");
  const jsonFraming = ws.find(
    ["Layer", ".", "provideMerge", "(", "RpcSerialization", ".", "layerJson", ")"],
    wsRoute + 4,
  );
  if (jsonFraming < 0 || jsonFraming >= Number(group(ws.input, wsRoute + 4, ")").open)) {
    throw new Error("missing JSON RPC framing for /ws");
  }
  const transport = contract("environment.ts");
  const terminal = contract("terminal.ts");
  const protocol = Object.fromEntries(
    [
      "ORCHESTRATION_PROTOCOL_VERSION",
      "ORCHESTRATION_PROTOCOL_VERSION_TEXT",
      "ORCHESTRATION_PROTOCOL_QUERY_PARAM",
      "ORCHESTRATION_PROTOCOL_HEADER",
    ].map((name) => [name, transport.shape(transport.declaration(name))]),
  );
  const constants = Object.fromEntries(
    [
      "TERMINAL_BRACKETED_PASTE_START",
      "TERMINAL_BRACKETED_PASTE_END",
      "TERMINAL_WRITE_MAX_LENGTH",
    ].map((name) => [name, terminal.shape(terminal.declaration(name))]),
  );
  return {
    baselineCommit,
    tag,
    effectVersion: effectVersions(read("pnpm-workspace.yaml"), lock),
    protocol,
    constants,
    methods,
    endpoints: {
      pair: literal(compact(pairArgs[1].items)),
      pairingFragment: `#${pairingToken}`,
      descriptor: environment.endpoint("descriptor"),
      websocket: "/ws",
      websocketFraming: "json",
      websocketTicketFor: environment.endpoint("webSocketTicketFor"),
      pairingCredential: environment.endpoint("pairingCredential"),
      token: environment.endpoint("token"),
      relayDpopToken: contract("relay.ts").endpoint("exchangeDpopAccessToken"),
    },
    schemas,
  };
}

type Direction = "request" | "response";

function isRequestSchema(at: string): boolean {
  return /^contract\.schemas\.(?:OptionalBearerHeaders|Terminal(?:Session|Thread|Open|Attach|Observe|Write|Resize|Clear|Close)Input|Auth(?:TokenExchangeRequest|CreatePairingCredentialInput|WebSocketTicketParams)|RelayDpopAccessTokenRequest)$/.test(
    at,
  );
}

function compare(
  expected: Shape,
  actual: Shape | undefined,
  at: string,
  direction: Direction = "response",
): string[] {
  if (isRequestSchema(at) || /\.(?:payload|params|headers)$/.test(at)) direction = "request";
  if (expected === actual) return [];
  if (Array.isArray(expected) && Array.isArray(actual)) {
    const closedResponse =
      at === "contract.schemas.TerminalSessionStatus.Literals" ||
      /^contract\.schemas\.(?:ServerConfigStreamEvent|TerminalAttachStreamEvent|TerminalEvent|TerminalMetadataStreamEvent)\.Union$/.test(
        at,
      );
    const missing = expected.flatMap((member) =>
      actual.some((candidate) => compare(member, candidate, at, direction).length === 0)
        ? []
        : [`${at}: missing variant ${JSON.stringify(member)}`],
    );
    if (!closedResponse) return missing;
    return missing.concat(
      actual.flatMap((member) =>
        expected.some((candidate) => compare(candidate, member, at, direction).length === 0)
          ? []
          : [`${at}: added variant ${JSON.stringify(member)}`],
      ),
    );
  }
  if (
    typeof expected === "object" &&
    !Array.isArray(expected) &&
    typeof actual === "object" &&
    !Array.isArray(actual)
  ) {
    const failures = Object.entries(expected).flatMap(([key, value]) => {
      if (key === "presence" && value === "optionalKey" && actual[key] === "optional") return [];
      return compare(value, actual[key], `${at}.${key}`, direction);
    });
    if (direction === "request") {
      if ("fields" in expected && !("suffix" in expected) && "suffix" in actual) {
        failures.push(`${at}: added a struct-level constraint`);
      }
      if (at.endsWith(".fields")) {
        for (const [field, shape] of Object.entries(actual)) {
          if (
            !Object.hasOwn(expected, field) &&
            typeof shape === "object" &&
            !Array.isArray(shape) &&
            shape.presence === "required"
          ) {
            failures.push(`${at}.${field}: added required request field`);
          }
        }
      }
    }
    return failures;
  }
  return [
    `${at}: expected ${JSON.stringify(expected)}, got ${actual === undefined ? "missing" : JSON.stringify(actual)}`,
  ];
}

try {
  const { values } = NodeUtil.parseArgs({
    options: {
      root: { type: "string", default: defaultRoot },
      snapshot: { type: "string" },
      "capture-baseline": { type: "boolean" },
    },
  });
  const root = values.root!;
  if (values["capture-baseline"]) {
    const read = (path: string) =>
      NodeChildProcess.execFileSync("git", ["show", `${baselineCommit}:${path}`], {
        cwd: root,
        encoding: "utf8",
        maxBuffer: 8 * 1024 * 1024,
      });
    const hasLock = NodeChildProcess.execFileSync(
      "git",
      ["ls-tree", baselineCommit, "--", "pnpm-lock.yaml"],
      {
        cwd: root,
        encoding: "utf8",
      },
    );
    const captured = capture(read, hasLock ? read("pnpm-lock.yaml") : undefined);
    console.log(JSON.stringify(captured, null, 2));
  } else {
    const snapshotText = NodeFS.readFileSync(
      values.snapshot ?? NodePath.join(root, snapshotPath),
      "utf8",
    );
    const snapshot = JSON.parse(snapshotText) as Shape;
    const digest = NodeCrypto.createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
    if (digest !== baselineDigest) throw new Error("invalid or incomplete v0.1.14 snapshot");
    const read = (path: string) => NodeFS.readFileSync(NodePath.join(root, path), "utf8");
    const current = capture(
      read,
      NodeFS.existsSync(NodePath.join(root, "pnpm-lock.yaml")) ? read("pnpm-lock.yaml") : undefined,
    );
    const failures = compare(snapshot, current, "contract");
    if (failures.length) throw new Error(failures.join("\n"));
    console.log(`mobile-contract: PASS (${tag}, Effect 4.2.0)`);
  }
} catch (error) {
  console.error(`mobile-contract: FAIL: ${error instanceof Error ? error.message : error}`);
  process.exitCode = 1;
}

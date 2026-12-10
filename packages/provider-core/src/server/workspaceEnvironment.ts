// @effect-diagnostics nodeBuiltinImport:off -- Native stat gives nanosecond file identities; open flags and flock inspect the Git promotion barrier without mutating it.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as NodeZlib from "node:zlib";
import * as NodePerfHooks from "node:perf_hooks";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  OPERATOR_REQUEST_CREATE_AUTHORIZATION_ENV,
  OPERATOR_REQUEST_CREATE_ENDPOINT_ENV,
} from "./mcpSession.ts";

const usesWindowsPaths = NodePath.sep === "\\";

export type WorkspaceEnvironmentDelta = Readonly<Record<string, string | null>>;

type WorkspaceLocation = { readonly cwd: string; readonly baselineGeneration: string };
type WorkspaceRc = WorkspaceLocation & { readonly rcPath: string };
type Ready = WorkspaceRc & {
  readonly status: "ready";
  readonly source: "approved-local" | "borrowed-provider";
  readonly providerRoot?: string;
  readonly generation: string;
  readonly delta: WorkspaceEnvironmentDelta;
  readonly resolvedAtMs: number;
};

export type WorkspaceEnvironmentResolution =
  | (WorkspaceLocation & { readonly status: "absent" })
  | (WorkspaceRc & { readonly status: "not-allowed" })
  | (WorkspaceRc & { readonly status: "denied" })
  | (WorkspaceLocation & {
      readonly status: "error";
      readonly rcPath?: string;
      readonly reason: string;
    })
  | Ready;

type Unready = Exclude<WorkspaceEnvironmentResolution, Ready>;

const reasons = {
  probe: "Workspace environment probe failed",
  fallback: "Workspace environment used a stale nix-direnv fallback",
  profile: "Workspace environment has a stale or missing nix-direnv profile",
  promotion: "Workspace environment promotion is active",
  changed: "Workspace environment changed during resolution",
  borrow: "Workspace environment borrowing could not be verified",
  paths: "Provider environment references mutable provider paths",
} as const;

function failure(
  location: WorkspaceLocation,
  reason: keyof typeof reasons,
  rcPath?: string,
): Unready {
  return {
    status: "error",
    cwd: location.cwd,
    baselineGeneration: location.baselineGeneration,
    ...(rcPath === undefined ? {} : { rcPath }),
    reason: reasons[reason],
  };
}

export function redactWorkspaceEnvironmentDiagnostic(resolution: WorkspaceEnvironmentResolution) {
  const { status, cwd } = resolution;
  const location = {
    status,
    cwd,
    ...("rcPath" in resolution ? { rcPath: resolution.rcPath } : {}),
  };
  if (status === "ready")
    return { ...location, source: resolution.source, generation: resolution.generation };
  if (status === "error") {
    const reason =
      Object.values(reasons).find((safe) => safe === resolution.reason) ?? reasons.probe;
    return { ...location, reason };
  }
  return location;
}

function isBridgeVariable(name: string) {
  const key = name.toUpperCase();
  return (
    key.startsWith("T3_ACP_MCP_") ||
    key === "T3CODE_THREAD_ID" ||
    key === "CANICODE_HOME" ||
    key === OPERATOR_REQUEST_CREATE_ENDPOINT_ENV ||
    key === OPERATOR_REQUEST_CREATE_AUTHORIZATION_ENV ||
    key === "T3_ANTIGRAVITY_TRUSTED_POOL_PROXY_URL"
  );
}

function isShellControl(name: string) {
  const key = name.toUpperCase();
  return key.startsWith("DIRENV_") || key === "BASH_ENV" || key === "ENV";
}

function isBaselineControl(name: string) {
  const key = name.toUpperCase();
  return (
    isShellControl(key) ||
    isBridgeVariable(key) ||
    key === "IN_NIX_SHELL" ||
    key === "NIX_DIRENV_DID_FALLBACK" ||
    key === "PROJECT_DEV_SHELL_ACTIVE"
  );
}

type EnvironmentLayer = Readonly<Record<string, string | null | undefined>>;

function applyLayer(
  env: NodeJS.ProcessEnv,
  layer: EnvironmentLayer | undefined,
  isWindows: boolean,
  skip?: (name: string) => boolean,
) {
  if (!layer) return;
  for (const [name, value] of Object.entries(layer)) {
    if (skip?.(name)) continue;
    if (isWindows) {
      const upper = name.toUpperCase();
      for (const key of Object.keys(env)) {
        if (key !== name && key.toUpperCase() === upper) delete env[key];
      }
    }
    if (value == null) delete env[name];
    else
      Object.defineProperty(env, name, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
  }
}

export function buildCleanDirenvProbeBaseline(
  host: Readonly<NodeJS.ProcessEnv>,
  selectionVars?: Readonly<Record<string, string>>,
): NodeJS.ProcessEnv {
  const env = { ...host };
  for (const name of Object.keys(env))
    if (name.toUpperCase() !== "DIRENV_CONFIG" && isBaselineControl(name)) delete env[name];
  // Cargo's build directory, wrapper and incremental setting are ordinary inherited values.
  applyLayer(env, selectionVars, usesWindowsPaths, isBaselineControl);
  return env;
}

type ConsumerBase = {
  readonly baseEnv: Readonly<NodeJS.ProcessEnv>;
  readonly isWindows?: boolean;
  readonly canicodeHome?: string | undefined;
};
type WorkspaceConsumer = ConsumerBase &
  (
    | {
        readonly kind: "provider";
        readonly delta?: WorkspaceEnvironmentDelta;
        readonly instanceEnv?: EnvironmentLayer;
        readonly bridgeEnv?: EnvironmentLayer;
      }
    | {
        readonly kind: "acp-terminal";
        readonly delta?: WorkspaceEnvironmentDelta;
        readonly sessionEnv?: EnvironmentLayer;
        readonly requestEnv?: EnvironmentLayer;
      }
    | {
        readonly kind: "workspace-mcp";
        readonly workspace: Ready;
        readonly credentialScope: string;
        readonly credentialEnv?: EnvironmentLayer;
      }
    | {
        readonly kind: "pty";
        readonly workspace?: Ready;
        readonly login: boolean;
        readonly hookFreeBorrowedPty?: boolean;
      }
  );

type ConsumerEnv = { readonly env: NodeJS.ProcessEnv };
type WorkspaceMcpEnv = ConsumerEnv & {
  readonly bindingKey: {
    readonly workspaceCwd: string;
    readonly envGeneration: string;
    readonly credentialScope: string;
  };
};

export function composeWorkspaceConsumerEnv(
  input: Extract<WorkspaceConsumer, { kind: "workspace-mcp" }>,
): WorkspaceMcpEnv;
export function composeWorkspaceConsumerEnv(
  input: Exclude<WorkspaceConsumer, { kind: "workspace-mcp" }>,
): ConsumerEnv;
export function composeWorkspaceConsumerEnv(
  input: WorkspaceConsumer,
): ConsumerEnv | WorkspaceMcpEnv {
  const windows = input.isWindows ?? usesWindowsPaths;
  if (
    input.kind === "pty" &&
    input.workspace?.source === "borrowed-provider" &&
    input.login &&
    !input.hookFreeBorrowedPty
  ) {
    throw new Error("Borrowed workspace environments require a hook-free PTY");
  }
  const env = buildCleanDirenvProbeBaseline(input.baseEnv);
  for (const name of Object.keys(env)) if (name.toUpperCase() === "DIRENV_CONFIG") delete env[name];
  // Borrowing and consumers do not inherit direnv's load bookkeeping or shell startup hooks.
  const skip = (name: string) => isShellControl(name) || isBridgeVariable(name);
  switch (input.kind) {
    case "provider":
      applyLayer(env, input.delta, windows, skip);
      applyLayer(env, input.instanceEnv, windows, skip);
      applyLayer(env, input.bridgeEnv, windows, isShellControl);
      break;
    case "acp-terminal":
      applyLayer(env, input.sessionEnv, windows, skip);
      applyLayer(env, input.delta, windows, skip);
      applyLayer(env, input.requestEnv, windows, skip);
      break;
    case "workspace-mcp":
      applyLayer(env, input.workspace.delta, windows, skip);
      applyLayer(env, input.credentialEnv, windows, skip);
      break;
    case "pty":
      applyLayer(env, input.workspace?.delta, windows, skip);
      break;
  }
  if (input.canicodeHome !== undefined) {
    applyLayer(env, { CANICODE_HOME: input.canicodeHome }, windows);
  }
  if (input.kind === "workspace-mcp") {
    return {
      env,
      bindingKey: {
        workspaceCwd: input.workspace.cwd,
        envGeneration: input.workspace.generation,
        credentialScope: input.credentialScope,
      },
    };
  }
  return { env };
}

export interface WorkspaceEnvironmentRequest {
  readonly cwd: string;
  /** Change when the host baseline changes so existing cache entries cannot be reused. */
  readonly baselineGeneration: string;
  readonly selectionVars?: Readonly<Record<string, string>>;
}

export interface WorkspaceEnvironmentBorrowRequest extends WorkspaceEnvironmentRequest {
  readonly providerRoot: string;
  readonly extraEnvInputs?: readonly string[];
  /** Only explicitly named uppercase *_ROOT variables or NH_FLAKE may be rebound. */
  readonly rootVars?: readonly string[];
}

export interface WorkspaceEnvironmentResolver {
  readonly resolve: (
    request: WorkspaceEnvironmentRequest,
  ) => Promise<WorkspaceEnvironmentResolution>;
  readonly resolveWithVerifiedBorrow: (
    request: WorkspaceEnvironmentBorrowRequest,
  ) => Promise<WorkspaceEnvironmentResolution>;
  readonly invalidate: (cwd: string) => Promise<void>;
}

export interface WorkspaceEnvironmentResolverOptions {
  readonly hostEnvironment?: Readonly<NodeJS.ProcessEnv>;
  readonly runDirenv?: (
    args: readonly ["status", "--json"] | readonly ["export", "json"],
    options: { readonly cwd: string; readonly env: Readonly<NodeJS.ProcessEnv> },
  ) => Promise<string>;
  readonly promotionActive?: (cwd: string) => Promise<boolean>;
}

const run = NodeUtil.promisify(NodeChildProcess.execFile);
const commandLimits = { timeout: 10_000, maxBuffer: 8 * 1024 * 1024 };
const conventionalInputs = [".envrc", "flake.nix", "flake.lock"];
const maxCacheEntries = 128;

function isMissing(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

async function optional<A>(read: Promise<A>): Promise<A | undefined> {
  try {
    return await read;
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}

function inside(root: string, path: string) {
  const tail = NodePath.relative(root, path);
  return !NodePath.isAbsolute(tail) && tail !== ".." && !tail.startsWith(`..${NodePath.sep}`);
}

async function canonicalizePath(raw: string): Promise<string | undefined> {
  const direct = await optional(NodeFSP.realpath(raw));
  if (direct !== undefined) return direct;
  const { root } = NodePath.parse(raw);
  const parts = raw.slice(root.length).split(usesWindowsPaths ? /[\\/]+/ : NodePath.sep);
  let acc = root;
  for (const part of parts) {
    if (!part || part === ".") continue;
    const candidate = acc
      ? acc.endsWith(NodePath.sep) || (usesWindowsPaths && acc.endsWith("/"))
        ? `${acc}${part}`
        : `${acc}${NodePath.sep}${part}`
      : part;
    const real = await optional(NodeFSP.realpath(candidate));
    if (real !== undefined) {
      acc = real;
      continue;
    }
    const statEntry = await optional(NodeFSP.lstat(candidate));
    if (statEntry?.isSymbolicLink()) return undefined;
    acc = NodePath.resolve(acc || root || NodePath.sep, part);
  }
  return acc || root || NodePath.sep;
}

function isNixProfile(root: string, path: string) {
  return (
    NodePath.dirname(path) === NodePath.join(root, ".direnv") &&
    /^(?:flake|nix)-profile-.*\.rc$/.test(NodePath.basename(path))
  );
}

function isGeneratedDirenvPath(root: string, path: string) {
  const cache = NodePath.join(root, ".direnv");
  return (
    (NodePath.dirname(path) === cache && /^(?:flake|nix)-profile-/.test(NodePath.basename(path))) ||
    inside(NodePath.join(cache, "flake-inputs"), path) ||
    inside(NodePath.join(cache, "bin"), path)
  );
}

async function direnvReceiptRoots(
  env: Readonly<NodeJS.ProcessEnv>,
  cwd: string,
): Promise<readonly string[]> {
  const dataHome = env.XDG_DATA_HOME
    ? NodePath.resolve(cwd, env.XDG_DATA_HOME)
    : env.HOME
      ? NodePath.join(NodePath.resolve(cwd, env.HOME), ".local", "share")
      : "";
  if (!dataHome) return [];
  const raw = [
    NodePath.join(dataHome, "direnv", "allow"),
    NodePath.join(dataHome, "direnv", "deny"),
  ];
  const canonical = await Promise.all(raw.map((dir) => optional(NodeFSP.realpath(dir))));
  return [...new Set([...raw, ...canonical.filter((dir): dir is string => Boolean(dir))])];
}

async function linksToWorktree(dotGit: string, gitDir: string) {
  if (!(await NodeFSP.lstat(dotGit)).isFile()) return false;
  const [pointer, backlink] = await Promise.all([
    NodeFSP.readFile(dotGit, "utf8"),
    NodeFSP.readFile(NodePath.join(gitDir, "gitdir"), "utf8"),
  ]);
  return (
    pointer.startsWith("gitdir: ") &&
    (await NodeFSP.realpath(
      NodePath.resolve(NodePath.dirname(dotGit), pointer.slice(8).replace(/\r?\n$/, "")),
    )) === gitDir &&
    (await NodeFSP.realpath(NodePath.resolve(gitDir, backlink.replace(/\r?\n$/, "")))) === dotGit
  );
}

async function gitDirectory(cwd: string, host: Readonly<NodeJS.ProcessEnv>, common = false) {
  const env = Object.fromEntries(
    Object.entries(host).filter(([name]) => !name.toUpperCase().startsWith("GIT_")),
  );
  const { stdout } = await run(
    "git",
    ["rev-parse", "--path-format=absolute", common ? "--git-common-dir" : "--git-dir"],
    { cwd, env, ...commandLimits },
  );
  return NodeFSP.realpath(stdout.replace(/\r?\n$/, ""));
}

async function promotionActive(cwd: string, host: Readonly<NodeJS.ProcessEnv>) {
  for (let dir = cwd; ; dir = NodePath.dirname(dir)) {
    if (await optional(NodeFSP.lstat(NodePath.join(dir, ".git")))) break;
    if (NodePath.dirname(dir) === dir) return false;
  }
  const gitDir = await gitDirectory(cwd, host);
  const marker = NodePath.join(gitDir, "environment-promotion");
  const lock = NodePath.join(gitDir, "environment-preparation.lock");
  if (await optional(NodeFSP.lstat(marker))) return true;
  if (await optional(NodeFSP.lstat(lock))) {
    try {
      await run(
        "flock",
        ["--shared", "--nonblock", "--conflict-exit-code", "75", "--", lock, "true"],
        { cwd, env: host, ...commandLimits },
      );
    } catch (error) {
      if (typeof error === "object" && error !== null && "code" in error && error.code === 75)
        return true;
      throw error;
    }
  }
  return (await optional(NodeFSP.lstat(marker))) !== undefined;
}

function watchedPaths(rcPath: string, watches: readonly string[]) {
  const root = NodePath.dirname(rcPath);
  return [
    ...new Set([
      rcPath,
      ...conventionalInputs.map((file) => NodePath.join(root, file)),
      ...watches,
    ]),
  ];
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type FileStamp = {
  readonly identity: string;
  readonly modifiedSeconds: number;
  readonly modifiedNs: bigint;
  readonly changedMs: number;
};

async function stamp(path: string): Promise<FileStamp | null> {
  const link = await optional(NodeFSP.lstat(path, { bigint: true }));
  const target = link?.isSymbolicLink()
    ? await optional(NodeFSP.stat(path, { bigint: true }))
    : link;
  if (!target || !link) return null;
  const parts = [link, target].map((file) =>
    [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join(":"),
  );
  const modifiedNs = link.mtimeNs > target.mtimeNs ? link.mtimeNs : target.mtimeNs;
  return {
    identity: parts.join("/"),
    modifiedSeconds: Math.floor(Number(modifiedNs) / 1e9),
    modifiedNs,
    changedMs: Math.max(Number(link.ctimeNs), Number(target.ctimeNs)) / 1e6,
  };
}

async function snapshot(paths: readonly string[]) {
  return Promise.all(paths.map(async (path) => [path, await stamp(path)] as const));
}

type Snapshot = readonly (readonly [string, FileStamp | null])[];
function signature(files: Snapshot) {
  return JSON.stringify(files.map(([path, file]) => [path, file?.identity]));
}

function sourceSignature(rcPath: string, files: Snapshot) {
  const root = NodePath.dirname(rcPath);
  return signature(files.filter(([path]) => !isGeneratedDirenvPath(root, path)));
}

function isExportDelta(payload: unknown): payload is WorkspaceEnvironmentDelta {
  return (
    record(payload) &&
    Object.entries(payload).every(
      ([key, value]) =>
        key &&
        !/[=\0]/.test(key) &&
        (value === null || (typeof value === "string" && !value.includes("\0"))),
    )
  );
}

function decodedWatches(encoded: string) {
  const data: unknown = JSON.parse(
    NodeZlib.inflateSync(Buffer.from(encoded, "base64url"), {
      maxOutputLength: 1024 * 1024,
    }).toString("utf8"),
  );
  if (!Array.isArray(data) || data.length === 0 || data.length > 4096) throw new Error();
  return data.map((watch: unknown) => {
    if (
      !record(watch) ||
      typeof watch.path !== "string" ||
      !NodePath.isAbsolute(watch.path) ||
      typeof watch.exists !== "boolean" ||
      typeof watch.modtime !== "number" ||
      !Number.isSafeInteger(watch.modtime)
    )
      throw new Error();
    return { path: watch.path, exists: watch.exists, modtime: watch.modtime };
  });
}

async function matchingInputs(
  provider: string,
  cwd: string,
  inputs: readonly string[],
  allowBothMissing = false,
) {
  const fingerprint = NodeCrypto.createHash("sha256");
  for (const input of inputs) {
    if (NodePath.isAbsolute(input) || input.split(/[/\\]/).includes("..")) return undefined;
    const readInput = async (root: string) => {
      const file = NodePath.resolve(root, input);
      if (!inside(root, file) || file === root) throw new Error();
      const entry = await optional(NodeFSP.lstat(file));
      if (!entry) {
        if (allowBothMissing) return undefined;
        throw new Error();
      }
      if ((await NodeFSP.realpath(file)) !== file || !entry.isFile()) throw new Error();
      const before = await stamp(file);
      const handle = await NodeFSP.open(
        file,
        NodeFS.constants.O_RDONLY |
          (NodeFS.constants.O_NOFOLLOW ?? 0) |
          (NodeFS.constants.O_NONBLOCK ?? 0),
      );
      try {
        const metadata = await handle.stat({ bigint: true });
        if (!metadata.isFile()) throw new Error();
        const bytes = await handle.readFile();
        const current = await NodeFSP.lstat(file, { bigint: true });
        if (
          metadata.dev !== current.dev ||
          metadata.ino !== current.ino ||
          before?.identity !== (await stamp(file))?.identity ||
          (await NodeFSP.realpath(file)) !== file
        )
          throw new Error();
        return { bytes, identity: before?.identity };
      } finally {
        await handle.close();
      }
    };
    const [left, right] = await Promise.all([readInput(provider), readInput(cwd)]);
    if (!left && !right) {
      fingerprint.update(JSON.stringify([input, "absent"]));
      continue;
    }
    if (!left || !right || !left.bytes.equals(right.bytes)) return undefined;
    fingerprint
      .update(JSON.stringify([input, left.bytes.length, left.identity, right.identity]))
      .update(left.bytes);
  }
  return fingerprint.digest("hex");
}

interface ProbeContext extends WorkspaceLocation {
  readonly key: string;
  readonly host: Readonly<NodeJS.ProcessEnv>;
  readonly env: Readonly<NodeJS.ProcessEnv>;
  readonly unwind?: WorkspaceEnvironmentDelta;
  readonly selection: WorkspaceEnvironmentDelta;
}

type Observation =
  | Unready
  | (WorkspaceRc & {
      readonly status: "approved";
      readonly files: Snapshot;
      readonly signature: string;
    });

interface Slot {
  readonly id: string;
  epoch: number;
  signature?: string;
  sourceSignature?: string;
  watches: readonly string[];
  ready: Ready | undefined;
  flight: Promise<WorkspaceEnvironmentResolution> | undefined;
}

export function makeWorkspaceEnvironmentResolver(
  options: WorkspaceEnvironmentResolverOptions = {},
): WorkspaceEnvironmentResolver {
  const hostEnvironment = options.hostEnvironment ?? process.env;
  const direnv =
    options.runDirenv ??
    (async (args, opts) =>
      (
        await run("direnv", args, {
          ...opts,
          ...commandLimits,
          timeout: args[0] === "export" ? 120_000 : commandLimits.timeout,
        })
      ).stdout);
  const checkPromotion = options.promotionActive ?? promotionActive;
  const slots = new Map<string, { readonly cwd: string; readonly slot: Slot }>();

  const reverseDirenvDiff = (raw: string): WorkspaceEnvironmentDelta => {
    const parsed: unknown = JSON.parse(
      NodeZlib.inflateSync(Buffer.from(raw, "base64url")).toString("utf8"),
    );
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
    const { p, n } = parsed as { p?: unknown; n?: unknown };
    const prev = p ?? {};
    const next = n ?? {};
    if (
      typeof prev !== "object" ||
      prev === null ||
      Array.isArray(prev) ||
      typeof next !== "object" ||
      next === null ||
      Array.isArray(next)
    ) {
      throw new Error();
    }
    const unwind: Record<string, string | null> = {};
    for (const [name, value] of Object.entries(next)) {
      if (typeof value !== "string") throw new Error();
      if (!isBaselineControl(name) && name.toUpperCase() !== "PWD") {
        unwind[name] = null;
      }
    }
    for (const [name, value] of Object.entries(prev)) {
      if (typeof value !== "string") throw new Error();
      if (!isBaselineControl(name) && name.toUpperCase() !== "PWD") {
        unwind[name] = value;
      }
    }
    return unwind;
  };

  const baseline = () => {
    if (!hostEnvironment.DIRENV_DIFF)
      return { host: buildCleanDirenvProbeBaseline(hostEnvironment) };
    // Decode and reverse DIRENV_DIFF directly without discovering or executing hooks.
    const unwind = reverseDirenvDiff(hostEnvironment.DIRENV_DIFF);
    const host = buildCleanDirenvProbeBaseline(hostEnvironment);
    applyLayer(host, unwind, usesWindowsPaths);
    return { host, unwind };
  };

  const context = async (
    request: WorkspaceEnvironmentRequest,
    base?: Pick<ProbeContext, "host" | "unwind">,
  ): Promise<ProbeContext> => {
    const { baselineGeneration } = request;
    const { host, unwind } = base ?? baseline();
    const entries = Object.entries(request.selectionVars ?? {})
      .filter(([name]) => !isBaselineControl(name))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const selection = Object.fromEntries(entries);
    const cwd = await NodeFSP.realpath(request.cwd);
    return {
      cwd,
      baselineGeneration,
      selection,
      key: JSON.stringify([baselineGeneration, cwd, selection]),
      host,
      ...(unwind === undefined ? {} : { unwind }),
      env: entries.length === 0 ? host : buildCleanDirenvProbeBaseline(host, selection),
    };
  };

  const slotFor = (ctx: ProbeContext): Slot => {
    const existing = slots.get(ctx.key);
    const entry = existing ?? {
      cwd: ctx.cwd,
      slot: {
        id: NodeCrypto.randomUUID(),
        epoch: 0,
        watches: [],
        ready: undefined,
        flight: undefined,
      },
    };
    if (existing) slots.delete(ctx.key);
    slots.set(ctx.key, entry);
    if (slots.size > maxCacheEntries) {
      const oldest = slots.keys().next();
      if (!oldest.done) slots.delete(oldest.value);
    }
    return entry.slot;
  };

  const current = (ctx: ProbeContext, slot: Slot, epoch: number) =>
    slots.get(ctx.key)?.slot === slot && slot.epoch === epoch;

  const observe = async (ctx: ProbeContext, watches: readonly string[]): Promise<Observation> => {
    const { cwd, baselineGeneration } = ctx;
    let rcPath: string | undefined;
    try {
      const parsed: unknown = JSON.parse(await direnv(["status", "--json"], { cwd, env: ctx.env }));
      if (!record(parsed) || !record(parsed.state) || !("foundRC" in parsed.state))
        return failure(ctx, "probe");
      const found = parsed.state.foundRC;
      if (found === null) return { status: "absent", cwd, baselineGeneration };
      if (!record(found) || typeof found.path !== "string" || !NodePath.isAbsolute(found.path))
        return failure(ctx, "probe");
      rcPath = found.path;
      if (found.allowed === 2) return { status: "denied", cwd, rcPath, baselineGeneration };
      if ((found.allowed !== 0 && found.allowed !== 1) || parsed.state.loadedRC != null)
        return failure(ctx, "probe", rcPath);
      const files = found.allowed === 0 ? await snapshot(watchedPaths(rcPath, watches)) : undefined;
      if (
        (await checkPromotion(cwd, ctx.host)) ||
        (!inside(cwd, rcPath) && (await checkPromotion(NodePath.dirname(rcPath), ctx.host)))
      ) {
        return failure(ctx, "promotion", rcPath);
      }
      if (!files) return { status: "not-allowed", cwd, rcPath, baselineGeneration };
      if (!files[0]?.[1]) return failure(ctx, "changed", rcPath);
      return {
        status: "approved",
        cwd,
        rcPath,
        baselineGeneration,
        files,
        signature: signature(files),
      };
    } catch {
      return failure(ctx, "probe", rcPath);
    }
  };

  const refresh = async (ctx: ProbeContext, slot: Slot): Promise<Observation> => {
    for (;;) {
      const epoch = slot.epoch;
      const watches = slot.watches;
      const observation = await observe(ctx, watches);
      if (slots.get(ctx.key)?.slot !== slot) return failure(ctx, "changed");
      if (observation.status === "approved" && watches !== slot.watches) continue;
      const next =
        observation.status === "approved" ? observation.signature : JSON.stringify(observation);
      if (observation.status === "approved" && epoch !== slot.epoch && next !== slot.signature)
        continue;
      const inputs =
        observation.status === "approved" && next !== slot.signature
          ? sourceSignature(observation.rcPath, observation.files)
          : slot.sourceSignature;
      // Reload may rewrite an already watched profile during its own export.
      if (
        slot.flight &&
        inputs !== undefined &&
        inputs === slot.sourceSignature &&
        observation.status === "approved"
      )
        return observation;
      if (next !== slot.signature) {
        slot.epoch++;
        slot.signature = next;
        if (inputs === undefined || observation.status !== "approved") delete slot.sourceSignature;
        else slot.sourceSignature = inputs;
        slot.ready = undefined;
        slot.flight = undefined;
      }
      return observation;
    }
  };

  const probe = async (
    ctx: ProbeContext,
    slot: Slot,
    before: Extract<Observation, { status: "approved" }>,
  ): Promise<WorkspaceEnvironmentResolution> => {
    const epoch = slot.epoch;
    // Unknown watch paths have no pre-export snapshot. Compare their ctime to a
    // high-resolution wall clock, not the millisecond-rounded Date clock.
    const started = NodePerfHooks.performance.timeOrigin + NodePerfHooks.performance.now();
    let payload: unknown;
    try {
      payload = JSON.parse(await direnv(["export", "json"], { cwd: ctx.cwd, env: ctx.env }));
    } catch {
      /* Recheck trust even when export fails. */
    }
    const verify = async () => {
      const after = await refresh(ctx, slot);
      if (after.status !== "approved") return after;
      if (
        !current(ctx, slot, epoch) ||
        sourceSignature(before.rcPath, before.files) !== sourceSignature(after.rcPath, after.files)
      )
        return failure(ctx, "changed", before.rcPath);
      return undefined;
    };
    const revoked = await verify();
    if (revoked) return revoked;
    try {
      if (!isExportDelta(payload)) return failure(ctx, "probe", before.rcPath);
      if (payload.NIX_DIRENV_DID_FALLBACK) return failure(ctx, "fallback", before.rcPath);
      if (
        payload.DIRENV_FILE !== before.rcPath ||
        typeof payload.DIRENV_WATCHES !== "string" ||
        payload.DIRENV_REQUIRED
      )
        return failure(ctx, "probe", before.rcPath);
      const watched = decodedWatches(payload.DIRENV_WATCHES);
      if (!watched.some((watch) => watch.path === before.rcPath && watch.exists))
        return failure(ctx, "probe", before.rcPath);
      const root = NodePath.dirname(before.rcPath);
      const paths = watched.map(({ path }) => path);
      let profiles = paths.filter((path) => isNixProfile(root, path));
      if (profiles.length === 0) {
        const cache = NodePath.join(root, ".direnv");
        profiles = ((await optional(NodeFSP.readdir(cache))) ?? [])
          .map((name) => NodePath.join(cache, name))
          .filter((path) => isNixProfile(root, path))
          .sort();
      }
      const files = await snapshot(watchedPaths(before.rcPath, [...paths, ...profiles]));
      const observedFiles = new Map(files);
      if (profiles.length > 0) {
        const receiptRoots = await direnvReceiptRoots(ctx.env, ctx.cwd);
        let newestInput = 0n;
        for (const path of paths) {
          const file = observedFiles.get(path);
          if (
            file &&
            !isGeneratedDirenvPath(root, path) &&
            !receiptRoots.some((dir) => inside(dir, path)) &&
            file.modifiedNs > newestInput
          )
            newestInput = file.modifiedNs;
        }
        if (profiles.some((path) => (observedFiles.get(path)?.modifiedNs ?? -1n) < newestInput))
          return failure(ctx, "profile", before.rcPath);
      }
      const priorFiles = new Map(before.files);
      for (const watch of watched) {
        const file = observedFiles.get(watch.path);
        if (
          Boolean(file) !== watch.exists ||
          (file &&
            (file.modifiedSeconds !== watch.modtime ||
              (!isGeneratedDirenvPath(root, watch.path) &&
                !priorFiles.has(watch.path) &&
                file.changedMs >= started)))
        )
          return failure(ctx, "changed", before.rcPath);
      }
      const changed = await verify();
      if (changed) return changed;
      const watchedSignature = signature(files);
      if (
        watchedSignature !== signature(await snapshot(files.map(([path]) => path))) ||
        !current(ctx, slot, epoch)
      )
        return failure(ctx, "changed", before.rcPath);
      const delta = Object.freeze(
        Object.fromEntries(
          Object.entries({ ...ctx.unwind, ...ctx.selection, ...payload }).filter(
            ([name]) => !isShellControl(name) && !isBridgeVariable(name),
          ),
        ) as WorkspaceEnvironmentDelta,
      );
      const ready: Ready = Object.freeze({
        status: "ready",
        source: "approved-local",
        cwd: ctx.cwd,
        rcPath: before.rcPath,
        generation: NodeCrypto.randomUUID(),
        baselineGeneration: ctx.baselineGeneration,
        delta,
        resolvedAtMs: Math.floor(
          NodePerfHooks.performance.timeOrigin + NodePerfHooks.performance.now(),
        ),
      });
      slot.watches = files.map(([path]) => path);
      slot.signature = watchedSignature;
      slot.sourceSignature = sourceSignature(before.rcPath, files);
      slot.ready = ready;
      return ready;
    } catch {
      return failure(ctx, "probe", before.rcPath);
    }
  };

  const resolveLocal = async (
    ctx: ProbeContext,
    slot: Slot,
  ): Promise<WorkspaceEnvironmentResolution> => {
    const before = await refresh(ctx, slot);
    if (before.status !== "approved") return before;
    if (slots.get(ctx.key)?.slot !== slot || (!slot.flight && slot.signature !== before.signature))
      return failure(ctx, "changed", before.rcPath);
    if (slot.ready) return slot.ready;
    const epoch = slot.epoch;
    if (!slot.flight) {
      const pending = probe(ctx, slot, before);
      slot.flight = pending;
      void pending.finally(() => {
        if (slot.flight === pending) slot.flight = undefined;
      });
    }
    const result = await slot.flight;
    if (result.status === "ready" && !current(ctx, slot, epoch))
      return failure(ctx, "changed", before.rcPath);
    return result;
  };

  return {
    async resolve(request) {
      try {
        const ctx = await context(request);
        return await resolveLocal(ctx, slotFor(ctx));
      } catch {
        return failure(request, "probe");
      }
    },
    async resolveWithVerifiedBorrow(request) {
      try {
        const ctx = await context(request);
        const slot = slotFor(ctx);
        const local = await resolveLocal(ctx, slot);
        if (local.status !== "not-allowed") return local;
        const epoch = slot.epoch;
        const provider = await context({ ...request, cwd: request.providerRoot }, ctx);
        const fail = (reason: "borrow" | "changed" | "paths" = "borrow") =>
          failure(ctx, reason, local.rcPath);
        if (provider.cwd === ctx.cwd || local.rcPath !== NodePath.join(ctx.cwd, ".envrc"))
          return fail();
        const dotGit = NodePath.join(ctx.cwd, ".git");
        const [providerGit, worktreeCommon, providerCommon, worktreeGit] = await Promise.all([
          NodeFSP.lstat(NodePath.join(provider.cwd, ".git")),
          gitDirectory(ctx.cwd, ctx.host, true),
          gitDirectory(provider.cwd, ctx.host, true),
          gitDirectory(ctx.cwd, ctx.host),
        ]);
        if (
          !(providerGit.isFile() || providerGit.isDirectory()) ||
          worktreeCommon !== providerCommon ||
          worktreeGit === worktreeCommon ||
          !(await linksToWorktree(dotGit, worktreeGit))
        )
          return fail();
        const inputs = [
          ...new Set([...conventionalInputs, ...(request.extraEnvInputs ?? [])]),
        ].sort();
        const before = await matchingInputs(provider.cwd, ctx.cwd, inputs);
        if (!before) return fail();
        const providerSlot = slotFor(provider);
        const source = await resolveLocal(provider, providerSlot);
        if (source.status !== "ready" || source.rcPath !== NodePath.join(provider.cwd, ".envrc"))
          return fail();

        const watchedInputs = providerSlot.watches
          .filter(
            (path) =>
              path !== provider.cwd &&
              inside(provider.cwd, path) &&
              !isGeneratedDirenvPath(provider.cwd, path) &&
              !inside(NodePath.join(provider.cwd, ".git"), path),
          )
          .map((path) => NodePath.relative(provider.cwd, path))
          .filter((input) => !inputs.includes(input))
          .sort();
        const watchedBefore =
          watchedInputs.length === 0
            ? undefined
            : await matchingInputs(provider.cwd, ctx.cwd, watchedInputs, true);
        if (watchedInputs.length > 0 && !watchedBefore) return fail();
        const rootVars = new Set(request.rootVars);
        const windows = usesWindowsPaths;
        const isBorrowedBlockedKey = (name: string) =>
          isShellControl(name) ||
          isBridgeVariable(name) ||
          /^GIT_(DIR|WORK_TREE|INDEX_FILE)$/.test(name) ||
          name === "CANIX_NIX_EVAL_LOCK_HELD";
        const delta: Record<string, string | null> = Object.create(null);
        for (const [name, value] of Object.entries(source.delta)) {
          if (isBorrowedBlockedKey(name)) continue;
          delta[name] = value;
        }
        const effective: NodeJS.ProcessEnv = { ...provider.host };
        applyLayer(effective, source.delta, windows);
        for (const [name, value] of Object.entries(effective)) {
          if (isBorrowedBlockedKey(name)) continue;
          if (
            typeof value === "string" &&
            /^(?:[A-Z_][A-Z0-9_]*_ROOT|NH_FLAKE)$/.test(name) &&
            NodePath.isAbsolute(value) &&
            inside(provider.cwd, value)
          ) {
            if (!rootVars.has(name)) return fail();
            delta[name] = NodePath.join(ctx.cwd, NodePath.relative(provider.cwd, value));
          }
        }
        for (const blocked of [
          "GIT_DIR",
          "GIT_WORK_TREE",
          "GIT_INDEX_FILE",
          "CANIX_NIX_EVAL_LOCK_HELD",
        ]) {
          delta[blocked] = null;
        }
        delta.NONINTERACTIVE = "1";
        if (effective.PWD === provider.cwd || delta.PWD === provider.cwd) delta.PWD = ctx.cwd;
        const postEffective: NodeJS.ProcessEnv = { ...provider.host };
        applyLayer(postEffective, delta, windows);
        const helper = NodePath.join(provider.cwd, ".direnv", "bin");
        const canonicalHelper = await optional(NodeFSP.realpath(helper));
        for (const [name, value] of Object.entries(postEffective)) {
          const key = windows ? name.toUpperCase() : name;
          if (
            typeof value !== "string" ||
            !["PATH", "PYTHONPATH", "VIRTUAL_ENV", "CONDA_PREFIX"].includes(key)
          )
            continue;
          const entries = value.split(NodePath.delimiter);
          const kept: string[] = [];
          let changed = false;
          for (const entry of entries) {
            if (entry.length > 0 || key === "PATH" || key === "PYTHONPATH") {
              const raw =
                entry.length === 0
                  ? ctx.cwd
                  : NodePath.isAbsolute(entry)
                    ? entry
                    : `${ctx.cwd}${NodePath.sep}${entry}`;
              const normalized = NodePath.isAbsolute(entry)
                ? NodePath.resolve(entry)
                : NodePath.resolve(ctx.cwd, entry);
              const canonical = await canonicalizePath(raw);
              if (canonical === undefined) return fail("paths");
              if (key === "PATH" && (normalized === helper || canonical === canonicalHelper)) {
                changed = true;
                continue;
              }
              if (inside(provider.cwd, normalized) || inside(provider.cwd, canonical))
                return fail("paths");
              if (entry.length === 0 || !NodePath.isAbsolute(entry)) {
                kept.push(canonical);
                changed = true;
                continue;
              }
            }
            kept.push(entry);
          }
          if (changed || kept.length !== entries.length)
            delta[name] = kept.length ? kept.join(NodePath.delimiter) : null;
        }
        await refresh(provider, providerSlot);
        const latestLocal = await refresh(ctx, slot);
        if (
          latestLocal.status === "denied" ||
          latestLocal.status === "error" ||
          latestLocal.status === "absent"
        )
          return latestLocal;
        if (latestLocal.status !== "not-allowed" || latestLocal.rcPath !== local.rcPath)
          return fail("changed");
        const [providerFiles, destinationInputs, destinationWatches, linkedWorktree] =
          await Promise.all([
            snapshot(providerSlot.watches),
            matchingInputs(provider.cwd, ctx.cwd, inputs),
            watchedInputs.length === 0
              ? undefined
              : matchingInputs(provider.cwd, ctx.cwd, watchedInputs, true),
            linksToWorktree(dotGit, worktreeGit),
          ]);
        if (
          !linkedWorktree ||
          destinationInputs !== before ||
          destinationWatches !== watchedBefore ||
          !current(ctx, slot, epoch) ||
          slots.get(provider.key)?.slot !== providerSlot ||
          providerSlot.ready !== source ||
          signature(providerFiles) !== providerSlot.signature
        )
          return fail("changed");
        const generation = NodeCrypto.createHash("sha256")
          .update(
            JSON.stringify([
              slot.id,
              epoch,
              source.generation,
              before,
              watchedBefore,
              [...rootVars].sort(),
              Object.entries(delta).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
            ]),
          )
          .digest("hex");
        return Object.freeze({
          status: "ready",
          source: "borrowed-provider",
          cwd: ctx.cwd,
          rcPath: local.rcPath,
          providerRoot: provider.cwd,
          generation,
          baselineGeneration: ctx.baselineGeneration,
          delta: Object.freeze(delta),
          resolvedAtMs: source.resolvedAtMs,
        });
      } catch {
        return failure(request, "borrow");
      }
    },
    async invalidate(cwd) {
      const clear = (canonical: string) => {
        for (const [key, entry] of slots) if (entry.cwd === canonical) slots.delete(key);
      };
      const canonical = await optional(NodeFSP.realpath(cwd));
      if (canonical !== undefined) {
        clear(canonical);
      } else {
        clear(NodePath.resolve(cwd));
      }
    },
  };
}

export class WorkspaceEnvironmentService extends Context.Service<
  WorkspaceEnvironmentService,
  {
    readonly resolve: (
      request: WorkspaceEnvironmentRequest,
    ) => Effect.Effect<WorkspaceEnvironmentResolution>;
    readonly resolveWithVerifiedBorrow: (
      request: WorkspaceEnvironmentBorrowRequest,
    ) => Effect.Effect<WorkspaceEnvironmentResolution>;
    readonly invalidate: (cwd: string) => Effect.Effect<void>;
  }
>()("@t3tools/provider-core/server/workspaceEnvironment/WorkspaceEnvironmentService") {}

export const layerWorkspaceEnvironment = (options?: WorkspaceEnvironmentResolverOptions) =>
  Layer.effect(
    WorkspaceEnvironmentService,
    Effect.sync(() => {
      const resolver = makeWorkspaceEnvironmentResolver(options);
      return {
        resolve: (request) => Effect.promise(() => resolver.resolve(request)),
        resolveWithVerifiedBorrow: (request) =>
          Effect.promise(() => resolver.resolveWithVerifiedBorrow(request)),
        invalidate: (cwd) => Effect.promise(() => resolver.invalidate(cwd)),
      };
    }),
  );

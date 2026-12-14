// @effect-diagnostics nodeBuiltinImport:off -- Native stat gives nanosecond file identities; open flags and flock inspect the Git promotion barrier without mutating it.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  type BackgroundTaskWork,
  WorkspaceEnvironmentApprovalError,
  WorkspaceEnvironmentReviewError,
  isWorkspaceEnvironmentApprovalError,
  type WorkspaceEnvironmentReview,
  type WorkspaceEnvironmentSnapshot,
} from "@t3tools/contracts";
import { isReservedBridgeVariable } from "./mcpSession.ts";
import * as NodeZlib from "node:zlib";
import * as NodePerfHooks from "node:perf_hooks";
import { stripAppImageRuntimeEnv } from "@t3tools/shared/appImageRuntimeEnv";
import {
  SpawnExecutableResolution,
  anchorResolvedExecutablePath,
  canonicalWindowsCachePath,
  inspectPosixEnvNodeShebang,
  preserveWindowsVerbatimNamespace,
  resolveNativeHostInterpreter,
} from "@t3tools/shared/shell";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { windowsSystem32Path } from "@t3tools/shared/windowsSystem";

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
      readonly cancelled?: true;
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

function cancelled({ cwd, baselineGeneration }: WorkspaceLocation) {
  return {
    status: "error",
    cwd,
    baselineGeneration,
    cancelled: true,
    reason: "Workspace environment update cancelled.",
  } as const;
}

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

function isShellControl(name: string) {
  const key = name.toUpperCase();
  return key.startsWith("DIRENV_") || key === "BASH_ENV" || key === "ENV";
}

function isBaselineControl(name: string) {
  const key = name.toUpperCase();
  return (
    isShellControl(key) ||
    isReservedBridgeVariable(key) ||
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
  applyLayer(
    env,
    selectionVars,
    HostProcess.Platform.defaultValue() === "win32",
    isBaselineControl,
  );
  return env;
}

function sanitizeAppImageBaseline(
  env: NodeJS.ProcessEnv,
  rawHost: Readonly<NodeJS.ProcessEnv>,
): NodeJS.ProcessEnv {
  const withAppImageMarkers: NodeJS.ProcessEnv =
    env.APPIMAGE === undefined &&
    env.APPDIR === undefined &&
    (rawHost.APPIMAGE !== undefined || rawHost.APPDIR !== undefined)
      ? {
          ...env,
          ...(rawHost.APPIMAGE === undefined ? {} : { APPIMAGE: rawHost.APPIMAGE }),
          ...(rawHost.APPDIR === undefined ? {} : { APPDIR: rawHost.APPDIR }),
        }
      : env;
  return stripAppImageRuntimeEnv(withAppImageMarkers);
}

function unwindDirenvBaseline(
  hostEnvironment: Readonly<NodeJS.ProcessEnv>,
  windows: boolean,
  tolerateInvalidDiff = false,
) {
  const host = buildCleanDirenvProbeBaseline(hostEnvironment);
  const key = (name: string) => (windows ? name.toUpperCase() : name);
  const diff = windows
    ? Object.entries(hostEnvironment).findLast(([name]) => key(name) === "DIRENV_DIFF")?.[1]
    : hostEnvironment.DIRENV_DIFF;
  if (!diff) return { host: sanitizeAppImageBaseline(host, hostEnvironment) };

  const readSide = (side: unknown) => {
    const values = side ?? {};
    if (!record(values)) throw new Error();
    const entries = new Map<string, string>();
    for (const [name, value] of Object.entries(values)) {
      if (typeof value !== "string") throw new Error();
      if (!isBaselineControl(name) && name.toUpperCase() !== "PWD") entries.set(key(name), value);
    }
    return entries;
  };
  // Decode directly; never discover or execute a hook to reconstruct the host baseline.
  let prev: Map<string, string>;
  let next: Map<string, string>;
  try {
    const parsed: unknown = JSON.parse(
      NodeZlib.inflateSync(Buffer.from(diff, "base64url")).toString("utf8"),
    );
    if (!record(parsed)) throw new Error();
    prev = readSide(parsed.p);
    next = readSide(parsed.n);
  } catch (error) {
    if (tolerateInvalidDiff) return { host: sanitizeAppImageBaseline(host, hostEnvironment) };
    throw error;
  }
  const current = windows
    ? Object.fromEntries(Object.entries(host).map(([name, value]) => [key(name), value]))
    : host;
  const restored = new Map<string, string | null>();
  for (const name of new Set([...prev.keys(), ...next.keys()])) {
    const before = prev.get(name);
    const loaded = next.get(name);
    const now = Object.hasOwn(current, name) ? current[name] : undefined;
    if (now === loaded) {
      restored.set(name, before ?? null);
    } else if (name === "PATH") {
      const separator = windows ? ";" : ":";
      const beforeParts = before ? before.split(separator) : [];
      const loadedParts = loaded ? loaded.split(separator) : [];
      const nowParts = now ? now.split(separator) : [];
      const originalBeforeCounts = new Map<string, number>();
      for (const entry of beforeParts) {
        const id = key(entry);
        originalBeforeCounts.set(id, (originalBeforeCounts.get(id) ?? 0) + 1);
      }
      let loadedSpanStart = -1;
      if (loadedParts.length > 0 && loadedParts.length <= nowParts.length) {
        for (let i = 0; i <= nowParts.length - loadedParts.length; i++) {
          let matches = true;
          for (let j = 0; j < loadedParts.length; j++) {
            if (key(nowParts[i + j]!) !== key(loadedParts[j]!)) {
              matches = false;
              break;
            }
          }
          if (matches) {
            loadedSpanStart = i;
            break;
          }
        }
      }
      let unwoundParts: Array<string>;
      if (loadedSpanStart >= 0) {
        unwoundParts = [
          ...nowParts.slice(0, loadedSpanStart),
          ...beforeParts,
          ...nowParts.slice(loadedSpanStart + loadedParts.length),
        ];
      } else {
        // Match `before` inside `loaded` to separate prepended (left) vs appended (right) direnv entries.
        let contiguousStart = -1;
        if (beforeParts.length > 0 && beforeParts.length <= loadedParts.length) {
          for (let i = 0; i <= loadedParts.length - beforeParts.length; i++) {
            let matches = true;
            for (let j = 0; j < beforeParts.length; j++) {
              if (key(loadedParts[i + j]!) !== key(beforeParts[j]!)) {
                matches = false;
                break;
              }
            }
            if (matches) {
              contiguousStart = i;
              break;
            }
          }
        }
        const dropLeft = new Map<string, number>();
        const dropRight = new Map<string, number>();
        if (contiguousStart >= 0) {
          for (let i = 0; i < contiguousStart; i++) {
            const id = key(loadedParts[i]!);
            dropLeft.set(id, (dropLeft.get(id) ?? 0) + 1);
          }
          for (let i = contiguousStart + beforeParts.length; i < loadedParts.length; i++) {
            const id = key(loadedParts[i]!);
            dropRight.set(id, (dropRight.get(id) ?? 0) + 1);
          }
        } else {
          let b = 0;
          let firstMatch = -1;
          for (let i = 0; i < loadedParts.length; i++) {
            const id = key(loadedParts[i]!);
            if (b < beforeParts.length && id === key(beforeParts[b]!)) {
              if (firstMatch < 0) firstMatch = i;
              b++;
            } else if (firstMatch < 0) {
              dropLeft.set(id, (dropLeft.get(id) ?? 0) + 1);
            } else {
              dropRight.set(id, (dropRight.get(id) ?? 0) + 1);
            }
          }
        }
        const nowCounts = new Map<string, number>();
        for (const entry of nowParts) {
          const id = key(entry);
          nowCounts.set(id, (nowCounts.get(id) ?? 0) + 1);
        }
        // Never drop more occurrences than exceed `before`, so surviving host entries are preserved.
        const excessBudget = new Map<string, number>();
        for (const [id, count] of nowCounts) {
          const excess = count - (originalBeforeCounts.get(id) ?? 0);
          if (excess > 0) excessBudget.set(id, excess);
        }
        const afterLeft: Array<string> = [];
        for (const entry of nowParts) {
          const id = key(entry);
          const drop = dropLeft.get(id) ?? 0;
          const budget = excessBudget.get(id) ?? 0;
          if (drop > 0 && budget > 0) {
            dropLeft.set(id, drop - 1);
            excessBudget.set(id, budget - 1);
          } else {
            afterLeft.push(entry);
          }
        }
        const afterRight: Array<string> = [];
        for (let i = afterLeft.length - 1; i >= 0; i--) {
          const entry = afterLeft[i]!;
          const id = key(entry);
          const drop = dropRight.get(id) ?? 0;
          const budget = excessBudget.get(id) ?? 0;
          if (drop > 0 && budget > 0) {
            dropRight.set(id, drop - 1);
            excessBudget.set(id, budget - 1);
          } else {
            afterRight.push(entry);
          }
        }
        afterRight.reverse();
        unwoundParts = afterRight;
      }
      const kept: Array<string> = [];
      const seenCounts = new Map<string, number>();
      for (const entry of unwoundParts) {
        const id = key(entry);
        const seen = seenCounts.get(id) ?? 0;
        const allowed = Math.max(1, originalBeforeCounts.get(id) ?? 0);
        if (seen >= allowed) continue;
        seenCounts.set(id, seen + 1);
        kept.push(entry);
      }
      restored.set(name, kept.length === 0 ? null : kept.join(separator));
    }
  }
  const unwind: Record<string, string | null> = Object.fromEntries(restored);
  applyLayer(host, unwind, windows);
  const sanitized = sanitizeAppImageBaseline(host, hostEnvironment);
  for (const name of new Set([
    ...Object.keys(unwind),
    ...Object.keys(host),
    ...Object.keys(sanitized),
  ])) {
    const beforeSanitize = Object.hasOwn(host, name) ? host[name] : undefined;
    const afterSanitize = Object.hasOwn(sanitized, name) ? sanitized[name] : undefined;
    if (beforeSanitize !== afterSanitize) {
      unwind[name] = afterSanitize ?? null;
    }
  }
  return { host: sanitized, unwind };
}

export function workspaceBaselineFingerprint(
  hostEnvironment: Readonly<NodeJS.ProcessEnv>,
  isWindows = HostProcess.Platform.defaultValue() === "win32",
): string {
  const { host } = unwindDirenvBaseline(hostEnvironment, isWindows, true);
  const hash = NodeCrypto.createHash("sha256");
  for (const [name, value] of Object.entries(host).sort()) {
    hash.update(`${name.length}:${name}${value?.length ?? -1}:${value ?? ""}`, "utf16le");
  }
  return hash.digest("hex");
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
        readonly instanceEnv?: EnvironmentLayer;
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
  const windows = input.isWindows ?? HostProcess.Platform.defaultValue() === "win32";
  if (
    input.kind === "pty" &&
    input.workspace?.source === "borrowed-provider" &&
    input.login &&
    !input.hookFreeBorrowedPty
  ) {
    throw new Error("Borrowed workspace environments require a hook-free PTY");
  }
  const { host: env } = unwindDirenvBaseline(input.baseEnv, windows, true);
  for (const name of Object.keys(env)) if (name.toUpperCase() === "DIRENV_CONFIG") delete env[name];
  // Borrowing and consumers do not inherit direnv's load bookkeeping or shell startup hooks.
  const skip = (name: string) => isShellControl(name) || isReservedBridgeVariable(name);
  switch (input.kind) {
    case "provider":
      applyLayer(env, input.delta, windows, skip);
      applyLayer(env, input.instanceEnv, windows, skip);
      applyLayer(env, input.bridgeEnv, windows, isShellControl);
      break;
    case "acp-terminal":
      applyLayer(env, input.sessionEnv, windows, skip);
      applyLayer(env, input.delta, windows, skip);
      applyLayer(env, input.instanceEnv, windows, skip);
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
  readonly task?: WorkspaceTask | undefined;
}

export interface WorkspaceEnvironmentBorrowRequest extends WorkspaceEnvironmentRequest {
  readonly providerRoot: string;
  readonly extraEnvInputs?: readonly string[];
  /** Only explicitly named uppercase *_ROOT variables or NH_FLAKE may be rebound. */
  readonly rootVars?: readonly string[];
}

export interface WorkspaceEnvironmentPolicyRequest extends WorkspaceEnvironmentRequest {
  readonly providerRoot?: string | undefined;
  readonly extraEnvInputs?: readonly string[];
  readonly rootVars?: readonly string[];
}

export interface WorkspaceEnvironmentInspectRequest extends WorkspaceEnvironmentPolicyRequest {
  readonly includeReview?: boolean;
}

export interface WorkspaceEnvironmentApproveRequest extends WorkspaceEnvironmentPolicyRequest {
  readonly expectedRcPath: string;
  readonly expectedRcRevision: string;
}

export type WorkspaceEnvironmentInspection = WorkspaceEnvironmentSnapshot;

export interface WorkspaceEnvironmentChangeEvent {
  readonly canonicalCwd: string;
  readonly cwd: string;
  readonly kind: "invalidated" | "resolved" | "approved";
  readonly status?: WorkspaceEnvironmentResolution["status"];
  readonly source?: "approved-local" | "borrowed-provider";
  readonly generation?: string;
}

type WorkspaceEnvironmentListener = (event: WorkspaceEnvironmentChangeEvent) => void;

interface InvalidationOptions {
  readonly canonicalCwd?: string;
}

export interface WorkspaceEnvironmentResolver {
  readonly resolve: (
    request: WorkspaceEnvironmentRequest,
  ) => Promise<WorkspaceEnvironmentResolution>;
  readonly resolveWithVerifiedBorrow: (
    request: WorkspaceEnvironmentBorrowRequest,
  ) => Promise<WorkspaceEnvironmentResolution>;
  readonly resolveWorkspaceEnvironmentForPolicy: (
    request: WorkspaceEnvironmentPolicyRequest,
  ) => Promise<WorkspaceEnvironmentResolution>;
  readonly inspect: (
    request: WorkspaceEnvironmentInspectRequest,
  ) => Promise<WorkspaceEnvironmentInspection>;
  readonly approve: (
    request: WorkspaceEnvironmentApproveRequest,
  ) => Promise<WorkspaceEnvironmentInspection>;
  readonly reload: (
    request: WorkspaceEnvironmentPolicyRequest,
  ) => Promise<WorkspaceEnvironmentInspection>;
  readonly subscribe: (listener: WorkspaceEnvironmentListener) => () => void;
  readonly invalidate: (cwd: string, options?: InvalidationOptions) => Promise<void>;
}

interface WorkspaceTask {
  readonly controller: AbortController;
  readonly approvalApplied: () => void;
  readonly finish: (
    status: "succeeded" | "cancelled" | "failed",
    problem?: BackgroundTaskWork["problem"],
  ) => void;
}

export interface WorkspaceEnvironmentResolverOptions {
  readonly beginTask?: (work: BackgroundTaskWork) => WorkspaceTask;
  readonly hostEnvironment?: Readonly<NodeJS.ProcessEnv>;
  readonly runDirenv?: (
    args:
      | readonly ["status", "--json"]
      | readonly ["export", "json"]
      | readonly ["allow", string]
      | readonly ["deny", string],
    options: {
      readonly cwd: string;
      readonly env: Readonly<NodeJS.ProcessEnv>;
      readonly signal?: AbortSignal | undefined;
    },
  ) => Promise<string>;
  readonly promotionActive?: (cwd: string) => Promise<boolean>;
  readonly resolveRealPath?: (path: string) => Promise<string>;
}

const commandLimits = { timeout: 10_000, maxBuffer: 8 * 1024 * 1024 };
const DIRENV_EXPORT_TIMEOUT_MS = 120_000;
const DIRENV_SIGKILL_GRACE_MS = 1_000;
const conventionalInputs = [".envrc", "flake.nix", "flake.lock"];
const maxCacheEntries = 128;

export function buildHookFreeBorrowedShellCommand(shell: string, args: readonly string[]) {
  const name = (shell.split(/[/\\]/).at(-1) ?? shell).toLowerCase().replace(/\.exe$/, "");
  const bash = name === "bash";
  const zsh = name === "zsh";
  const fish = name === "fish";
  const nu = name === "nu" || name === "nushell";
  const powershell = name === "pwsh" || name === "powershell";
  const posix = bash || zsh || ["sh", "dash", "ash", "ksh"].includes(name);
  const unsupported = { args, hookFree: false, envUnsets: [] };
  if (!posix && !fish && !nu && !powershell) return unsupported;
  // Zsh reads its system zshenv even with RCS disabled; user startup files are suppressed.
  const launch = bash
    ? ["--noprofile", "--norc"]
    : zsh
      ? ["--no-rcs", "--no-globalrcs"]
      : fish
        ? ["--no-config"]
        : nu
          ? ["--no-config-file"]
          : powershell
            ? ["-NoProfile"]
            : [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const flag = powershell ? arg.toLowerCase() : arg;
    if (flag === "-l" || flag === (powershell ? "-login" : "--login")) continue;
    const option = flag.split("=", 1)[0];
    if (
      (bash && (option === "--rcfile" || option === "--init-file")) ||
      (nu && (option === "--config" || option === "--env-config" || option === "--config-home"))
    ) {
      if (flag === option) {
        if (i + 1 === args.length) return unsupported;
        i++;
      }
      continue;
    }
    if (posix && /^-[lisc]+$/.test(flag)) {
      launch.push(flag.replaceAll("l", ""));
      if (flag.includes("c")) {
        launch.push(...args.slice(i + 1));
        break;
      }
      continue;
    }
    if (flag === "--" || !flag.startsWith("-")) {
      if (flag.startsWith("+")) return unsupported;
      launch.push(...args.slice(i));
      break;
    }
    if (zsh && flag === "-o" && args[i + 1] === "nopromptsp") {
      launch.push(arg, "nopromptsp");
      i++;
      continue;
    }
    if (nu && ["-c", "--commands", "-e", "--execute"].includes(flag)) {
      const command = args[++i];
      if (command === undefined) return unsupported;
      launch.push(arg, command);
      continue;
    }
    if (
      (fish && (flag === "-c" || flag === "--command")) ||
      (powershell && ["-c", "-command", "-file", "-encodedcommand"].includes(flag))
    ) {
      launch.push(...args.slice(i));
      break;
    }
    if (
      !(
        (bash && ["--noprofile", "--norc"].includes(flag)) ||
        (zsh && ["-f", "-d", "--no-rcs", "--no-globalrcs"].includes(flag)) ||
        (fish && ["-i", "--interactive", "-N", "--no-config"].includes(flag)) ||
        (nu && ["-i", "--interactive", "-n", "--no-config-file", "--stdin"].includes(flag)) ||
        (powershell && ["-nologo", "-noexit", "-noninteractive", "-noprofile"].includes(flag))
      )
    )
      return unsupported;
    launch.push(arg);
  }
  const envUnsets = bash
    ? ["BASH_ENV", "ENV", "PROMPT_COMMAND"]
    : zsh
      ? ["ZDOTDIR", "ENV"]
      : posix
        ? ["ENV", "BASH_ENV"]
        : [];
  return { args: launch, hookFree: true, envUnsets };
}

/**
 * Spawns `direnv` in its own POSIX process group (when non-Windows) and escalates `SIGTERM` to
 * `SIGKILL` after a bounded grace window, settling the promise even if the child ignores `SIGTERM`
 * so a hung `direnv` can never wedge a single-flight slot indefinitely (R68).
 */
export function runDirenvProcess(
  executable: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env: Readonly<NodeJS.ProcessEnv>;
    readonly timeout: number;
    readonly maxBuffer: number;
    readonly signal?: AbortSignal | undefined;
  },
): Promise<{ readonly stdout: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    options.signal?.throwIfAborted();
    const isPosix = HostProcess.Platform.defaultValue() !== "win32";
    const child = NodeChildProcess.spawn(executable, [...args], {
      cwd: options.cwd,
      env: options.env,
      detached: isPosix,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const chunks: Array<Buffer> = [];
    let totalBytes = 0;
    let settled = false;
    let terminating = false;

    const killGroup = (signal: NodeJS.Signals) => {
      try {
        if (isPosix && child.pid !== undefined) {
          process.kill(-child.pid, signal);
        } else {
          child.kill(signal);
        }
      } catch (error) {
        if (
          typeof error === "object" &&
          error !== null &&
          "code" in error &&
          error.code === "ESRCH"
        ) {
          return;
        }
        try {
          child.kill(signal);
        } catch {
          /* Process already exited. */
        }
      }
    };

    const finish = (error?: Error, stdout?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(termTimer);
      options.signal?.removeEventListener("abort", abort);
      child.stdout?.destroy();
      child.stderr?.destroy();
      if (error !== undefined) rejectPromise(error);
      else resolvePromise({ stdout: stdout ?? "" });
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      if (settled || terminating) return;
      totalBytes += chunk.length;
      if (totalBytes > options.maxBuffer) {
        killGroup("SIGKILL");
        finish(new Error(`direnv output exceeded maxBuffer (${options.maxBuffer} bytes)`));
        return;
      }
      chunks.push(chunk);
    });
    child.stderr?.resume();
    child.once("error", (error) => {
      if (settled || terminating) return;
      if (isPosix && child.pid !== undefined) killGroup("SIGKILL");
      finish(error);
    });
    child.once("exit", (code, signal) => {
      if (settled || terminating) return;
      if (code !== 0 || signal !== null) {
        if (isPosix) killGroup("SIGKILL");
        const exitError = Object.assign(
          new Error(`Process exited with code=${String(code)} signal=${String(signal)}`),
          code === null ? {} : { code },
        );
        finish(exitError);
      }
    });
    child.once("close", () => {
      if (!settled && !terminating) finish(undefined, Buffer.concat(chunks).toString("utf8"));
    });

    const terminate = (error: Error) => {
      if (settled || terminating) return;
      terminating = true;
      clearTimeout(termTimer);
      if (!isPosix && child.pid !== undefined) {
        const fallback = () => {
          killGroup("SIGKILL");
          finish(error);
        };
        NodeChildProcess.spawn(
          windowsSystem32Path(process.env, "taskkill.exe"),
          ["/pid", String(child.pid), "/T", "/F"],
          { stdio: "ignore", windowsHide: true },
        )
          .once("error", fallback)
          .once("exit", (code) => (code === 0 ? finish(error) : fallback()));
        return;
      }
      killGroup("SIGTERM");
      // @effect-diagnostics-next-line globalTimers:off -- Escalate SIGTERM to SIGKILL and settle.
      setTimeout(() => {
        killGroup("SIGKILL");
        finish(error);
      }, DIRENV_SIGKILL_GRACE_MS);
    };
    const abort = () =>
      terminate(new DOMException("Workspace environment update cancelled.", "AbortError"));
    // @effect-diagnostics-next-line globalTimers:off -- Bounded child timeout inside Promise helper.
    const termTimer = setTimeout(
      () => terminate(new Error(`direnv timed out after ${options.timeout}ms`)),
      options.timeout,
    );
    options.signal?.addEventListener("abort", abort, { once: true });
    termTimer.unref?.();
  });
}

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
  const parts = raw
    .slice(root.length)
    .split(HostProcess.Platform.defaultValue() === "win32" ? /[\\/]+/ : NodePath.sep);
  let acc = root;
  for (const part of parts) {
    if (!part || part === ".") continue;
    const candidate = acc
      ? acc.endsWith(NodePath.sep) ||
        (HostProcess.Platform.defaultValue() === "win32" && acc.endsWith("/"))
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

async function checkoutGitDirectory(dotGit: string, allowDirectory: boolean) {
  const entry = await NodeFSP.lstat(dotGit);
  if (allowDirectory && entry.isDirectory()) return NodeFSP.realpath(dotGit);
  if (!entry.isFile()) return undefined;
  const pointer = await NodeFSP.readFile(dotGit, "utf8");
  if (!pointer.startsWith("gitdir: ")) return undefined;
  return NodeFSP.realpath(
    NodePath.resolve(NodePath.dirname(dotGit), pointer.slice(8).replace(/\r?\n$/, "")),
  );
}

async function registeredCheckout(cwd: string, commonDir: string, allowMain: boolean) {
  const dotGit = NodePath.join(cwd, ".git");
  const adminDir = await checkoutGitDirectory(dotGit, allowMain);
  if (adminDir === undefined) return false;
  if (allowMain && adminDir === commonDir) return true;
  if (NodePath.dirname(adminDir) !== NodePath.join(commonDir, "worktrees")) return false;
  const resolvePointer = async (name: string) => {
    const pointer = await NodeFSP.readFile(NodePath.join(adminDir, name), "utf8");
    return NodeFSP.realpath(NodePath.resolve(adminDir, pointer.replace(/\r?\n$/, "")));
  };
  const [backlink, common] = await Promise.all([
    resolvePointer("gitdir"),
    resolvePointer("commondir"),
  ]);
  return backlink === dotGit && common === commonDir;
}

async function resolveHostCommandExecutable(
  command: string,
  env: Readonly<NodeJS.ProcessEnv>,
): Promise<string> {
  const platform = HostProcess.Platform.defaultValue();
  const resolveExecutable = SpawnExecutableResolution.defaultValue();
  const found =
    platform === "win32"
      ? await resolveNativeHostInterpreter(command, platform, env, resolveExecutable)
      : await resolveExecutable(command, platform, env);
  if (found === undefined) {
    throw Object.assign(new Error(`Command not found in host lookup PATH: ${command}`), {
      code: "ENOENT",
    });
  }
  const anchored = anchorResolvedExecutablePath(found, platform);
  if (platform !== "win32") {
    const hasCwdDependentPath = (env.PATH ?? "")
      .split(":")
      .some((entry) => entry === "" || !NodePath.isAbsolute(entry));
    const shebang = await inspectPosixEnvNodeShebang(anchored, platform);
    if (
      shebang.kind !== "none" &&
      (hasCwdDependentPath || (shebang.kind === "unsupported-env" && shebang.cwdRelative === true))
    ) {
      throw new Error(
        shebang.kind === "unsupported-env"
          ? shebang.reason
          : `${command} launcher is PATH-dependent`,
      );
    }
  }
  return anchored;
}

async function gitDirectory(
  cwd: string,
  host: Readonly<NodeJS.ProcessEnv>,
  common = false,
  signal?: AbortSignal,
) {
  const env = Object.fromEntries(
    Object.entries(host).filter(([name]) => !name.toUpperCase().startsWith("GIT_")),
  );
  // R47: Pin `git` strictly from the trusted host PATH before running in an unapproved workspace.
  const gitExecutable = await resolveHostCommandExecutable("git", env);
  const { stdout } = await runDirenvProcess(
    gitExecutable,
    ["rev-parse", "--path-format=absolute", common ? "--git-common-dir" : "--git-dir"],
    { cwd, env, signal, ...commandLimits },
  );
  return NodeFSP.realpath(stdout.replace(/\r?\n$/, ""));
}

async function promotionActive(
  cwd: string,
  host: Readonly<NodeJS.ProcessEnv>,
  signal?: AbortSignal,
) {
  for (let dir = cwd; ; dir = NodePath.dirname(dir)) {
    if (await optional(NodeFSP.lstat(NodePath.join(dir, ".git")))) break;
    if (NodePath.dirname(dir) === dir) return false;
  }
  const gitDir = await gitDirectory(cwd, host, false, signal);
  const marker = NodePath.join(gitDir, "environment-promotion");
  const lock = NodePath.join(gitDir, "environment-preparation.lock");
  if (await optional(NodeFSP.lstat(marker))) return true;
  if (await optional(NodeFSP.lstat(lock))) {
    try {
      // R47: Pin both `flock` and `true` strictly from trusted host PATH before approval.
      const [flockExecutable, trueExecutable] = await Promise.all([
        resolveHostCommandExecutable("flock", host),
        resolveHostCommandExecutable("true", host),
      ]);
      await runDirenvProcess(
        flockExecutable,
        ["--shared", "--nonblock", "--conflict-exit-code", "75", "--", lock, trueExecutable],
        { cwd, env: host, signal, ...commandLimits },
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
  readonly task: WorkspaceTask | undefined;
  readonly requestedCwd: string;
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
  providerRoot?: string;
  borrowed?: BorrowedMetadata;
  flight:
    | { pending: Promise<WorkspaceEnvironmentResolution>; task: WorkspaceTask | undefined }
    | undefined;
}

interface BorrowedMetadata {
  readonly key: string;
  readonly providerRoot: string;
  readonly generation: string;
  readonly resolvedAtMs: number;
}

type InspectionResolution =
  | Unready
  | (Omit<Ready, "delta" | "generation" | "resolvedAtMs"> &
      Partial<Pick<Ready, "generation" | "resolvedAtMs">>);

const FS_OP_TIMEOUT_MS = 5_000;

function withFsTimeout<T>(promise: Promise<T>, timeoutMs: number = FS_OP_TIMEOUT_MS): Promise<T> {
  return new Promise<T>((resolvePromise, rejectPromise) => {
    // @effect-diagnostics-next-line globalTimers:off
    const timer = setTimeout(() => {
      rejectPromise(
        new Error(`Workspace environment filesystem check timed out after ${timeoutMs}ms`),
      );
    }, timeoutMs);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolvePromise(value);
      },
      (error) => {
        clearTimeout(timer);
        rejectPromise(error);
      },
    );
  });
}

const reviewByteLimit = 8_192;
const reviewLineLimit = 200;

interface RcPreview {
  readonly lines: readonly string[];
  readonly truncated: boolean;
}

async function readRc(rcPath: string, includePreview: boolean) {
  const file = await NodeFSP.open(
    rcPath,
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NONBLOCK | NodeFS.constants.O_NOFOLLOW,
  );
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile()) throw new WorkspaceEnvironmentReviewError();
    const hash = NodeCrypto.createHash("sha256");
    const preview = includePreview ? Buffer.allocUnsafe(reviewByteLimit) : undefined;
    let length = 0;
    const buffer = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
      if (preview && length < preview.length) length += buffer.copy(preview, length, 0, bytesRead);
    }
    const after = await NodeFSP.lstat(rcPath, { bigint: true });
    if (
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.ctimeNs !== after.ctimeNs ||
      before.mtimeNs !== after.mtimeNs
    )
      throw new WorkspaceEnvironmentReviewError();
    const bytesTruncated = includePreview && before.size > BigInt(length);
    const text = preview
      ? new TextDecoder().decode(preview.subarray(0, length), { stream: bytesTruncated })
      : "";
    const lines = text.split("\n");
    const truncated = bytesTruncated || lines.length > reviewLineLimit;
    if (lines.length > reviewLineLimit) lines.length = reviewLineLimit;
    return { rcRevision: hash.digest("hex"), lines, truncated };
  } finally {
    await file.close();
  }
}

function redactReviewLine(line: string) {
  // Shell source may contain credentials anywhere, including comments and command arguments.
  const text = line.trim();
  return /^(?:strict_env|use flake|use nix)?$/.test(text) ? text : "[redacted]";
}

function reviewDiff(local: RcPreview, provider: RcPreview) {
  let start = 0;
  let localEnd = local.lines.length;
  let providerEnd = provider.lines.length;
  while (start < localEnd && start < providerEnd && local.lines[start] === provider.lines[start])
    start++;
  if (!local.truncated && !provider.truncated) {
    while (
      start < localEnd &&
      start < providerEnd &&
      local.lines[localEnd - 1] === provider.lines[providerEnd - 1]
    ) {
      localEnd--;
      providerEnd--;
    }
  }
  const diff = [
    `@@ -${start + 1},${providerEnd - start} +${start + 1},${localEnd - start} @@`,
    ...provider.lines.slice(start, providerEnd).map((line) => `-${redactReviewLine(line)}`),
    ...local.lines.slice(start, localEnd).map((line) => `+${redactReviewLine(line)}`),
  ];
  return {
    diffPreview: diff.slice(0, reviewLineLimit).join("\n"),
    diffTruncated: local.truncated || provider.truncated || diff.length > reviewLineLimit,
  };
}

export function makeWorkspaceEnvironmentResolver(
  options: WorkspaceEnvironmentResolverOptions = {},
): WorkspaceEnvironmentResolver {
  const direnv =
    options.runDirenv ??
    (async (args, opts) => {
      // R46 + R66: Pin `direnv` strictly from the trusted host environment under a bounded FS
      // deadline before spawning in an unapproved workspace cwd.
      const executable = await withFsTimeout(resolveHostCommandExecutable("direnv", opts.env));
      return (
        await runDirenvProcess(executable, args, {
          ...opts,
          ...commandLimits,
          timeout: args[0] === "export" ? DIRENV_EXPORT_TIMEOUT_MS : commandLimits.timeout,
        })
      ).stdout;
    });
  const checkPromotion = options.promotionActive ?? promotionActive;
  const resolveRealPath = options.resolveRealPath ?? NodeFSP.realpath;
  const boundedRealPath = (target: string) => withFsTimeout(resolveRealPath(target));
  const boundedSnapshot = (paths: readonly string[]) => withFsTimeout(snapshot(paths));
  const boundedCheckPromotion = (dir: string, ctx: ProbeContext) =>
    withFsTimeout(checkPromotion(dir, ctx.host, ctx.task?.controller.signal));
  const slots = new Map<string, { readonly cwd: string; readonly slot: Slot }>();
  const listeners = new Set<WorkspaceEnvironmentListener>();
  const observed = new Map<string, WorkspaceEnvironmentChangeEvent>();
  const borrowers = new Map<string, { readonly cwd: string; readonly providerRoot: string }>();
  const emit = (event: WorkspaceEnvironmentChangeEvent) => {
    for (const listener of Array.from(listeners)) {
      try {
        listener(event);
      } catch {
        // A subscriber cannot veto a resolution or invalidation.
      }
    }
  };
  const canonicalize = async (target: string) =>
    canonicalWindowsCachePath(
      preserveWindowsVerbatimNamespace(target, await boundedRealPath(target)),
    );

  const baseline = () => {
    return unwindDirenvBaseline(
      options.hostEnvironment ?? process.env,
      HostProcess.Platform.defaultValue() === "win32",
    );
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
    // Collapse redundant `\\?\` / `\\.\` prefixes on ordinary Windows paths so alternating alias
    // spellings share one identical probe cwd, slot key, watch signature, and invalidation identity,
    // while keeping verbatim-required paths (trailing dot/space, DOS devices, >= MAX_PATH) intact.
    const cwd = await canonicalize(request.cwd);
    return {
      task: request.task,
      requestedCwd: request.cwd,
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
      const parsed: unknown = JSON.parse(
        await direnv(["status", "--json"], {
          cwd,
          env: ctx.env,
          signal: ctx.task?.controller.signal,
        }),
      );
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
      const files =
        found.allowed === 0 ? await boundedSnapshot(watchedPaths(rcPath, watches)) : undefined;
      if (
        (await boundedCheckPromotion(cwd, ctx)) ||
        (!inside(cwd, rcPath) && (await boundedCheckPromotion(NodePath.dirname(rcPath), ctx)))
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
      if (ctx.task?.controller.signal.aborted) return cancelled(ctx);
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
        delete slot.borrowed;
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
      payload = JSON.parse(
        await direnv(["export", "json"], {
          cwd: ctx.cwd,
          env: ctx.env,
          signal: ctx.task?.controller.signal,
        }),
      );
    } catch {
      /* Recheck trust even when export fails. */
    }
    if (ctx.task?.controller.signal.aborted) return cancelled(ctx);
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
        profiles = ((await optional(withFsTimeout(NodeFSP.readdir(cache)))) ?? [])
          .map((name) => NodePath.join(cache, name))
          .filter((path) => isNixProfile(root, path))
          .sort();
      }
      const files = await boundedSnapshot(watchedPaths(before.rcPath, [...paths, ...profiles]));
      const observedFiles = new Map(files);
      if (profiles.length > 0) {
        const receiptRoots = await withFsTimeout(direnvReceiptRoots(ctx.env, ctx.cwd));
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
        watchedSignature !== signature(await boundedSnapshot(files.map(([path]) => path))) ||
        !current(ctx, slot, epoch)
      )
        return failure(ctx, "changed", before.rcPath);
      if (ctx.task?.controller.signal.aborted) return cancelled(ctx);
      const delta = Object.freeze(
        Object.fromEntries(
          Object.entries({ ...ctx.unwind, ...ctx.selection, ...payload }).filter(
            ([name]) => !isShellControl(name) && !isReservedBridgeVariable(name),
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
    borrower?: ProbeContext,
  ): Promise<WorkspaceEnvironmentResolution> => {
    const before = await refresh(ctx, slot);
    if (before.status !== "approved") return before;
    if (slots.get(ctx.key)?.slot !== slot || (!slot.flight && slot.signature !== before.signature))
      return failure(ctx, "changed", before.rcPath);
    if (slot.ready) return slot.ready;
    const epoch = slot.epoch;
    if (!slot.flight) {
      const task =
        ctx.task ??
        options.beginTask?.({
          kind: "workspace-environment",
          operation: "export",
          cwd: borrower?.requestedCwd ?? ctx.requestedCwd,
          canonicalCwd: borrower?.cwd ?? ctx.cwd,
          ...(borrower ? { providerRoot: ctx.cwd } : {}),
        });
      const pending = probe({ ...ctx, task }, slot, before)
        .then((value) => {
          const result = task?.controller.signal.aborted ? cancelled(ctx) : value;
          if (task && !ctx.task) {
            if (result.status === "ready") task.finish("succeeded");
            else if (result.status === "error" && result.cancelled) task.finish("cancelled");
            else task.finish("failed", "resolution-failed");
          }
          return result;
        })
        .catch((error: unknown) => {
          if (!ctx.task) task?.finish("failed", "resolution-failed");
          throw error;
        })
        .finally(() => {
          if (slot.flight?.pending === pending) slot.flight = undefined;
        });
      slot.flight = { pending, task };
    }
    const flight = slot.flight;
    const signal = ctx.task?.controller.signal;
    const abort = () => flight.task?.controller.abort();
    if (signal && ctx.task !== flight.task) signal.addEventListener("abort", abort, { once: true });
    const result = await flight.pending.finally(() => signal?.removeEventListener("abort", abort));
    if (result.status === "error" && result.cancelled) ctx.task?.controller.abort();
    if (result.status === "ready" && !current(ctx, slot, epoch))
      return failure(ctx, "changed", before.rcPath);
    return result;
  };

  const resolveLocalRequest = async (request: WorkspaceEnvironmentRequest) => {
    let location: WorkspaceLocation = request;
    try {
      const ctx = await context(request);
      location = ctx;
      return await resolveLocal(ctx, slotFor(ctx));
    } catch {
      return failure(
        location === request ? { ...request, cwd: await canonicalLocation(request.cwd) } : location,
        "probe",
      );
    }
  };

  const prepareBorrow = async (
    ctx: ProbeContext,
    provider: ProbeContext,
    local: Extract<Unready, { status: "not-allowed" }>,
    extraEnvInputs: readonly string[] | undefined,
  ) => {
    if (provider.cwd === ctx.cwd || local.rcPath !== NodePath.join(ctx.cwd, ".envrc")) return;
    const [worktreeCommon, providerCommon] = await Promise.all([
      gitDirectory(ctx.cwd, ctx.host, true, ctx.task?.controller.signal),
      gitDirectory(provider.cwd, ctx.host, true, ctx.task?.controller.signal),
    ]);
    if (worktreeCommon !== providerCommon) return;
    const verifyRegistration = async () => {
      const [worktree, providerRoot] = await Promise.all([
        registeredCheckout(ctx.cwd, worktreeCommon, false),
        registeredCheckout(provider.cwd, worktreeCommon, true),
      ]);
      return worktree && providerRoot;
    };
    if (!(await verifyRegistration())) return;
    const inputs = [...new Set([...conventionalInputs, ...(extraEnvInputs ?? [])])].sort();
    return { inputs, verifyRegistration };
  };

  const borrowWatches = (provider: string, watches: readonly string[], inputs: readonly string[]) =>
    watches
      .filter(
        (path) =>
          path !== provider &&
          inside(provider, path) &&
          !isGeneratedDirenvPath(provider, path) &&
          !inside(NodePath.join(provider, ".git"), path),
      )
      .map((path) => NodePath.relative(provider, path))
      .filter((input) => !inputs.includes(input))
      .sort();

  const borrowKey = (
    provider: ProbeContext,
    source: Ready,
    inputs: string,
    watched: string | undefined,
    rootVars: ReadonlySet<string>,
  ) => JSON.stringify([provider.key, source.generation, inputs, watched, [...rootVars].sort()]);

  const resolveBorrowRequest = async (request: WorkspaceEnvironmentBorrowRequest) => {
    let location: WorkspaceLocation = request;
    try {
      const ctx = await context(request);
      location = ctx;
      const slot = slotFor(ctx);
      const local = await resolveLocal(ctx, slot);
      if (local.status !== "not-allowed") return local;
      const epoch = slot.epoch;
      const provider = await context({ ...request, cwd: request.providerRoot }, ctx);
      const fail = (reason: "borrow" | "changed" | "paths" = "borrow") =>
        failure(ctx, reason, local.rcPath);
      if (!current(ctx, slot, epoch)) return fail("changed");
      slot.providerRoot = provider.cwd;
      const candidate = await prepareBorrow(ctx, provider, local, request.extraEnvInputs);
      if (!candidate) return fail();
      const { inputs, verifyRegistration } = candidate;
      const before = await matchingInputs(provider.cwd, ctx.cwd, inputs);
      if (!before) return fail();
      if (!current(ctx, slot, epoch)) return fail("changed");
      const providerSlot = slotFor(provider);
      const source = await resolveLocal(provider, providerSlot, ctx);
      if (source.status === "error" && source.cancelled) return cancelled(ctx);
      if (source.status !== "ready" || source.rcPath !== NodePath.join(provider.cwd, ".envrc"))
        return fail();

      const watchedInputs = borrowWatches(provider.cwd, providerSlot.watches, inputs);
      const watchedBefore =
        watchedInputs.length === 0
          ? undefined
          : await matchingInputs(provider.cwd, ctx.cwd, watchedInputs, true);
      if (watchedInputs.length > 0 && !watchedBefore) return fail();
      const rootVars = new Set(request.rootVars);
      const windows = HostProcess.Platform.defaultValue() === "win32";
      const isBorrowedBlockedKey = (name: string) =>
        isShellControl(name) ||
        isReservedBridgeVariable(name) ||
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
          verifyRegistration(),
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
      if (ctx.task?.controller.signal.aborted) return cancelled(ctx);
      const key = borrowKey(provider, source, before, watchedBefore, rootVars);
      const generation = NodeCrypto.createHash("sha256")
        .update(
          JSON.stringify([
            slot.id,
            epoch,
            key,
            Object.entries(delta).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
          ]),
        )
        .digest("hex");
      borrowers.set(ctx.cwd, { cwd: request.cwd, providerRoot: provider.cwd });
      slot.borrowed = {
        key,
        providerRoot: provider.cwd,
        generation,
        resolvedAtMs: source.resolvedAtMs,
      };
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
      return failure(
        location === request ? { ...request, cwd: await canonicalLocation(request.cwd) } : location,
        "borrow",
      );
    }
  };

  const publishResolution = async (
    request: WorkspaceEnvironmentRequest,
    pending: Promise<WorkspaceEnvironmentResolution>,
  ) => {
    const resolution = await pending;
    if (request.task?.controller.signal.aborted) return cancelled(resolution);
    if (resolution.status === "error" && resolution.cancelled) return resolution;
    const canonicalCwd = resolution.cwd;
    const source = resolution.status === "ready" ? resolution.source : undefined;
    const generation = resolution.status === "ready" ? resolution.generation : undefined;
    const previous = observed.get(canonicalCwd);
    if (
      previous?.status === resolution.status &&
      previous.source === source &&
      previous.generation === generation
    )
      return resolution;
    const event = Object.freeze({
      canonicalCwd,
      cwd: request.cwd,
      kind: "resolved" as const,
      status: resolution.status,
      ...(source === undefined ? {} : { source }),
      ...(generation === undefined ? {} : { generation }),
    });
    observed.delete(canonicalCwd);
    observed.set(canonicalCwd, event);
    if (observed.size > maxCacheEntries) {
      const oldest = observed.keys().next();
      if (!oldest.done) observed.delete(oldest.value);
    }
    emit(event);
    return resolution;
  };

  const canonicalLocation = async (path: string) => {
    try {
      return await canonicalize(path);
    } catch {
      return canonicalWindowsCachePath(
        path.startsWith("\\\\?\\") || path.startsWith("\\\\.\\") ? path : NodePath.resolve(path),
      );
    }
  };
  const invalidateTargets = (targets: ReadonlyMap<string, string>) => {
    const affected = new Map(targets);
    const matches = (path: string) => {
      for (const target of targets.keys()) if (inside(target, path)) return true;
      return false;
    };
    const add = (canonicalCwd: string, cwd: string) => {
      if (!affected.has(canonicalCwd)) affected.set(canonicalCwd, cwd);
    };
    for (const [canonicalCwd, event] of observed) {
      if (matches(canonicalCwd)) add(canonicalCwd, event.cwd);
    }
    for (const [canonicalCwd, borrower] of borrowers) {
      if (matches(canonicalCwd)) {
        add(canonicalCwd, borrower.cwd);
        borrowers.delete(canonicalCwd);
      } else if (matches(borrower.providerRoot)) {
        add(canonicalCwd, borrower.cwd);
      }
    }
    for (const { cwd, slot } of slots.values()) {
      if (
        (slot.providerRoot !== undefined && matches(slot.providerRoot)) ||
        (slot.borrowed !== undefined && matches(slot.borrowed.providerRoot))
      )
        add(cwd, cwd);
    }
    for (const [key, entry] of slots) {
      if (matches(entry.cwd) || affected.has(entry.cwd)) {
        add(entry.cwd, entry.cwd);
        slots.delete(key);
      }
    }
    for (const canonicalCwd of affected.keys()) observed.delete(canonicalCwd);
    for (const [canonicalCwd, cwd] of affected)
      emit(Object.freeze({ canonicalCwd, cwd, kind: "invalidated" }));
  };

  const invalidate = async (cwd: string, options?: InvalidationOptions) => {
    const canonicalCwd = options?.canonicalCwd ?? (await canonicalLocation(cwd));
    invalidateTargets(new Map([[canonicalCwd, cwd]]));
  };

  const resolve = (request: WorkspaceEnvironmentRequest) =>
    publishResolution(request, resolveLocalRequest(request));
  const resolveWithVerifiedBorrow = (request: WorkspaceEnvironmentBorrowRequest) =>
    publishResolution(request, resolveBorrowRequest(request));
  const resolveWorkspaceEnvironmentForPolicy = async (
    request: WorkspaceEnvironmentPolicyRequest,
  ) => {
    const { providerRoot, ...local } = request;
    if (providerRoot !== undefined && providerRoot !== request.cwd) {
      const [provider, target] = await Promise.all([
        canonicalLocation(providerRoot),
        canonicalLocation(request.cwd),
      ]);
      if (provider !== target) return resolveWithVerifiedBorrow({ ...local, providerRoot });
    }
    return resolve(local);
  };

  const review = async (
    path: string,
    providerRoot?: string,
  ): Promise<WorkspaceEnvironmentReview> => {
    try {
      const rcPath = await canonicalize(path);
      const local = await withFsTimeout(readRc(rcPath, true));
      const summary = {
        rcPath,
        rcRevision: local.rcRevision,
        rcPreview: local.lines.map(redactReviewLine).join("\n"),
        truncated: local.truncated,
      };
      if (providerRoot === undefined) return summary;
      const providerRcPath = await optional(canonicalize(NodePath.join(providerRoot, ".envrc")));
      if (providerRcPath === undefined || providerRcPath === rcPath) return summary;
      const provider = await withFsTimeout(readRc(providerRcPath, true));
      const matchesProvider = local.rcRevision === provider.rcRevision;
      return {
        ...summary,
        providerRcPath,
        matchesProvider,
        ...(matchesProvider ? {} : reviewDiff(local, provider)),
      };
    } catch {
      throw new WorkspaceEnvironmentReviewError();
    }
  };

  const statusOnly = async (ctx: ProbeContext, slot: Slot | undefined) =>
    slot === undefined ? observe(ctx, []) : refresh(ctx, slot);

  const passiveResolution = async (
    request: WorkspaceEnvironmentInspectRequest,
  ): Promise<InspectionResolution> => {
    let ctx: ProbeContext;
    try {
      ctx = await context(request);
    } catch {
      return failure({ ...request, cwd: await canonicalLocation(request.cwd) }, "probe");
    }
    const slot = slots.get(ctx.key)?.slot;
    const local = await statusOnly(ctx, slot);
    if (local.status === "approved") {
      return slot?.signature === local.signature && slot.ready
        ? slot.ready
        : {
            status: "ready",
            source: "approved-local",
            cwd: ctx.cwd,
            rcPath: local.rcPath,
            baselineGeneration: ctx.baselineGeneration,
          };
    }
    if (local.status !== "not-allowed" || request.providerRoot === undefined) return local;
    try {
      const provider = await context({ ...request, cwd: request.providerRoot }, ctx);
      const candidate = await prepareBorrow(ctx, provider, local, request.extraEnvInputs);
      if (!candidate) return local;
      const providerSlot = slots.get(provider.key)?.slot;
      const source = await statusOnly(provider, providerSlot);
      if (source.status !== "approved" || source.rcPath !== NodePath.join(provider.cwd, ".envrc"))
        return local;
      const { inputs, verifyRegistration } = candidate;
      const before = await matchingInputs(provider.cwd, ctx.cwd, inputs);
      if (!before) return local;
      const watchedInputs = borrowWatches(provider.cwd, providerSlot?.watches ?? [], inputs);
      const watched = watchedInputs.length
        ? await matchingInputs(provider.cwd, ctx.cwd, watchedInputs, true)
        : undefined;
      if (watchedInputs.length && watched === undefined) return local;
      if (!(await verifyRegistration())) return local;
      borrowers.set(ctx.cwd, { cwd: request.cwd, providerRoot: provider.cwd });
      const ready = providerSlot?.signature === source.signature ? providerSlot.ready : undefined;
      const cached = slot?.borrowed;
      const cacheIsFresh =
        ready &&
        cached &&
        slots.get(ctx.key)?.slot === slot &&
        slots.get(provider.key)?.slot === providerSlot &&
        cached.key === borrowKey(provider, ready, before, watched, new Set(request.rootVars));
      return {
        status: "ready",
        source: "borrowed-provider",
        cwd: ctx.cwd,
        rcPath: local.rcPath,
        baselineGeneration: ctx.baselineGeneration,
        providerRoot: provider.cwd,
        ...(cacheIsFresh
          ? { generation: cached.generation, resolvedAtMs: cached.resolvedAtMs }
          : {}),
      };
    } catch {
      return local;
    }
  };

  const inspectionOf = async (
    request: WorkspaceEnvironmentInspectRequest,
    resolution: InspectionResolution,
  ): Promise<WorkspaceEnvironmentInspection> => {
    const ready = resolution.status === "ready" ? resolution : undefined;
    const reason = resolution.status === "error" ? resolution.reason : undefined;
    const providerRoot = ready?.providerRoot ?? request.providerRoot;
    const rcPath = "rcPath" in resolution ? resolution.rcPath : undefined;
    return {
      ...(reason === undefined ? {} : { reason }),
      ...(resolution.status === "error" && resolution.cancelled ? { cancelled: true } : {}),
      status: resolution.status,
      cwd: request.cwd,
      canonicalCwd: resolution.cwd,
      ...(rcPath === undefined ? {} : { rcPath }),
      ...(providerRoot === undefined ? {} : { providerRoot }),
      ...(ready === undefined ? {} : { source: ready.source }),
      ...(ready?.generation === undefined ? {} : { generation: ready.generation }),
      ...(ready?.resolvedAtMs === undefined ? {} : { resolvedAtMs: ready.resolvedAtMs }),
      canApprove:
        rcPath !== undefined &&
        (resolution.status === "not-allowed" ||
          resolution.status === "denied" ||
          ready?.source === "borrowed-provider"),
      ...(request.includeReview && rcPath !== undefined
        ? { review: await review(rcPath, providerRoot) }
        : {}),
    };
  };

  const inspect = async (request: WorkspaceEnvironmentInspectRequest) =>
    inspectionOf(request, await passiveResolution(request));

  const resolveInspection = async (request: WorkspaceEnvironmentPolicyRequest) =>
    inspectionOf(
      { ...request, includeReview: false },
      await resolveWorkspaceEnvironmentForPolicy(request),
    );

  const approve = async (request: WorkspaceEnvironmentApproveRequest) => {
    const changed = () => new WorkspaceEnvironmentApprovalError({ reason: "changed" });
    const verify = async (target: string) => {
      const rcPath = request.expectedRcPath;
      if (
        NodePath.basename(rcPath) !== ".envrc" ||
        !(await withFsTimeout(NodeFSP.lstat(target))).isFile() ||
        (await canonicalize(target)) !== rcPath ||
        (await withFsTimeout(readRc(rcPath, false))).rcRevision !== request.expectedRcRevision ||
        (await canonicalize(target)) !== rcPath
      )
        throw changed();
    };
    let ctx: ProbeContext;
    const rcPath = request.expectedRcPath;
    let target: string;
    try {
      ctx = await context(request);
      const observation = await observe(ctx, []);
      if (observation.status === "error" || observation.status === "absent") throw changed();
      target = observation.rcPath;
      await verify(target);
    } catch {
      if (request.task?.controller.signal.aborted) return inspectionOf(request, cancelled(request));
      throw changed();
    }
    if (request.task?.controller.signal.aborted) return inspectionOf(request, cancelled(request));
    try {
      await direnv(["allow", rcPath], { cwd: ctx.cwd, env: ctx.env });
    } catch {
      throw new WorkspaceEnvironmentApprovalError({ reason: "allow-failed" });
    }
    try {
      await verify(target);
    } catch {
      try {
        await direnv(["deny", rcPath], { cwd: ctx.cwd, env: ctx.env });
      } catch {
        // A failed rollback must not preserve the cached environment or report approval.
      }
      await invalidate(request.cwd, { canonicalCwd: ctx.cwd });
      throw changed();
    }
    request.task?.approvalApplied();
    await invalidate(request.cwd, { canonicalCwd: ctx.cwd });
    if (request.task?.controller.signal.aborted) return inspectionOf(request, cancelled(ctx));
    const inspection = await resolveInspection(request);
    if (request.task?.controller.signal.aborted) return inspectionOf(request, cancelled(ctx));
    const { canonicalCwd, cwd, status, source, generation } = inspection;
    emit(
      Object.freeze({
        canonicalCwd,
        cwd,
        kind: "approved",
        status,
        ...(source === undefined ? {} : { source }),
        ...(generation === undefined ? {} : { generation }),
      }),
    );
    return inspection;
  };

  // Owned by the shared resolver, not the socket waiting for the result.
  const updates = new Map<
    string,
    { key: string; pending: Promise<WorkspaceEnvironmentInspection> }
  >();
  const update = async (
    input: WorkspaceEnvironmentPolicyRequest | WorkspaceEnvironmentApproveRequest,
  ) => {
    const { cwd, providerRoot } = input;
    const target = await canonicalLocation(cwd);
    const provider =
      providerRoot && providerRoot !== cwd ? await canonicalLocation(providerRoot) : target;
    const approval = "expectedRcPath" in input ? input : undefined;
    const operation = approval ? "approve" : "reload";
    const key = JSON.stringify([
      operation,
      provider,
      input.baselineGeneration,
      input.selectionVars,
      input.extraEnvInputs,
      input.rootVars,
      approval?.expectedRcPath,
      approval?.expectedRcRevision,
    ]);
    const existing = updates.get(target);
    if (existing?.key === key) {
      const result = await existing.pending;
      return result.cwd === cwd ? result : { ...result, cwd };
    }
    const task = options.beginTask?.({
      kind: "workspace-environment",
      operation,
      cwd,
      canonicalCwd: target,
      providerRoot,
    });
    // A reload invalidates descendants as well. Never detach an export that a launch still awaits.
    const conflictsWithExport = () => {
      for (const entry of slots.values()) {
        if (!entry.slot.flight) continue;
        if (
          inside(target, entry.cwd) ||
          (!approval && provider !== target && inside(provider, entry.cwd))
        )
          return true;
      }
      return false;
    };
    if (existing || conflictsWithExport()) {
      task?.finish("failed", "busy");
      return inspectionOf(input, {
        cwd: target,
        baselineGeneration: input.baselineGeneration,
        status: "error",
        reason: "Another workspace environment update is running.",
      });
    }
    const run = async () => {
      try {
        let result: WorkspaceEnvironmentInspection;
        if (approval) result = await approve({ ...approval, task });
        else {
          const targets = new Map([[target, cwd]]);
          if (providerRoot && provider !== target) targets.set(provider, providerRoot);
          invalidateTargets(targets);
          result = await resolveInspection({ ...input, task });
        }
        if (task?.controller.signal.aborted) {
          task.finish("cancelled");
          return inspectionOf(
            input,
            cancelled({ cwd: target, baselineGeneration: input.baselineGeneration }),
          );
        }
        if (result.status === "error") task?.finish("failed", "resolution-failed");
        else task?.finish("succeeded");
        return result;
      } catch (error) {
        task?.finish(
          "failed",
          isWorkspaceEnvironmentApprovalError(error) ? error.reason : "resolution-failed",
        );
        throw error;
      } finally {
        updates.delete(target);
      }
    };
    const pending = run();
    updates.set(target, { key, pending });
    return pending;
  };

  return {
    resolve,
    resolveWithVerifiedBorrow,
    resolveWorkspaceEnvironmentForPolicy,
    inspect,
    approve: update,
    reload: update,
    invalidate,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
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
    readonly invalidate: (cwd: string, options?: InvalidationOptions) => Effect.Effect<void>;
    readonly resolveWorkspaceEnvironmentForPolicy: (
      request: WorkspaceEnvironmentPolicyRequest,
    ) => Effect.Effect<WorkspaceEnvironmentResolution>;
    readonly inspect: (
      request: WorkspaceEnvironmentInspectRequest,
    ) => Effect.Effect<WorkspaceEnvironmentInspection, WorkspaceEnvironmentReviewError>;
    readonly approve: (
      request: WorkspaceEnvironmentApproveRequest,
    ) => Effect.Effect<WorkspaceEnvironmentInspection, WorkspaceEnvironmentApprovalError>;
    readonly reload: (
      request: WorkspaceEnvironmentPolicyRequest,
    ) => Effect.Effect<WorkspaceEnvironmentInspection>;
    readonly subscribe: (listener: WorkspaceEnvironmentListener) => Effect.Effect<() => void>;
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
        resolveWorkspaceEnvironmentForPolicy: Effect.fn("WorkspaceEnvironment.resolveForPolicy")(
          (request: WorkspaceEnvironmentPolicyRequest) =>
            Effect.promise(() => resolver.resolveWorkspaceEnvironmentForPolicy(request)),
        ),
        inspect: Effect.fn("WorkspaceEnvironment.inspect")(
          (request: WorkspaceEnvironmentInspectRequest) =>
            Effect.tryPromise({
              try: () => resolver.inspect(request),
              catch: () => new WorkspaceEnvironmentReviewError(),
            }),
        ),
        approve: Effect.fn("WorkspaceEnvironment.approve")(
          (request: WorkspaceEnvironmentApproveRequest) =>
            Effect.tryPromise({
              try: () => resolver.approve(request),
              catch: (error) =>
                isWorkspaceEnvironmentApprovalError(error)
                  ? error
                  : new WorkspaceEnvironmentApprovalError({ reason: "allow-failed" }),
            }),
        ),
        reload: Effect.fn("WorkspaceEnvironment.reload")(
          (request: WorkspaceEnvironmentPolicyRequest) =>
            Effect.promise(() => resolver.reload(request)),
        ),
        subscribe: (listener) => Effect.sync(() => resolver.subscribe(listener)),
        invalidate: Effect.fn("WorkspaceEnvironment.invalidate")(
          (cwd: string, options?: InvalidationOptions) =>
            Effect.promise(() => resolver.invalidate(cwd, options)),
        ),
      };
    }),
  );

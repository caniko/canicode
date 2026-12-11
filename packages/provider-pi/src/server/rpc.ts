// Pi frames are LF-delimited with trailing CR stripped; readline also splits U+2028/U+2029 and corrupts them.
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { windowsSystem32Path } from "@t3tools/shared/windowsSystem";
import {
  anchorResolvedExecutablePath,
  applyWindowsPathExtTransform,
  inspectPosixEnvNodeShebang,
  POSIX_VERIFY_ENTERED_DIRECTORY,
  npmShimExecutableAsync,
  readWindowsNpmNodeShim,
  resolveNativeHostInterpreter,
  resolveSpawnCommand,
  SpawnExecutableResolution,
  type ParsedWindowsNpmNodeShim,
} from "@t3tools/shared/shell";
export { readWindowsNpmNodeShim, type ParsedWindowsNpmNodeShim };
import {
  MAX_TOOL_OUTPUT_IMAGES,
  MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH,
} from "@t3tools/shared/toolOutput";

import { signalProcessGroup } from "@t3tools/provider-core/server/processGroup";

export class PiRpcError extends Schema.TaggedError<PiRpcError>()("PiRpcError", {
  operation: Schema.String,
  detail: Schema.optional(Schema.String),
  reason: Schema.optional(Schema.Literals(["not-found", "pinning-rejected"])),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Pi RPC ${this.operation} failed${this.detail === undefined ? "" : `: ${this.detail}`}.`;
  }
}

export class PiRpcTimeoutError extends Schema.TaggedError<PiRpcTimeoutError>()(
  "PiRpcTimeoutError",
  {
    operation: Schema.String,
    timeoutMs: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
  },
) {
  override get message(): string {
    return `Pi RPC ${this.operation} failed: timed out after ${this.timeoutMs}ms.`;
  }
}

export type PiRpcRecord = Record<string, unknown>;

export function piRecordField(input: unknown, key: string): unknown {
  return Predicate.isObject(input) ? input[key] : undefined;
}

export function piRecordString(input: unknown, key: string): string | undefined {
  const value = piRecordField(input, key);
  return Predicate.isString(value) ? value : undefined;
}

export function piRecordNumber(input: unknown, key: string): number | undefined {
  const value = piRecordField(input, key);
  return Predicate.isNumber(value) && Number.isFinite(value) ? value : undefined;
}

// Pi provider names and model ids may both contain "/", so a slug only splits
// reliably through the `{provider, id}` pairs `get_available_models` reported.
export function findReportedPiModel(
  slug: string,
  reportedModels: unknown,
): { provider: string; modelId: string } | undefined {
  if (!Array.isArray(reportedModels)) return undefined;
  for (const model of reportedModels) {
    const provider = piRecordString(model, "provider");
    const modelId = piRecordString(model, "id");
    if (provider !== undefined && modelId !== undefined && `${provider}/${modelId}` === slug)
      return { provider, modelId };
  }
  return undefined;
}

export function resolvePiModelSlug(
  slug: string,
  reportedModels: unknown,
): { provider: string; modelId: string } | null {
  const reported = findReportedPiModel(slug, reportedModels);
  if (reported !== undefined) return reported;
  const separator = slug.indexOf("/");
  if (separator <= 0 || separator === slug.length - 1) return null;
  return { provider: slug.slice(0, separator), modelId: slug.slice(separator + 1) };
}

export interface PiRpcSpawnOptions {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string | undefined;
  readonly env: NodeJS.ProcessEnv;
  /** Live unwound host+instance env used to resolve bare executables without trusting workspace PATH. */
  readonly lookupEnv?: NodeJS.ProcessEnv | undefined;
  /** True when `cwd` is an untrusted workspace directory where Windows cmd.exe searches `cwd` before PATH. */
  readonly untrustedCwd?: boolean | undefined;
  /** Runs immediately before `spawner.spawn` after executable resolution, e.g. to fence physical cwd. */
  readonly beforeSpawn?: Effect.Effect<void, PiRpcError> | undefined;
  readonly expectedCwdIdentity?: string | undefined;
}

export interface PiRpcConnection {
  readonly send: (record: PiRpcRecord) => Effect.Effect<void, PiRpcError>;
  /**
   * Synchronously evaluates `canSend()` and enqueues `record` onto `outgoing` in one atomic step
   * with zero Effect yields between the predicate and enqueue, returning `false` if skipped.
   */
  readonly sendIf?: (
    canSend: () => boolean,
    record: PiRpcRecord,
  ) => Effect.Effect<boolean, PiRpcError>;
  readonly request: (
    record: PiRpcRecord,
    timeoutMs?: number,
  ) => Effect.Effect<unknown, PiRpcError | PiRpcTimeoutError>;
  readonly events: Queue.Queue<PiRpcRecord, PiRpcError>;
  readonly exited: Effect.Effect<number, PiRpcError>;
  readonly isTransportHealthy: () => boolean;
  readonly terminate: Effect.Effect<void>;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const TERMINATION_GRACE = Duration.seconds(1);
const TERMINATION_POLL_INTERVAL = Duration.millis(20);

interface PendingPiRequest {
  readonly deferred: Deferred.Deferred<unknown, PiRpcError>;
}

// MCP duplicates images in model content and CallToolResult; budget both plus bounded overhead.
const MAX_PI_RECORD_CHARS =
  2 * MAX_TOOL_OUTPUT_IMAGES * MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH + 8 * 1024 * 1024;

function makeJsonlFramer() {
  let buffer = "";
  let dropping = false;
  return (chunk: string) => {
    const lines: string[] = [];
    const droppedLengths: number[] = [];
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf("\n", start);
      const end = newline < 0 ? chunk.length : newline;
      if (!dropping) {
        if (buffer.length + end - start > MAX_PI_RECORD_CHARS) {
          droppedLengths.push(buffer.length + end - start);
          buffer = "";
          dropping = true;
        } else {
          buffer += chunk.slice(start, end);
        }
      }
      if (newline < 0) break;
      if (!dropping && buffer.length > 0) {
        lines.push(buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer);
      }
      buffer = "";
      dropping = false;
      start = newline + 1;
    }
    return { lines, droppedLengths };
  };
}

// Report the observed length before LF arrives; an unterminated response can time out first.
const logDroppedPiRecords = (droppedLengths: ReadonlyArray<number>) =>
  Effect.forEach(
    droppedLengths,
    (recordLength) =>
      Effect.logWarning("Dropping oversized pi stdout record.", {
        recordLength,
        maxRecordLength: MAX_PI_RECORD_CHARS,
      }),
    { discard: true },
  );

const UnknownFromJsonString = Schema.fromJsonString(Schema.Unknown);
const decodeJsonLine = Schema.decodeSync(UnknownFromJsonString);
const encodeJsonLine = Schema.encodeSync(UnknownFromJsonString);

const PI_ERROR_DETAIL_MAX_CHARS = 200;

function summarizePiError(error: unknown): string {
  const text = typeof error === "string" ? error : JSON.stringify(error);
  if (text === undefined) return "unknown error";
  return text.length > PI_ERROR_DETAIL_MAX_CHARS
    ? `${text.slice(0, PI_ERROR_DETAIL_MAX_CHARS)}…`
    : text;
}

// Pi 0.84+ may exit 1 during import without any protocol output.
function describePiStdoutClosure(exitCode: number | undefined): string {
  if (exitCode === undefined || !Number.isFinite(exitCode)) {
    return "pi process closed stdout";
  }
  return `pi process exited with code ${exitCode}`;
}

function parsePiRecord(line: string): PiRpcRecord | undefined {
  try {
    const parsed: unknown = decodeJsonLine(line);
    return Predicate.isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * `hasExited` is consulted before each signal. Once the original child is
 * gone its pid/pgid can be recycled by the OS, so escalating blindly could
 * deliver SIGKILL to an unrelated process.
 */
const terminatePiProcess = Effect.fn("PiRpc.terminatePiProcess")(function* (
  kill: (signal: NodeJS.Signals) => boolean,
  hasExited: () => boolean,
  groupGone: () => boolean,
) {
  if (hasExited()) return;
  if (!kill("SIGTERM")) return;
  yield* Effect.sleep(TERMINATION_POLL_INTERVAL).pipe(
    Effect.repeat({ until: groupGone }),
    Effect.timeoutOption(TERMINATION_GRACE),
  );
  if (hasExited()) return;
  kill("SIGKILL");
});

function piLookupEnvValue(
  env: NodeJS.ProcessEnv,
  name: string,
  isWindows: boolean,
): string | undefined {
  if (!isWindows) return env[name];
  const matched = Object.keys(env)
    .sort()
    .find((key) => key.toUpperCase() === name);
  return matched === undefined ? undefined : env[matched];
}

function piPathHasCwdDependentEntry(
  pathValue: string | undefined,
  platform: NodeJS.Platform,
): boolean {
  if (pathValue === undefined) return false;
  if (platform === "win32") {
    if (pathValue.length === 0) return false;
    return pathValue.split(";").some((raw) => {
      const entry = raw.trim().replace(/^"+|"+$/g, "");
      return entry.length > 0 && !/^[a-zA-Z]:[\\/]/.test(entry) && !entry.startsWith("\\\\");
    });
  }
  // On POSIX an explicit empty PATH ("") or any empty/non-absolute segment is cwd-dependent.
  return pathValue.split(":").some((entry) => entry === "" || !entry.startsWith("/"));
}

function piNeedsHostExecutablePinning(
  lookupEnv: NodeJS.ProcessEnv,
  childEnv: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): boolean {
  if (platform === "win32") {
    // Windows libuv search_path checks the child cwd before PATH unless cwd lookup is disabled,
    // so every bare command launch requires strict host resolution on Windows.
    return true;
  }
  const lookupPath = piLookupEnvValue(lookupEnv, "PATH", false);
  const childPath = piLookupEnvValue(childEnv, "PATH", false);
  if (lookupPath !== childPath) {
    return true;
  }
  return (
    piPathHasCwdDependentEntry(lookupPath, platform) ||
    piPathHasCwdDependentEntry(childPath, platform)
  );
}

function isBarePiCommand(command: string, platform: NodeJS.Platform): boolean {
  return platform === "win32"
    ? !/[\\/]/.test(command) && !/^[a-zA-Z]:/.test(command)
    : !command.includes("/");
}

/**
 * Windows libuv `make_program_env` repopulates an omitted `PATH` from the parent process
 * environment even when `extendEnv` is false; supply `PATH=""` explicitly so unwound/workspace
 * deletions stay cleared.
 */
export function withWindowsEmptyPathGuard(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv {
  return platform === "win32" && piLookupEnvValue(env, "PATH", true) === undefined
    ? { ...env, PATH: "" }
    : env;
}

export interface ResolvedPiSpawnTarget {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env?: NodeJS.ProcessEnv;
}

/**
 * Resolves and anchors a bare Pi command strictly against `lookupEnv` whenever the child spawn
 * could otherwise search a workspace `PATH` or child `cwd`, and pins `node` for POSIX
 * `#!/usr/bin/env node` launchers and Windows npm `.cmd` Node shims against `lookupEnv`.
 * Fails closed on any host miss.
 */
export const resolvePiSpawnTarget = Effect.fnUntraced(function* (options: {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly lookupEnv: NodeJS.ProcessEnv;
  readonly env: NodeJS.ProcessEnv;
  readonly cwd?: string | undefined;
  readonly untrustedCwd?: boolean | undefined;
}): Effect.fn.Return<ResolvedPiSpawnTarget, PiRpcError> {
  const platform = yield* HostProcess.Platform;
  const needsPinning = piNeedsHostExecutablePinning(options.lookupEnv, options.env, platform);
  const resolveExecutable = yield* SpawnExecutableResolution;
  const isBareCommand = isBarePiCommand(options.command, platform);
  let spawnTarget = options.command;
  if (isBareCommand && needsPinning) {
    const resolved = yield* Effect.promise(async () =>
      resolveExecutable(options.command, platform, options.lookupEnv),
    );
    if (resolved === undefined) {
      return yield* new PiRpcError({
        operation: "spawn",
        reason: "not-found",
        detail: `Command not found: ${options.command}`,
      });
    }
    spawnTarget = anchorResolvedExecutablePath(resolved, platform);
  } else if (platform !== "win32" && !isBareCommand) {
    // S184: Anchor explicit relative POSIX targets against child spawn cwd independently of
    // interpreter pinning so AgentScope/systemd-run never resolves them against server cwd.
    spawnTarget = anchorResolvedExecutablePath(spawnTarget, platform, options.cwd);
  }

  if (platform === "win32" && needsPinning) {
    const windowsEnvDiverges =
      piLookupEnvValue(options.lookupEnv, "PATH", true) !==
        piLookupEnvValue(options.env, "PATH", true) ||
      piLookupEnvValue(options.lookupEnv, "PATHEXT", true) !==
        piLookupEnvValue(options.env, "PATHEXT", true) ||
      piPathHasCwdDependentEntry(piLookupEnvValue(options.env, "PATH", true), "win32");
    const windowsPinningContext = windowsEnvDiverges || options.untrustedCwd === true;
    // Anchor against the child spawn cwd using Windows path semantics so root-relative
    // (`\bin\pi.cmd`) and drive-relative (`D:bin\pi.cmd`) paths resolve on the spawn cwd's drive.
    let inspectPath = anchorResolvedExecutablePath(spawnTarget, "win32", options.cwd);
    if (/^[a-zA-Z]:(?![\\/])/.test(inspectPath)) {
      if (windowsPinningContext) {
        return yield* new PiRpcError({
          operation: "spawn",
          reason: "pinning-rejected",
          detail: `Windows launcher "${spawnTarget}" cannot be inspected or safely host-pinned under a workspace environment.`,
        });
      }
      return { command: spawnTarget, args: options.args };
    }
    // Expand PATHEXT on extensionless explicit Windows paths BEFORE classifying batch wrappers so
    // explicit paths (`C:\Tools\pi`) cannot expand to `.cmd`/`.bat` later in `resolveSpawnCommand`.
    const pathExtList = (
      piLookupEnvValue(options.lookupEnv, "PATHEXT", true) ?? ".COM;.EXE;.BAT;.CMD"
    )
      .split(";")
      .map((ext) => ext.trim().toLowerCase())
      .filter((ext) => ext.startsWith(".") && ext.length > 1);
    const hasPathExt = pathExtList.some((ext) => inspectPath.toLowerCase().endsWith(ext));
    if (!isBareCommand && !hasPathExt) {
      const expandedExplicit = yield* Effect.promise(async () =>
        resolveExecutable(inspectPath, "win32", options.lookupEnv),
      );
      if (expandedExplicit !== undefined) {
        inspectPath = anchorResolvedExecutablePath(expandedExplicit, "win32", options.cwd);
        spawnTarget = inspectPath;
      }
    }
    const isBatchWrapper = /\.(?:cmd|bat)$/i.test(inspectPath);
    const nativeExe = yield* Effect.promise(() => npmShimExecutableAsync(inspectPath)).pipe(
      Effect.timeoutOption("5 seconds"),
      Effect.map(Option.getOrUndefined),
    );
    if (nativeExe !== undefined) {
      return { command: nativeExe, args: options.args };
    }
    const nodeShim = yield* Effect.promise(() => readWindowsNpmNodeShim(inspectPath)).pipe(
      Effect.timeoutOption("5 seconds"),
      Effect.map(Option.getOrUndefined),
    );
    if (nodeShim !== undefined) {
      const childEnv = nodeShim.stripJsFromPathExt
        ? applyWindowsPathExtTransform(options.env, nodeShim.pathExtTrailingWhitespace)
        : options.env;
      const envField = childEnv === options.env ? {} : { env: childEnv };
      if (nodeShim.bundledNode !== undefined) {
        return {
          command: nodeShim.bundledNode,
          args: [nodeShim.scriptPath, ...options.args],
          ...envField,
        };
      }
      const nodeLookupEnv = nodeShim.stripJsFromPathExt
        ? applyWindowsPathExtTransform(options.lookupEnv, nodeShim.pathExtTrailingWhitespace)
        : options.lookupEnv;
      // S335: Prefer native `.exe`/`.com` Node interpreters first so an earlier `node.cmd` shim on
      // PATH does not shadow a usable `node.exe` later on PATH (matching ClaudeTextGeneration S307).
      const resolvedNativeNode = yield* Effect.promise(async () =>
        resolveNativeHostInterpreter(
          nodeShim.nodeExecutable,
          platform,
          nodeLookupEnv,
          resolveExecutable,
        ),
      );
      const resolvedNode =
        resolvedNativeNode ??
        (yield* Effect.promise(async () =>
          resolveExecutable(nodeShim.nodeExecutable, platform, nodeLookupEnv),
        ));
      if (resolvedNode === undefined) {
        return yield* new PiRpcError({
          operation: "spawn",
          reason: "pinning-rejected",
          detail: `Command not found: ${nodeShim.nodeExecutable}`,
        });
      }
      let pinnedNode = anchorResolvedExecutablePath(resolvedNode, platform);
      if (/\.(?:cmd|bat)$/i.test(pinnedNode)) {
        const unwrappedNode = yield* Effect.promise(() => npmShimExecutableAsync(pinnedNode)).pipe(
          Effect.timeoutOption("5 seconds"),
          Effect.map(Option.getOrUndefined),
        );
        if (unwrappedNode !== undefined) {
          pinnedNode = anchorResolvedExecutablePath(unwrappedNode, platform);
        }
      }
      if (windowsPinningContext && !/\.(?:exe|com)$/i.test(pinnedNode)) {
        return yield* new PiRpcError({
          operation: "spawn",
          reason: "pinning-rejected",
          detail: `Resolved Windows Node interpreter "${pinnedNode}" is not a native executable and cannot be safely host-pinned under a workspace environment.`,
        });
      }
      return {
        command: pinnedNode,
        args: [nodeShim.scriptPath, ...options.args],
        ...envField,
      };
    }
    if (isBatchWrapper && windowsPinningContext) {
      return yield* new PiRpcError({
        operation: "spawn",
        reason: "pinning-rejected",
        detail: `Unrecognized Windows batch wrapper "${spawnTarget}" cannot be safely host-pinned under a workspace environment.`,
      });
    }
  }

  if (platform !== "win32" && (needsPinning || options.cwd !== undefined)) {
    // Inspect the exact cwd-relative target systemd will receive. For an unpinned bare command,
    // inspect the host PATH hit without changing the command we spawn.
    let inspectTarget: string | undefined;
    if (isBarePiCommand(spawnTarget, platform)) {
      const resolvedBare = yield* Effect.promise(async () =>
        resolveExecutable(spawnTarget, platform, options.lookupEnv),
      );
      if (resolvedBare !== undefined) {
        inspectTarget = anchorResolvedExecutablePath(resolvedBare, platform);
      }
    } else {
      inspectTarget = anchorResolvedExecutablePath(spawnTarget, platform, options.cwd);
    }
    if (inspectTarget !== undefined) {
      const shebang = yield* Effect.promise(() =>
        inspectPosixEnvNodeShebang(inspectTarget, platform),
      );
      if (shebang.kind === "unsupported-env" && (needsPinning || shebang.cwdRelative === true)) {
        return yield* new PiRpcError({
          operation: "spawn",
          reason: "pinning-rejected",
          detail: shebang.reason,
        });
      }
      if (needsPinning && shebang.kind === "node") {
        const resolvedNode = yield* Effect.promise(() =>
          resolveNativeHostInterpreter("node", platform, options.lookupEnv, resolveExecutable),
        );
        if (resolvedNode === undefined) {
          return yield* new PiRpcError({
            operation: "spawn",
            reason: "pinning-rejected",
            detail: "Command not found: node",
          });
        }
        return {
          command: resolvedNode,
          args: [...shebang.args, shebang.scriptPath ?? inspectTarget, ...options.args],
        };
      }
    }
    return {
      command: needsPinning && inspectTarget !== undefined ? inspectTarget : spawnTarget,
      args: options.args,
    };
  }

  return { command: spawnTarget, args: options.args };
});

export const makePiRpcConnection = Effect.fnUntraced(function* (options: PiRpcSpawnOptions) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const scope = yield* Effect.scope;

  const resolvedTarget: ResolvedPiSpawnTarget =
    options.lookupEnv === undefined
      ? {
          command:
            platform !== "win32" && !isBarePiCommand(options.command, platform)
              ? anchorResolvedExecutablePath(options.command, platform, options.cwd)
              : options.command,
          args: options.args,
        }
      : yield* resolvePiSpawnTarget({
          command: options.command,
          args: options.args,
          lookupEnv: options.lookupEnv,
          env: options.env,
          ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
          ...(options.untrustedCwd === undefined ? {} : { untrustedCwd: options.untrustedCwd }),
        });

  const spawnCommand = yield* resolveSpawnCommand(
    resolvedTarget.command,
    [...resolvedTarget.args],
    {
      env: options.lookupEnv ?? options.env,
    },
  ).pipe(Effect.mapError((cause) => new PiRpcError({ operation: "spawn", cause })));
  const spawnEnv = withWindowsEmptyPathGuard(resolvedTarget.env ?? options.env, platform);
  if (options.beforeSpawn !== undefined) {
    yield* options.beforeSpawn;
  }
  const expectedCwdIdentity = platform === "win32" ? undefined : options.expectedCwdIdentity;
  const launch =
    expectedCwdIdentity === undefined
      ? spawnCommand
      : {
          command: "/bin/sh",
          args: [
            "-c",
            `${POSIX_VERIFY_ENTERED_DIRECTORY}\nexec "$@"`,
            "t3-pi",
            expectedCwdIdentity,
            spawnCommand.command,
            ...spawnCommand.args,
          ],
          shell: false,
        };
  const child = yield* spawner
    .spawn(
      ChildProcess.make(launch.command, launch.args, {
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        env: spawnEnv,
        extendEnv: false,
        shell: launch.shell,
        detached: platform !== "win32",
        // On stdin EOF Pi quits without its SIGTERM handler, so the later SIGTERM kills it mid-cleanup.
        stdin: { stream: "pipe", endOnDone: false },
      }),
    )
    .pipe(Effect.mapError((cause) => new PiRpcError({ operation: "spawn", cause })));

  let childExited = false;
  let diagnosingStdoutClose = false;
  let transportFailed = false;

  const killProcessGroup = (signal: NodeJS.Signals): boolean => {
    try {
      if (platform === "win32") {
        process.kill(Number(child.pid), signal);
      } else {
        signalProcessGroup(Number(child.pid), signal);
      }
      return true;
    } catch {
      return false;
    }
  };

  const hasExited = (): boolean => {
    if (childExited) return true;
    try {
      if (platform === "win32") process.kill(Number(child.pid), 0);
      else signalProcessGroup(Number(child.pid), 0);
      return false;
    } catch {
      return true;
    }
  };

  // EPERM means a group member is still alive, so only ESRCH ends the SIGTERM grace early.
  const processGroupGone = (): boolean => {
    try {
      signalProcessGroup(Number(child.pid), 0);
      return false;
    } catch (cause) {
      return (cause as NodeJS.ErrnoException | undefined)?.code === "ESRCH";
    }
  };

  // Windows process.kill leaves extension children and pipes alive; taskkill /T reaps the tree.
  const terminateWindowsTree = Effect.gen(function* () {
    if (hasExited()) return;
    const taskkill = yield* spawner.spawn(
      ChildProcess.make(windowsSystem32Path(yield* HostProcess.Environment, "taskkill.exe"), [
        "/PID",
        String(child.pid),
        "/T",
        "/F",
      ]),
    );
    yield* taskkill.exitCode;
  }).pipe(Effect.scoped, Effect.ignore);

  const terminateProcess =
    platform === "win32"
      ? terminateWindowsTree
      : terminatePiProcess(killProcessGroup, hasExited, processGroupGone);

  // Register teardown immediately after spawn so interrupted setup cannot leak a detached process.
  yield* Scope.addFinalizer(scope, terminateProcess.pipe(Effect.ignore, Effect.uninterruptible));

  const pendingRequests = new Map<string, PendingPiRequest>();
  const events = yield* Queue.unbounded<PiRpcRecord, PiRpcError>();
  const outgoing = yield* Queue.unbounded<Uint8Array, PiRpcError>();
  const transportDown = yield* Deferred.make<never, PiRpcError>();
  const exitDeferred = yield* Deferred.make<number, PiRpcError>();
  let nextRequestId = 0;

  const failTransport = Effect.fn("PiRpc.failTransport")(function* (error: PiRpcError) {
    transportFailed = true;
    const claimed = yield* Deferred.fail(transportDown, error);
    if (!claimed) return;
    for (const [key, pending] of pendingRequests) {
      pendingRequests.delete(key);
      yield* Deferred.fail(pending.deferred, error);
    }
    yield* Queue.fail(outgoing, error);
    yield* Queue.fail(events, error);
  });

  const routeRecord =
    /* Protocol records and writes include streaming deltas; avoid a span per record. */
    Effect.fnUntraced(function* (record: PiRpcRecord) {
      if (record["type"] === "response" && typeof record["id"] === "string") {
        const pending = pendingRequests.get(record["id"]);
        if (pending !== undefined) {
          pendingRequests.delete(record["id"]);
          if (record["success"] === true) {
            yield* Deferred.succeed(pending.deferred, record["data"]);
          } else {
            yield* Deferred.fail(
              pending.deferred,
              new PiRpcError({
                operation: String(record["command"] ?? "request"),
                detail: summarizePiError(record["error"]),
                ...(record["error"] === undefined ? {} : { cause: record["error"] }),
              }),
            );
          }
          return;
        }
      }
      yield* Queue.offer(events, record);
    });

  // Watch exit before reading stdout so immediate crashes populate exitDeferred for diagnosis.
  yield* child.exitCode.pipe(
    Effect.matchEffect({
      onFailure: (cause) =>
        Effect.suspend(() => {
          childExited = true;
          return Deferred.fail(exitDeferred, new PiRpcError({ operation: "exit", cause }));
        }),
      onSuccess: (code) =>
        Effect.suspend(() => {
          childExited = true;
          return Deferred.succeed(exitDeferred, Number(code));
        }),
    }),
    Effect.forkIn(scope),
  );

  yield* Effect.gen(function* () {
    const frame = makeJsonlFramer();
    yield* child.stdout.pipe(
      Stream.decodeText(),
      Stream.runForEach((chunk) =>
        Effect.gen(function* () {
          const { lines, droppedLengths } = frame(chunk);
          yield* logDroppedPiRecords(droppedLengths);
          for (const line of lines) {
            const record = parsePiRecord(line);
            if (record === undefined) {
              yield* Effect.logDebug("Dropping non-JSON pi stdout line.", {
                lineLength: line.length,
              });
              continue;
            }
            yield* routeRecord(record);
          }
        }),
      ),
    );
    const flushed = frame("\n");
    yield* logDroppedPiRecords(flushed.droppedLengths);
    for (const line of flushed.lines) {
      const trailing = parsePiRecord(line);
      if (trailing !== undefined) yield* routeRecord(trailing);
    }
  }).pipe(
    Effect.matchCauseEffect({
      onFailure: (cause) => failTransport(new PiRpcError({ operation: "read", cause })),
      // The enclosing operation owns the span for this inline handler.
      onSuccess: Effect.fnUntraced(function* () {
        // Claim stdout-close diagnosis before waiting so broken stdin cannot replace the exit error.
        diagnosingStdoutClose = true;
        const polled = yield* Deferred.poll(exitDeferred);
        const maybeExitCode = Option.isSome(polled)
          ? yield* polled.value.pipe(
              Effect.asSome,
              Effect.orElseSucceed(() => Option.none<number>()),
            )
          : yield* Deferred.await(exitDeferred).pipe(
              Effect.timeoutOption(Duration.millis(250)),
              // Stdout-close waits need wall time; TestClock would strand Stop-with-restart without an exit.
              Effect.provideService(Clock.Clock, Clock.Clock.defaultValue()),
              Effect.orElseSucceed(() => Option.none<number>()),
            );
        return yield* failTransport(
          new PiRpcError({
            operation: "read",
            detail: describePiStdoutClosure(
              Option.isSome(maybeExitCode) ? maybeExitCode.value : undefined,
            ),
          }),
        );
      }),
    }),
    Effect.forkIn(scope),
  );

  yield* child.stderr.pipe(
    Stream.decodeText(),
    Stream.runForEach((chunk) =>
      chunk.trim().length === 0
        ? Effect.void
        : // Log stderr length only; unbounded text may contain credentials or prompts.
          Effect.logDebug("pi stderr", { stderrLength: chunk.length }),
    ),
    Effect.ignore,
    Effect.forkIn(scope),
  );

  // Start the reader first so stdout-close diagnosis can win over broken-pipe stdin.
  yield* Stream.fromQueue(outgoing).pipe(
    Stream.run(child.stdin),
    Effect.catchCause((cause) =>
      diagnosingStdoutClose
        ? Effect.void
        : failTransport(new PiRpcError({ operation: "write", cause })),
    ),
    Effect.forkIn(scope),
  );

  const sendIf = (
    canSend: () => boolean,
    record: PiRpcRecord,
  ): Effect.Effect<boolean, PiRpcError> =>
    Effect.suspend(() => {
      if (!canSend()) return Effect.succeed(false);
      const accepted = Queue.offerUnsafe(
        outgoing,
        new TextEncoder().encode(`${encodeJsonLine(record)}\n`),
      );
      if (!accepted) {
        return Deferred.await(transportDown).pipe(Effect.as(false));
      }
      return Effect.succeed(true);
    });

  const send =
    /* Protocol records and writes include streaming deltas; avoid a span per record. */
    Effect.fnUntraced(function* (record: PiRpcRecord): Effect.fn.Return<void, PiRpcError> {
      yield* sendIf(() => true, record);
    });

  const request = Effect.fn("PiRpc.request")(function* (
    record: PiRpcRecord,
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  ): Effect.fn.Return<unknown, PiRpcError | PiRpcTimeoutError> {
    const id = `t3-${nextRequestId++}`;
    const deferred = yield* Deferred.make<unknown, PiRpcError>();
    pendingRequests.set(id, { deferred });
    yield* send({ ...record, id }).pipe(
      Effect.tapError(() => Effect.sync(() => pendingRequests.delete(id))),
    );
    return yield* Effect.raceFirst(Deferred.await(deferred), Deferred.await(transportDown)).pipe(
      Effect.timeoutOrElse({
        duration: Duration.millis(timeoutMs),
        orElse: () =>
          Effect.fail(
            new PiRpcTimeoutError({
              operation: String(record["type"] ?? "request"),
              timeoutMs,
            }),
          ),
      }),
      Effect.onInterrupt(() => Effect.sync(() => pendingRequests.delete(id))),
      Effect.onError(() => Effect.sync(() => pendingRequests.delete(id))),
    );
  });

  return {
    send,
    sendIf,
    request,
    events,
    exited: Deferred.await(exitDeferred),
    isTransportHealthy: () => !transportFailed && !childExited && !diagnosingStdoutClose,
    terminate: failTransport(
      new PiRpcError({ operation: "terminate", detail: "pi process was stopped" }),
    ).pipe(Effect.andThen(terminateProcess), Effect.ignore, Effect.uninterruptible),
  } satisfies PiRpcConnection;
});

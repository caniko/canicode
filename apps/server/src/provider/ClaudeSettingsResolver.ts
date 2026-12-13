// @effect-diagnostics nodeBuiltinImport:off -- Worker thread isolates Claude SDK's synchronous settings filesystem reads from the main event loop.
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeWorkerThreads from "node:worker_threads";
import {
  resolveSettings as resolveClaudeSettings,
  type ResolvedSettings,
  type ResolveSettingsOptions,
  type SettingSource,
} from "@anthropic-ai/claude-agent-sdk";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { readBoundedRegularFileDetailed } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { fromLenientJson } from "@t3tools/shared/schemaJson";

export class ClaudeSettingsResolveError extends Schema.TaggedError<ClaudeSettingsResolveError>()(
  "ClaudeSettingsResolveError",
  {
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

const MAX_SETTINGS_FILE_BYTES = 1024 * 1024;
const MAX_IDLE_WORKERS = 2;
const WORKER_IDLE_TIMEOUT_MS = 30_000;
const decodeLenientJsonRecord = Schema.decodeUnknownSync(
  fromLenientJson(Schema.Record(Schema.String, Schema.Unknown)),
);

const workerSource = `
const { parentPort, workerData } = require("node:worker_threads");
let sdkPromise;
const loadSdk = () => {
  if (!sdkPromise) sdkPromise = import(workerData.sdkModuleUrl);
  return sdkPromise;
};
parentPort.on("message", async (request) => {
  try {
    const sdk = await loadSdk();
    const resolved = await sdk.resolveSettings(request.options);
    parentPort.postMessage({ id: request.id, ok: true, resolved });
  } catch (error) {
    parentPort.postMessage({
      id: request.id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
});
`;

let cachedSdkModuleUrl: string | null | undefined;
function resolveClaudeSdkModuleUrl(): string | null {
  if (cachedSdkModuleUrl !== undefined) return cachedSdkModuleUrl;
  try {
    const resolved = import.meta.resolve?.("@anthropic-ai/claude-agent-sdk");
    if (typeof resolved === "string" && resolved.length > 0) {
      cachedSdkModuleUrl = resolved;
      return cachedSdkModuleUrl;
    }
  } catch {
    /* Fall back to createRequire resolution. */
  }
  try {
    const req = NodeModule.createRequire(import.meta.url);
    const resolvedPath = req.resolve("@anthropic-ai/claude-agent-sdk");
    cachedSdkModuleUrl = NodeURL.pathToFileURL(resolvedPath).href;
    return cachedSdkModuleUrl;
  } catch {
    cachedSdkModuleUrl = null;
    return null;
  }
}

interface IdleWorker {
  readonly worker: NodeWorkerThreads.Worker;
  cancelEviction(): void;
}

const idleWorkers: Array<IdleWorker> = [];
let nextRequestId = 1;

function acquireWorker(sdkModuleUrl: string): NodeWorkerThreads.Worker {
  const entry = idleWorkers.pop();
  if (entry !== undefined) {
    entry.cancelEviction();
    return entry.worker;
  }
  const worker = new NodeWorkerThreads.Worker(workerSource, {
    eval: true,
    env: NodeWorkerThreads.SHARE_ENV,
    workerData: { sdkModuleUrl },
  });
  worker.unref();
  return worker;
}

function releaseWorker(worker: NodeWorkerThreads.Worker): void {
  if (idleWorkers.length >= MAX_IDLE_WORKERS) {
    void worker.terminate();
    return;
  }
  const evict = () => {
    entry.cancelEviction();
    const index = idleWorkers.indexOf(entry);
    if (index >= 0) idleWorkers.splice(index, 1);
  };
  // @effect-diagnostics-next-line globalTimers:off -- Unref'd idle eviction timer for settings worker pool.
  const idleTimer = setTimeout(() => {
    evict();
    void worker.terminate();
  }, WORKER_IDLE_TIMEOUT_MS);
  idleTimer.unref();
  const entry: IdleWorker = {
    worker,
    cancelEviction() {
      clearTimeout(idleTimer);
      worker.off("exit", evict);
      worker.off("error", evict);
    },
  };
  worker.once("exit", evict);
  worker.once("error", evict);
  idleWorkers.push(entry);
}

function isMockedResolveSettings(): boolean {
  return (
    typeof resolveClaudeSettings === "function" &&
    "mock" in (resolveClaudeSettings as unknown as Record<string, unknown>)
  );
}

/**
 * Runs Claude SDK's `resolveSettings` off the main Node event loop in a dedicated worker thread
 * (falling back directly when `resolveSettings` is a Vitest mock) under a hard timeout so
 * synchronous `readFileSync` calls inside SDK 0.3.x can never block server timers or requests.
 */
export const resolveClaudeSettingsOffMainThread = (
  options: ResolveSettingsOptions,
  timeoutMs = 2_000,
): Effect.Effect<ResolvedSettings, ClaudeSettingsResolveError> =>
  Effect.suspend(() => {
    if (isMockedResolveSettings()) {
      return Effect.tryPromise({
        try: () => resolveClaudeSettings(options),
        catch: (cause) =>
          new ClaudeSettingsResolveError({
            detail: `Failed to resolve Claude settings: ${cause instanceof Error ? cause.message : String(cause)}`,
            cause,
          }),
      }).pipe(
        Effect.timeoutOption(`${timeoutMs} millis`),
        Effect.flatMap(
          Option.match({
            onNone: () =>
              Effect.fail(
                new ClaudeSettingsResolveError({
                  detail: `Timed out resolving Claude settings after ${timeoutMs}ms.`,
                }),
              ),
            onSome: Effect.succeed,
          }),
        ),
      );
    }

    const sdkModuleUrl = resolveClaudeSdkModuleUrl();
    if (sdkModuleUrl === null) {
      return Effect.tryPromise({
        try: () => resolveClaudeSettings(options),
        catch: (cause) =>
          new ClaudeSettingsResolveError({
            detail: `Failed to resolve Claude settings: ${cause instanceof Error ? cause.message : String(cause)}`,
            cause,
          }),
      }).pipe(
        Effect.timeoutOption(`${timeoutMs} millis`),
        Effect.flatMap(
          Option.match({
            onNone: () =>
              Effect.fail(
                new ClaudeSettingsResolveError({
                  detail: `Timed out resolving Claude settings after ${timeoutMs}ms.`,
                }),
              ),
            onSome: Effect.succeed,
          }),
        ),
      );
    }

    return Effect.callback<ResolvedSettings, ClaudeSettingsResolveError>((resume) => {
      let settled = false;
      let worker: NodeWorkerThreads.Worker;
      try {
        worker = acquireWorker(sdkModuleUrl);
      } catch (cause) {
        resume(
          Effect.fail(
            new ClaudeSettingsResolveError({
              detail: `Failed to start Claude settings worker: ${cause instanceof Error ? cause.message : String(cause)}`,
              cause,
            }),
          ),
        );
        return;
      }

      const id = nextRequestId++;
      const cleanupListeners = () => {
        worker.off("message", onMessage);
        worker.off("error", onError);
        worker.off("exit", onExit);
      };
      const finishFailure = (detail: string, cause?: Error) => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        if (cause) void worker.terminate();
        resume(Effect.fail(new ClaudeSettingsResolveError({ detail, cause })));
      };

      const onMessage = (message: {
        readonly id?: number;
        readonly ok?: boolean;
        readonly resolved?: ResolvedSettings;
        readonly error?: string;
      }) => {
        if (message.id !== id || settled) return;
        settled = true;
        cleanupListeners();
        releaseWorker(worker);
        if (message.ok === true && message.resolved !== undefined) {
          resume(Effect.succeed(message.resolved));
        } else {
          resume(
            Effect.fail(
              new ClaudeSettingsResolveError({
                detail: message.error ?? "Failed to resolve Claude settings in worker.",
              }),
            ),
          );
        }
      };
      const onError = (error: Error) => {
        finishFailure(`Claude settings worker error: ${error.message}`, error);
      };
      const onExit = (code: number) => {
        finishFailure(`Claude settings worker exited with code ${code}.`);
      };

      worker.on("message", onMessage);
      worker.on("error", onError);
      worker.on("exit", onExit);

      worker.postMessage({ id, options }, undefined);

      return Effect.sync(() => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        void worker.terminate();
      });
    }).pipe(
      Effect.timeoutOption(`${timeoutMs} millis`),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(
              new ClaudeSettingsResolveError({
                detail: `Timed out resolving Claude settings after ${timeoutMs}ms.`,
              }),
            ),
          onSome: Effect.succeed,
        }),
      ),
    );
  });

function claudeManagedSettingsDirectory(platform: NodeJS.Platform): string {
  switch (platform) {
    case "darwin":
      return "/Library/Application Support/ClaudeCode";
    case "win32":
      return "C:\\Program Files\\ClaudeCode";
    default:
      return "/etc/claude-code";
  }
}

async function readSettingsFilePresence(filePath: string): Promise<"empty" | "present" | "failed"> {
  const result = await readBoundedRegularFileDetailed(filePath, MAX_SETTINGS_FILE_BYTES);
  if (result.status === "not-found") return "empty";
  if (result.status !== "ok") return "failed";
  try {
    return Object.keys(decodeLenientJsonRecord(result.content)).length === 0 ? "empty" : "present";
  } catch {
    return "failed";
  }
}

function resolveDefaultUserClaudeConfigDir(
  userHomeDir: string | undefined,
  pathApi: typeof NodePath.posix | typeof NodePath.win32,
): string {
  const configured = process.env.CLAUDE_CONFIG_DIR?.trim();
  return configured && configured.length > 0
    ? configured
    : pathApi.join(userHomeDir ?? NodeOS.homedir(), ".claude");
}

// The SDK omits empty sources as well as schema-rejected sources. Record which
// nonempty files must show up in the SDK's reported settings before trusting its merge.
export const preflightClaudeSettingsSources = Effect.fn("ClaudeSettingsResolver.preflightSources")(
  function* (input: {
    readonly settingSources: ReadonlyArray<SettingSource>;
    readonly cwd: string | null;
    readonly localDirectory: string | null;
    readonly includeUserSource: boolean;
    readonly userHomeDir?: string | undefined;
    readonly platform?: NodeJS.Platform | undefined;
    readonly timeoutMs?: number | undefined;
  }) {
    if (isMockedResolveSettings()) {
      return { expected: new Set<SettingSource | "managed">(), rootLocal: false };
    }
    const platform = input.platform ?? (yield* HostProcess.Platform);
    const pathApi = platform === "win32" ? NodePath.win32 : NodePath.posix;
    const candidateFiles: Array<{
      readonly source: SettingSource | "managed" | "rootLocal";
      readonly path: string;
    }> = [];
    const managedDir = claudeManagedSettingsDirectory(platform);
    candidateFiles.push({
      source: "managed",
      path: pathApi.join(managedDir, "managed-settings.json"),
    });

    if (input.includeUserSource && input.settingSources.includes("user")) {
      const configDir = resolveDefaultUserClaudeConfigDir(input.userHomeDir, pathApi);
      candidateFiles.push({ source: "user", path: pathApi.join(configDir, "settings.json") });
    }
    const cwd = input.cwd ?? process.cwd();
    if (input.settingSources.includes("project")) {
      candidateFiles.push({
        source: "project",
        path: pathApi.join(cwd, ".claude", "settings.json"),
      });
    }
    if (input.settingSources.includes("local")) {
      candidateFiles.push({
        source: "local",
        path: pathApi.join(cwd, ".claude", "settings.local.json"),
      });
    }
    if (
      input.localDirectory !== null &&
      input.localDirectory !== input.cwd &&
      input.settingSources.includes("local")
    ) {
      candidateFiles.push({
        source: "rootLocal",
        path: pathApi.join(input.localDirectory, ".claude", "settings.local.json"),
      });
    }

    const timeoutMs = input.timeoutMs ?? 2_000;
    return yield* Effect.tryPromise({
      try: async () => {
        const dropInDir = pathApi.join(managedDir, "managed-settings.d");
        try {
          const entries = await NodeFSP.readdir(dropInDir, { withFileTypes: true });
          for (const entry of entries) {
            if (entry.name.endsWith(".json")) {
              candidateFiles.push({ source: "managed", path: pathApi.join(dropInDir, entry.name) });
            }
          }
        } catch (error) {
          const code =
            typeof error === "object" && error !== null
              ? (error as { readonly code?: unknown }).code
              : undefined;
          if (code !== "ENOENT" && code !== "ENOTDIR") {
            return undefined;
          }
        }
        const results = await Promise.all(
          candidateFiles.map(async ({ source, path }) => ({
            source,
            presence: await readSettingsFilePresence(path),
          })),
        );
        const expected = new Set<SettingSource | "managed">();
        let rootLocal = false;
        for (const { source, presence } of results) {
          if (presence === "failed") return undefined;
          if (presence !== "present") continue;
          if (source === "rootLocal") rootLocal = true;
          else expected.add(source);
        }
        return { expected, rootLocal };
      },
      catch: () => new ClaudeSettingsResolveError({ detail: "Settings preflight failed." }),
    }).pipe(
      Effect.orElseSucceed(() => undefined),
      Effect.timeoutOption(`${timeoutMs} millis`),
      Effect.map(Option.getOrUndefined),
    );
  },
);

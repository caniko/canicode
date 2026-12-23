#!/usr/bin/env node
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { bounded, setting } from "./runtime.ts";

export const PINNED_POLICY_V2_ERROR = "Canicode upstream requires a policyVersion 2 package pin";

const CANICODE_REMOTE_URL = "https://github.com/caniko/canicode.git";
const FETCH_ARGS = ["fetch", "--no-tags", "--no-write-fetch-head", "--atomic", "--prune"] as const;
const STABLE_SEMVER_TAG_RE = /^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const LOCK_WAIT_SECONDS = "720";
const LOCK_BUSY_EXIT_CODE = 75;
const MAX_CAPTURE_BUFFER = 64 * 1024 * 1024;

const decodeJsonUnknown = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

export class PinnedPolicyError extends Schema.TaggedError<
  PinnedPolicyError,
  { readonly brand: unique symbol }
>()("PinnedPolicyError", {
  message: Schema.String,
}) {}

export class FeederError extends Schema.TaggedError<
  FeederError,
  { readonly brand: unique symbol }
>()("FeederError", {
  message: Schema.String,
  exitCode: Schema.optional(Schema.Number),
}) {}

const isPinnedPolicyError = Schema.is(PinnedPolicyError);
const isFeederError = Schema.is(FeederError);

export interface FeederWatchArgs {
  readonly manifest: Option.Option<string>;
  readonly recover: Option.Option<string>;
  readonly db: Option.Option<string>;
  readonly apiUrl: Option.Option<string>;
  readonly apiKeyFile: Option.Option<string>;
  readonly migrateV2: boolean;
  readonly out: Option.Option<string>;
  readonly preflightJson: Option.Option<string>;
  readonly defer: Option.Option<string>;
  readonly needsTag: Option.Option<string>;
  readonly ingestOnly: boolean;
  readonly skipWave: boolean;
  readonly integrate: boolean;
  readonly dryRun: boolean;
}

export const defaultFeederWatchArgs: FeederWatchArgs = {
  manifest: Option.none(),
  recover: Option.none(),
  db: Option.none(),
  apiUrl: Option.none(),
  apiKeyFile: Option.none(),
  migrateV2: false,
  out: Option.none(),
  preflightJson: Option.none(),
  defer: Option.none(),
  needsTag: Option.none(),
  ingestOnly: false,
  skipWave: false,
  integrate: false,
  dryRun: false,
};

export interface RunFeederOptions {
  readonly childEnv?: Readonly<Record<string, string | undefined>> | undefined;
  readonly scriptPath?: string | undefined;
  readonly canicodeRemoteUrl?: string | undefined;
}

const FeederConfig = Config.all({
  xdgStateHome: setting("XDG_STATE_HOME"),
  home: setting("HOME"),
  pinnedPolicy: setting("CANICODE_PINNED_POLICY"),
  checkout: setting("CANICODE_CHECKOUT"),
  snapshotDir: setting("CANICODE_SNAPSHOT_DIR"),
  watchBin: setting("CANICODE_WATCH_BIN"),
  scannerBin: setting("CANICODE_SCANNER_BIN"),
  wavePreflightBin: setting("CANICODE_WAVE_PREFLIGHT_BIN"),
  lockHeld: setting("CANICODE_UPSTREAM_LOCK_HELD"),
  remoteUrl: setting("CANICODE_UPSTREAM_REMOTE_URL"),
});

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) {
    return true;
  }
  if (Array.isArray(left) && Array.isArray(right)) {
    if (left.length !== right.length) {
      return false;
    }
    return left.every((item, index) => deepEqual(item, right[index]));
  }
  if (isPlainObject(left) && isPlainObject(right)) {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) {
      return false;
    }
    return leftKeys.every(
      (key) => Object.prototype.hasOwnProperty.call(right, key) && deepEqual(left[key], right[key]),
    );
  }
  return false;
}

function isValidPinnedPolicyV2(policy: unknown): policy is Record<string, unknown> {
  return (
    isPlainObject(policy) &&
    policy.policyVersion === 2 &&
    policy.forkSyncCadenceDays === 4 &&
    policy.waveTargetPolicy === "latest-stable-tag"
  );
}

export const assertPinnedPolicyV2 = Effect.fn("Upstream.Feeder.assertPinnedPolicyV2")(function* (
  policy: unknown,
) {
  if (!isValidPinnedPolicyV2(policy)) {
    return yield* new PinnedPolicyError({ message: PINNED_POLICY_V2_ERROR });
  }
  return policy;
});

function stripBaselineFields(value: unknown): unknown {
  if (!isPlainObject(value)) {
    return value;
  }
  const clone: Record<string, unknown> = { ...value };
  if (isPlainObject(clone.canicodeBaseline)) {
    const baseline: Record<string, unknown> = { ...clone.canicodeBaseline };
    delete baseline.upstreamTag;
    delete baseline.upstreamCommit;
    clone.canicodeBaseline = baseline;
  }
  return clone;
}

export function policiesMatchIgnoringBaseline(livePolicy: unknown, pinnedPolicy: unknown): boolean {
  return deepEqual(stripBaselineFields(livePolicy), stripBaselineFields(pinnedPolicy));
}

type SemverTuple = readonly [major: number, minor: number, patch: number];

function parseStableSemverTag(tag: string): SemverTuple | null {
  const match = STABLE_SEMVER_TAG_RE.exec(tag);
  if (!match) {
    return null;
  }
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareSemver(left: SemverTuple, right: SemverTuple): number {
  if (left[0] !== right[0]) return left[0] - right[0];
  if (left[1] !== right[1]) return left[1] - right[1];
  return left[2] - right[2];
}

export function selectNextStableTag(tags: readonly string[], baseTag: string): string | null {
  const baseVersion = parseStableSemverTag(baseTag);
  if (baseVersion === null) {
    return null;
  }
  let bestTag: string | null = null;
  let bestVersion: SemverTuple | null = null;
  for (const rawTag of tags) {
    const tag = rawTag.trim();
    const version = parseStableSemverTag(tag);
    if (version === null) {
      continue;
    }
    if (compareSemver(version, baseVersion) <= 0) {
      continue;
    }
    if (bestVersion === null || compareSemver(version, bestVersion) > 0) {
      bestTag = tag;
      bestVersion = version;
    }
  }
  return bestTag;
}

function serializeWatchArgs(args: FeederWatchArgs): readonly string[] {
  const out: string[] = [];
  if (Option.isSome(args.manifest)) out.push("--manifest", args.manifest.value);
  if (Option.isSome(args.recover)) out.push("--recover", args.recover.value);
  if (Option.isSome(args.db)) out.push("--db", args.db.value);
  if (Option.isSome(args.apiUrl)) out.push("--api-url", args.apiUrl.value);
  if (Option.isSome(args.apiKeyFile)) out.push("--api-key-file", args.apiKeyFile.value);
  if (args.migrateV2) out.push("--migrate-v2");
  if (Option.isSome(args.out)) out.push("--out", args.out.value);
  if (Option.isSome(args.preflightJson)) out.push("--preflight-json", args.preflightJson.value);
  if (Option.isSome(args.defer)) out.push("--defer", args.defer.value);
  if (Option.isSome(args.needsTag)) out.push("--needs-tag", args.needsTag.value);
  if (args.ingestOnly) out.push("--ingest-only");
  if (args.skipWave) out.push("--skip-wave");
  if (args.integrate) out.push("--integrate");
  if (args.dryRun) out.push("--dry-run");
  return out;
}

const mapPlatformError = (context: string) => (cause: unknown) =>
  isFeederError(cause) || isPinnedPolicyError(cause)
    ? cause
    : new FeederError({
        message: `${context}: ${cause instanceof Error ? cause.message : String(cause)}`,
      });

const resolveSiblingScript = Effect.fn("Upstream.Feeder.resolveSiblingScript")(function* (
  scriptPath: string,
  tsRelative: string,
  mjsName: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = path.dirname(scriptPath);
  if (scriptPath.endsWith(".mjs")) {
    return path.join(dir, mjsName);
  }
  const tsCandidate = path.resolve(dir, tsRelative);
  const exists = yield* fs
    .exists(tsCandidate)
    .pipe(Effect.mapError(mapPlatformError(`Failed to inspect ${tsCandidate}`)));
  if (exists) {
    return tsCandidate;
  }
  return path.join(dir, mjsName);
});

const resolveWatchBin = Effect.fn("Upstream.Feeder.resolveWatchBin")(function* (
  configured: string,
  scriptPath: string,
) {
  const trimmed = configured.trim();
  if (trimmed.length > 0) {
    return trimmed;
  }
  return yield* resolveSiblingScript(scriptPath, "./watch.ts", "watch.mjs");
});

const resolveScannerBin = Effect.fn("Upstream.Feeder.resolveScannerBin")(function* (
  configured: string,
  scriptPath: string,
) {
  const trimmed = configured.trim();
  if (trimmed.length > 0) {
    return trimmed;
  }
  return yield* resolveSiblingScript(scriptPath, "../upstream-watch.ts", "upstream-watch.mjs");
});

const resolveWavePreflightBin = Effect.fn("Upstream.Feeder.resolveWavePreflightBin")(function* (
  configured: string,
  scriptPath: string,
) {
  const trimmed = configured.trim();
  if (trimmed.length > 0) {
    return trimmed;
  }
  return yield* resolveSiblingScript(scriptPath, "./wave-preflight.ts", "wave-preflight.mjs");
});

const runInherited = Effect.fn("Upstream.Feeder.runInherited")(function* (
  command: string,
  args: readonly string[],
  options?: {
    readonly baseEnv?: Readonly<Record<string, string | undefined>> | undefined;
    readonly extraEnv?: Readonly<Record<string, string | undefined>> | undefined;
  },
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const envOption =
    options?.baseEnv !== undefined
      ? {
          env: { ...options.baseEnv, ...options.extraEnv },
          extendEnv: false,
        }
      : options?.extraEnv !== undefined
        ? {
            env: { ...options.extraEnv },
            extendEnv: true,
          }
        : {};
  const child = yield* spawner
    .spawn(
      ChildProcess.make(command, [...args], {
        ...envOption,
        stdin: "inherit",
        stdout: "inherit",
        stderr: "inherit",
      }),
    )
    .pipe(Effect.mapError(mapPlatformError(`Failed to spawn ${command}`)));
  return Number(
    yield* child.exitCode.pipe(Effect.mapError(mapPlatformError(`Failed waiting for ${command}`))),
  );
}, Effect.scoped);

const runCheckedInherited = Effect.fn("Upstream.Feeder.runCheckedInherited")(function* (
  command: string,
  args: readonly string[],
  options?: {
    readonly baseEnv?: Readonly<Record<string, string | undefined>> | undefined;
    readonly extraEnv?: Readonly<Record<string, string | undefined>> | undefined;
  },
) {
  const status = yield* runInherited(command, args, options);
  if (status !== 0) {
    return yield* new FeederError({
      message: `${command} ${args.join(" ")} exited with status ${status}`,
      exitCode: status,
    });
  }
});

const captureGit = Effect.fn("Upstream.Feeder.captureGit")(function* (
  args: readonly string[],
  baseEnv?: Readonly<Record<string, string | undefined>> | undefined,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const envOption = baseEnv !== undefined ? { env: { ...baseEnv }, extendEnv: false } : {};
  const child = yield* spawner
    .spawn(
      ChildProcess.make("git", [...args], {
        ...envOption,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "inherit",
      }),
    )
    .pipe(Effect.mapError(mapPlatformError("Failed to spawn git")));
  const output = yield* bounded(child.stdout, MAX_CAPTURE_BUFFER).pipe(
    Effect.mapError((cause) => new FeederError({ message: cause.message })),
  );
  const status = Number(
    yield* child.exitCode.pipe(Effect.mapError(mapPlatformError("Failed waiting for git"))),
  );
  if (status !== 0) {
    return yield* new FeederError({
      message: `git ${args.join(" ")} exited with status ${status}`,
      exitCode: status,
    });
  }
  return new TextDecoder("utf-8").decode(output);
}, Effect.scoped);

const readJsonFile = Effect.fn("Upstream.Feeder.readJsonFile")(function* (
  filePath: string,
  label: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const raw = yield* fs
    .readFileString(filePath)
    .pipe(Effect.mapError(mapPlatformError(`Failed to read ${label} at ${filePath}`)));
  return yield* decodeJsonUnknown(raw).pipe(
    Effect.mapError(mapPlatformError(`Failed to parse ${label} at ${filePath}`)),
  );
});

const readPinnedPolicy = Effect.fn("Upstream.Feeder.readPinnedPolicy")(function* (
  filePath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const raw = yield* fs
    .readFileString(filePath)
    .pipe(Effect.mapError(() => new PinnedPolicyError({ message: PINNED_POLICY_V2_ERROR })));
  const parsed = yield* decodeJsonUnknown(raw).pipe(
    Effect.mapError(() => new PinnedPolicyError({ message: PINNED_POLICY_V2_ERROR })),
  );
  return yield* assertPinnedPolicyV2(parsed);
});

const ensurePrivateDir = Effect.fn("Upstream.Feeder.ensurePrivateDir")(function* (dirPath: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs
    .makeDirectory(dirPath, { recursive: true, mode: 0o700 })
    .pipe(Effect.mapError(mapPlatformError(`Failed to create directory ${dirPath}`)));
  yield* fs
    .chmod(dirPath, 0o700)
    .pipe(Effect.mapError(mapPlatformError(`Failed to chmod 0700 ${dirPath}`)));
});

const requireNonEmptyString = Effect.fn("Upstream.Feeder.requireNonEmptyString")(function* (
  value: unknown,
  label: string,
) {
  if (typeof value !== "string" || value.trim().length === 0) {
    return yield* new FeederError({ message: `Expected non-empty string for ${label}` });
  }
  return value.trim();
});

const isDirectory = Effect.fn("Upstream.Feeder.isDirectory")(function* (targetPath: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.stat(targetPath).pipe(
    Effect.map((info) => info.type === "Directory"),
    Effect.orElseSucceed(() => false),
  );
});

const runFeederPipeline = Effect.fn("Upstream.Feeder.runFeederPipeline")(function* (params: {
  readonly stateDir: string;
  readonly pinnedPolicy: Record<string, unknown>;
  readonly checkout: string;
  readonly snapshotDir: string;
  readonly watchBinConfig: string;
  readonly scannerBinConfig: string;
  readonly wavePreflightBinConfig: string;
  readonly scriptPath: string;
  readonly canicodeRemoteUrl: string;
  readonly baseEnv?: Readonly<Record<string, string | undefined>> | undefined;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const {
    stateDir,
    pinnedPolicy,
    checkout,
    snapshotDir,
    watchBinConfig,
    scannerBinConfig,
    wavePreflightBinConfig,
    scriptPath,
    canicodeRemoteUrl,
    baseEnv,
  } = params;

  if (!checkout) {
    return yield* new FeederError({ message: "CANICODE_CHECKOUT is required" });
  }
  const hasGit = yield* fs
    .exists(path.join(checkout, ".git"))
    .pipe(Effect.mapError(mapPlatformError(`Failed to inspect ${checkout}/.git`)));
  if (!hasGit) {
    return yield* new FeederError({
      message: `CANICODE_CHECKOUT does not contain .git: ${checkout}`,
    });
  }
  if (!snapshotDir) {
    return yield* new FeederError({ message: "CANICODE_SNAPSHOT_DIR is required" });
  }
  yield* ensurePrivateDir(snapshotDir);

  const mirrorDir = path.join(stateDir, "mirror.git");
  if (!(yield* isDirectory(mirrorDir))) {
    yield* runCheckedInherited("git", ["init", "--bare", "--quiet", mirrorDir], { baseEnv });
  }
  yield* runCheckedInherited(
    "git",
    ["-C", mirrorDir, ...FETCH_ARGS, canicodeRemoteUrl, "refs/heads/main:refs/remotes/origin/main"],
    { baseEnv },
  );

  const policyPath = path.join(stateDir, "policy.json");
  const livePolicyRaw = yield* captureGit(
    ["-C", mirrorDir, "show", "origin/main:docs/internals/upstream-watch.json"],
    baseEnv,
  );
  yield* fs
    .writeFileString(policyPath, livePolicyRaw, { mode: 0o600 })
    .pipe(Effect.mapError(mapPlatformError(`Failed to write ${policyPath}`)));
  yield* fs
    .chmod(policyPath, 0o600)
    .pipe(Effect.mapError(mapPlatformError(`Failed to chmod 0600 ${policyPath}`)));

  const livePolicy = yield* readJsonFile(policyPath, "live policy");
  if (!policiesMatchIgnoringBaseline(livePolicy, pinnedPolicy)) {
    return yield* new FeederError({
      message:
        "Live origin/main upstream-watch.json drifted from pinned policy outside canicodeBaseline",
    });
  }

  const scanPath = path.join(stateDir, "scan.json");
  const nextPath = path.join(stateDir, "next.json");
  const scannerBin = yield* resolveScannerBin(scannerBinConfig, scriptPath);
  const scannerArgs = [scannerBin, "--config", policyPath, "--cache-dir", stateDir];
  const hasPreviousScan = yield* fs
    .exists(scanPath)
    .pipe(Effect.mapError(mapPlatformError(`Failed to inspect ${scanPath}`)));
  if (hasPreviousScan) {
    scannerArgs.push("--state", scanPath);
  }
  scannerArgs.push("--out", nextPath);
  yield* runCheckedInherited(process.execPath, scannerArgs, { baseEnv });

  yield* captureGit(
    ["-C", mirrorDir, "rev-parse", "--verify", "refs/canicode-watch/t3code/main^{commit}"],
    baseEnv,
  );
  yield* runCheckedInherited(
    "git",
    [
      "-C",
      checkout,
      ...FETCH_ARGS,
      mirrorDir,
      "+refs/canicode-watch/*:refs/canicode-watch/*",
      "refs/remotes/origin/main:refs/remotes/origin/main",
    ],
    { baseEnv },
  );

  const watchBin = yield* resolveWatchBin(watchBinConfig, scriptPath);
  yield* runCheckedInherited(process.execPath, [watchBin, "--manifest", nextPath, "--skip-wave"], {
    baseEnv,
  });

  const baseline = isPlainObject(livePolicy) ? livePolicy.canicodeBaseline : undefined;
  const baseTag = yield* requireNonEmptyString(
    isPlainObject(baseline) ? baseline.upstreamTag : undefined,
    "policy.canicodeBaseline.upstreamTag",
  );
  const tagsOutput = yield* captureGit(
    [
      "-C",
      mirrorDir,
      "for-each-ref",
      "--format=%(refname:strip=4)",
      "refs/canicode-watch/t3code/tags",
    ],
    baseEnv,
  );
  const tagLines = tagsOutput.split(/\r?\n/).filter((line) => line.length > 0);
  const targetTag = selectNextStableTag(tagLines, baseTag);

  if (targetTag !== null) {
    for (const tag of [baseTag, targetTag]) {
      yield* runCheckedInherited(
        "git",
        [
          "-C",
          mirrorDir,
          "update-ref",
          `refs/tags/${tag}`,
          `refs/canicode-watch/t3code/tags/${tag}`,
        ],
        { baseEnv },
      );
    }
    const expectedBaseCommit = yield* requireNonEmptyString(
      isPlainObject(baseline) ? baseline.upstreamCommit : undefined,
      "policy.canicodeBaseline.upstreamCommit",
    );
    const actualBaseCommit = (yield* captureGit(
      ["-C", mirrorDir, "rev-parse", "--verify", `refs/tags/${baseTag}^{commit}`],
      baseEnv,
    )).trim();
    if (actualBaseCommit !== expectedBaseCommit) {
      return yield* new FeederError({
        message: `Baseline tag ${baseTag} resolved to ${actualBaseCommit}, expected ${expectedBaseCommit}`,
      });
    }

    const nextManifest = yield* readJsonFile(nextPath, "scanner manifest");
    const canicodeHead = yield* requireNonEmptyString(
      isPlainObject(nextManifest) ? nextManifest.canicodeHead : undefined,
      "next.json canicodeHead",
    );

    const reportBase = path.join(snapshotDir, `wave-${baseTag}-${targetTag}`);
    const wavePreflightBin = yield* resolveWavePreflightBin(wavePreflightBinConfig, scriptPath);
    yield* runCheckedInherited(
      process.execPath,
      [
        wavePreflightBin,
        "--base-tag",
        baseTag,
        "--target-tag",
        targetTag,
        "--repo-dir",
        mirrorDir,
        "--canicode-ref",
        canicodeHead,
        "--s2code-ref",
        "refs/canicode-watch/s2code/main",
        "--m3code-ref",
        "refs/canicode-watch/m3code/main",
        "--policy-path",
        policyPath,
        "--json-out",
        `${reportBase}.json.next`,
        "--md-out",
        `${reportBase}.md.next`,
      ],
      { baseEnv },
    );
    yield* fs
      .rename(`${reportBase}.md.next`, `${reportBase}.md`)
      .pipe(Effect.mapError(mapPlatformError(`Failed to promote ${reportBase}.md`)));
    yield* fs
      .rename(`${reportBase}.json.next`, `${reportBase}.json`)
      .pipe(Effect.mapError(mapPlatformError(`Failed to promote ${reportBase}.json`)));
    yield* runCheckedInherited(
      process.execPath,
      [watchBin, "--preflight-json", `${reportBase}.json`],
      { baseEnv },
    );
  }

  yield* fs
    .rename(nextPath, scanPath)
    .pipe(Effect.mapError(mapPlatformError(`Failed to promote ${scanPath}`)));
});

export const runFeeder = Effect.fn("Upstream.Feeder.run")(function* (
  args: FeederWatchArgs = defaultFeederWatchArgs,
  options: RunFeederOptions = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cfg = yield* FeederConfig.pipe(
    Effect.mapError(mapPlatformError("Failed to read feeder configuration")),
  );
  const scriptPath =
    options.scriptPath ??
    (yield* path
      .fromFileUrl(new URL(import.meta.url))
      .pipe(Effect.mapError(mapPlatformError("Failed to resolve feeder script path"))));
  const canicodeRemoteUrl =
    options.canicodeRemoteUrl ?? (cfg.remoteUrl.trim() || CANICODE_REMOTE_URL);
  const pinnedPolicyPath = cfg.pinnedPolicy.trim();
  if (!pinnedPolicyPath) {
    return yield* new FeederError({ message: "CANICODE_PINNED_POLICY is required" });
  }
  const pinnedPolicy = yield* readPinnedPolicy(pinnedPolicyPath);

  yield* Effect.sync(() => {
    process.umask(0o077);
  });

  const stateBase =
    cfg.xdgStateHome.trim() ||
    (cfg.home.trim() ? path.join(cfg.home.trim(), ".local", "state") : "");
  if (!stateBase) {
    return yield* new FeederError({
      message: "XDG_STATE_HOME or HOME is required to locate state directory",
    });
  }
  const stateDir = path.join(stateBase, "canicode-watch");
  yield* ensurePrivateDir(stateDir);

  const forwardedArgs = serializeWatchArgs(args);

  if (cfg.lockHeld.trim() !== "1") {
    const lockPath = path.join(stateDir, "upstream.lock");
    const extraEnv: Record<string, string> = {
      CANICODE_UPSTREAM_LOCK_HELD: "1",
      ...(options.canicodeRemoteUrl !== undefined
        ? { CANICODE_UPSTREAM_REMOTE_URL: options.canicodeRemoteUrl }
        : {}),
    };

    if (args.integrate) {
      const hasLedger = yield* fs
        .exists(path.join(stateDir, "state.sqlite"))
        .pipe(Effect.mapError(mapPlatformError(`Failed to inspect ${stateDir}/state.sqlite`)));
      if (!hasLedger) {
        return;
      }
      const status = yield* runInherited(
        "flock",
        [
          "-n",
          "-E",
          String(LOCK_BUSY_EXIT_CODE),
          lockPath,
          process.execPath,
          scriptPath,
          ...forwardedArgs,
        ],
        { baseEnv: options.childEnv, extraEnv },
      );
      if (status === 0 || status === LOCK_BUSY_EXIT_CODE) {
        return;
      }
      return yield* new FeederError({
        message: `flock --integrate exited with status ${status}`,
        exitCode: status,
      });
    }

    yield* runCheckedInherited(
      "flock",
      ["-w", LOCK_WAIT_SECONDS, lockPath, process.execPath, scriptPath, ...forwardedArgs],
      { baseEnv: options.childEnv, extraEnv },
    );
    return;
  }

  if (forwardedArgs.length > 0) {
    const watchBin = yield* resolveWatchBin(cfg.watchBin, scriptPath);
    yield* runCheckedInherited(process.execPath, [watchBin, ...forwardedArgs], {
      baseEnv: options.childEnv,
    });
    return;
  }

  yield* runFeederPipeline({
    stateDir,
    pinnedPolicy,
    checkout: cfg.checkout.trim(),
    snapshotDir: cfg.snapshotDir.trim(),
    watchBinConfig: cfg.watchBin,
    scannerBinConfig: cfg.scannerBin,
    wavePreflightBinConfig: cfg.wavePreflightBin,
    scriptPath,
    canicodeRemoteUrl,
    baseEnv: options.childEnv,
  });
});

const feederCommand = Command.make(
  "canicode-upstream-watch",
  {
    manifest: Flag.String("manifest").pipe(
      Flag.withDescription("Read a saved scan instead of querying GitHub Actions."),
      Flag.optional,
    ),
    recover: Flag.String("recover").pipe(
      Flag.withDescription("Attest the saved scan for RUN:ATTEMPT[:ARTIFACT]."),
      Flag.optional,
    ),
    db: Flag.String("db").pipe(Flag.optional),
    apiUrl: Flag.String("api-url").pipe(Flag.optional),
    apiKeyFile: Flag.String("api-key-file").pipe(Flag.optional),
    migrateV2: Flag.Boolean("migrate-v2").pipe(Flag.withDefault(false)),
    out: Flag.String("out").pipe(Flag.optional),
    preflightJson: Flag.String("preflight-json").pipe(Flag.optional),
    defer: Flag.String("defer").pipe(Flag.optional),
    needsTag: Flag.String("needs-tag").pipe(Flag.optional),
    ingestOnly: Flag.Boolean("ingest-only").pipe(Flag.withDefault(false)),
    skipWave: Flag.Boolean("skip-wave").pipe(
      Flag.withDescription("Deliver alerts and fork digests without opening a milestone wave."),
      Flag.withDefault(false),
    ),
    integrate: Flag.Boolean("integrate").pipe(
      Flag.withDescription("Advance the deployed integration queue."),
      Flag.withDefault(false),
    ),
    dryRun: Flag.Boolean("dry-run").pipe(
      Flag.withDescription("Plan ingestion and delivery without persistent writes."),
      Flag.withDefault(false),
    ),
  },
  (args) => runFeeder(args),
);

if (import.meta.main) {
  process.umask(0o077);
  Command.run(feederCommand, { version: "0.0.0" }).pipe(
    Effect.tapError((error) =>
      isPinnedPolicyError(error) || isFeederError(error)
        ? Console.error(error.message)
        : Effect.void,
    ),
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain({ disableErrorReporting: true }),
  );
}

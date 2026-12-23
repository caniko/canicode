import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import {
  PINNED_POLICY_V2_ERROR,
  assertPinnedPolicyV2,
  defaultFeederWatchArgs,
  policiesMatchIgnoringBaseline,
  runFeeder,
  selectNextStableTag,
} from "../feeder.ts";
import { setting } from "../runtime.ts";

const encodeJsonPretty = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeJsonUnknown = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const feederScriptPath = Effect.gen(function* () {
  const path = yield* Path.Path;
  const self = yield* path.fromFileUrl(new URL(import.meta.url));
  return path.resolve(path.dirname(self), "../feeder.ts");
});

const collectStream = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  Stream.mkString(Stream.decodeText(stream));

const runCli = Effect.fn("FeederTest.runCli")(function* (
  command: string,
  args: readonly string[],
  options?: {
    readonly cwd?: string | undefined;
    readonly env?: Readonly<Record<string, string | undefined>> | undefined;
    readonly extendEnv?: boolean | undefined;
  },
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(command, [...args], {
      cwd: options?.cwd,
      env: options?.env ? { ...options.env } : undefined,
      extendEnv: options?.extendEnv ?? true,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    }),
  );
  const [stdout, stderr, exitCode] = yield* Effect.all(
    [collectStream(child.stdout), collectStream(child.stderr), child.exitCode],
    { concurrency: "unbounded" },
  );
  return { stdout, stderr, exitCode: Number(exitCode) };
}, Effect.scoped);

const git = Effect.fn("FeederTest.git")(function* (cwd: string, ...args: string[]) {
  const res = yield* runCli(
    "git",
    [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "tag.gpgsign=false",
      "-c",
      "core.hooksPath=/dev/null",
      ...args,
    ],
    {
      cwd,
      env: {
        GIT_TERMINAL_PROMPT: "0",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_SYSTEM: "/dev/null",
      },
      extendEnv: true,
    },
  );
  assert.strictEqual(res.exitCode, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout.trim();
});

function makeV2Policy(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    policyVersion: 2,
    forkSyncCadenceDays: 4,
    waveTargetPolicy: "latest-stable-tag",
    collectionOrder: ["pingdotgg/t3code"],
    canicodeBaseline: {
      upstreamTag: "v0.1.14",
      upstreamCommit: "0000000000000000000000000000000000000001",
      effectVersion: "4.2.0",
    },
    repositories: {
      "pingdotgg/t3code": {
        order: 1,
        url: "https://example.invalid/t3code.git",
        defaultBranch: "main",
      },
    },
    ...overrides,
  };
}

const writeJson = Effect.fn("FeederTest.writeJson")(function* (filePath: string, value: unknown) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(path.dirname(filePath), { recursive: true });
  const encoded = yield* encodeJsonPretty(value);
  yield* fs.writeFileString(filePath, `${encoded}\n`);
});

const writeRecorderScript = Effect.fn("FeederTest.writeRecorderScript")(function* (
  scriptPath: string,
  logPath: string,
  exitCode = 0,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.writeFileString(
    scriptPath,
    [
      'import * as fs from "node:fs";',
      `fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(process.argv.slice(2)) + "\\n");`,
      `process.exitCode = ${exitCode};`,
      "",
    ].join("\n"),
  );
});

const readJsonLines = Effect.fn("FeederTest.readJsonLines")(function* <T>(filePath: string) {
  const fs = yield* FileSystem.FileSystem;
  const raw = (yield* fs.readFileString(filePath)).trim();
  if (!raw) {
    return [] as T[];
  }
  const results: T[] = [];
  for (const line of raw.split("\n")) {
    results.push((yield* decodeJsonUnknown(line)) as T);
  }
  return results;
});

const baseTestEnv = Effect.fn("FeederTest.baseTestEnv")(function* (
  overrides: Record<string, string>,
) {
  const envPath = yield* setting("PATH");
  return { PATH: envPath, ...overrides };
});

const runFeederWithEnv = (
  args: Parameters<typeof runFeeder>[0],
  env: Record<string, string>,
  options: Omit<NonNullable<Parameters<typeof runFeeder>[1]>, "childEnv"> = {},
) =>
  runFeeder(args, { ...options, childEnv: env }).pipe(
    Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
  );

describe("upstream feeder", () => {
  it.effect("validates pinned v2 policy requirements", () =>
    Effect.gen(function* () {
      const valid = makeV2Policy();
      const accepted = yield* assertPinnedPolicyV2(valid);
      assert.strictEqual(accepted.policyVersion, 2);

      const invalidCases: unknown[] = [
        null,
        "not-an-object",
        [],
        makeV2Policy({ policyVersion: 1 }),
        makeV2Policy({ policyVersion: "2" }),
        makeV2Policy({ forkSyncCadenceDays: 7 }),
        makeV2Policy({ waveTargetPolicy: "main" }),
      ];
      for (const candidate of invalidCases) {
        const failure = yield* Effect.flip(assertPinnedPolicyV2(candidate));
        assert.strictEqual(failure._tag, "PinnedPolicyError");
        assert.strictEqual(failure.message, PINNED_POLICY_V2_ERROR);
      }
    }),
  );

  it.effect("preserves CLI exit codes on policy rejection and subprocess failure", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "feeder-policy-reject-" });
      const script = yield* feederScriptPath;

      const v1PolicyPath = path.join(dir, "policy-v1.json");
      yield* writeJson(v1PolicyPath, makeV2Policy({ policyVersion: 1 }));
      const v1Result = yield* runCli(process.execPath, [script], {
        env: {
          CANICODE_PINNED_POLICY: v1PolicyPath,
          XDG_STATE_HOME: path.join(dir, "state-home"),
        },
      });
      assert.strictEqual(v1Result.exitCode, 1);
      assert.include(v1Result.stderr, PINNED_POLICY_V2_ERROR);

      const malformedPolicyPath = path.join(dir, "policy-malformed.json");
      yield* fs.writeFileString(malformedPolicyPath, "{");
      const malformedResult = yield* runCli(process.execPath, [script], {
        env: {
          CANICODE_PINNED_POLICY: malformedPolicyPath,
          XDG_STATE_HOME: path.join(dir, "state-home"),
        },
      });
      assert.strictEqual(malformedResult.exitCode, 1);
      assert.include(malformedResult.stderr, PINNED_POLICY_V2_ERROR);

      const validPolicyPath = path.join(dir, "policy-v2.json");
      yield* writeJson(validPolicyPath, makeV2Policy());
      const watchLog = path.join(dir, "watch-exit-42.log");
      const failingWatch = path.join(dir, "failing-watch.mjs");
      yield* writeRecorderScript(failingWatch, watchLog, 42);

      const directFailResult = yield* runCli(process.execPath, [script, "--dry-run"], {
        env: {
          CANICODE_PINNED_POLICY: validPolicyPath,
          CANICODE_WATCH_BIN: failingWatch,
          CANICODE_UPSTREAM_LOCK_HELD: "1",
          XDG_STATE_HOME: path.join(dir, "state-home"),
        },
      });
      assert.strictEqual(directFailResult.exitCode, 42);

      const lockedFailResult = yield* runCli(process.execPath, [script, "--dry-run"], {
        env: {
          CANICODE_PINNED_POLICY: validPolicyPath,
          CANICODE_WATCH_BIN: failingWatch,
          XDG_STATE_HOME: path.join(dir, "state-home"),
        },
      });
      assert.strictEqual(lockedFailResult.exitCode, 42);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("fails with typed error when CANICODE_PINNED_POLICY is missing or unreadable", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "feeder-policy-missing-" });
      const script = yield* feederScriptPath;

      const missingEnv = yield* baseTestEnv({ XDG_STATE_HOME: path.join(dir, "state-home") });
      const missingFailure = yield* Effect.flip(
        runFeederWithEnv(defaultFeederWatchArgs, missingEnv, { scriptPath: script }),
      );
      assert.strictEqual(missingFailure._tag, "FeederError");
      assert.include(missingFailure.message, "CANICODE_PINNED_POLICY");

      const unreadableEnv = yield* baseTestEnv({
        CANICODE_PINNED_POLICY: path.join(dir, "does-not-exist.json"),
        XDG_STATE_HOME: path.join(dir, "state-home"),
      });
      const unreadableFailure = yield* Effect.flip(
        runFeederWithEnv(defaultFeederWatchArgs, unreadableEnv, { scriptPath: script }),
      );
      assert.strictEqual(unreadableFailure._tag, "PinnedPolicyError");
      assert.strictEqual(unreadableFailure.message, PINNED_POLICY_V2_ERROR);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it("matches policies ignoring only canicodeBaseline.upstreamTag and upstreamCommit", () => {
    const pinned = makeV2Policy();
    const baselineUpdated = makeV2Policy({
      canicodeBaseline: {
        upstreamTag: "v0.1.15",
        upstreamCommit: "ffffffffffffffffffffffffffffffffffffffff",
        effectVersion: "4.2.0",
      },
    });
    assert.isTrue(policiesMatchIgnoringBaseline(baselineUpdated, pinned));

    const effectVersionDrifted = makeV2Policy({
      canicodeBaseline: {
        upstreamTag: "v0.1.15",
        upstreamCommit: "ffffffffffffffffffffffffffffffffffffffff",
        effectVersion: "4.3.0",
      },
    });
    assert.isFalse(policiesMatchIgnoringBaseline(effectVersionDrifted, pinned));

    const cadenceDrifted = makeV2Policy({ forkSyncCadenceDays: 5 });
    assert.isFalse(policiesMatchIgnoringBaseline(cadenceDrifted, pinned));

    const repoDrifted = makeV2Policy({
      repositories: {
        "pingdotgg/t3code": {
          order: 1,
          url: "https://example.invalid/other.git",
          defaultBranch: "main",
        },
      },
    });
    assert.isFalse(policiesMatchIgnoringBaseline(repoDrifted, pinned));
  });

  it("selects the highest strict semver tag strictly greater than baseTag", () => {
    assert.strictEqual(
      selectNextStableTag(
        [
          "v0.1.9",
          "v0.1.14",
          "v0.1.15-rc.1",
          "v0.1.15+build.1",
          "v0.1.016",
          "0.2.0",
          "v0.2",
          "v0.1.15",
          "v0.1.100",
          "v0.1.20",
        ],
        "v0.1.14",
      ),
      "v0.1.100",
    );

    assert.strictEqual(
      selectNextStableTag(["v0.1.10", "v0.1.14", "v0.1.15-alpha.1"], "v0.1.14"),
      null,
    );
    assert.strictEqual(selectNextStableTag(["v0.10.0", "v0.2.99", "v1.0.0"], "v0.1.14"), "v1.0.0");
    assert.strictEqual(selectNextStableTag([], "v0.1.14"), null);
  });

  it.effect("exits 0 on --integrate when state.sqlite is absent", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "feeder-integrate-missing-" });
      const script = yield* feederScriptPath;
      const policyPath = path.join(dir, "policy.json");
      yield* writeJson(policyPath, makeV2Policy());
      const logPath = path.join(dir, "watch.log");
      const fakeWatch = path.join(dir, "fake-watch.mjs");
      yield* writeRecorderScript(fakeWatch, logPath, 42);

      const env = yield* baseTestEnv({
        CANICODE_PINNED_POLICY: policyPath,
        CANICODE_WATCH_BIN: fakeWatch,
        XDG_STATE_HOME: path.join(dir, "state-home"),
      });
      yield* runFeederWithEnv({ ...defaultFeederWatchArgs, integrate: true }, env, {
        scriptPath: script,
      });
      assert.isFalse(yield* fs.exists(logPath));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "exits 0 on --integrate when upstream.lock is held via real flock and runs once unlocked",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "feeder-integrate-flock-" });
        const script = yield* feederScriptPath;

        const stateHome = path.join(dir, "state-home");
        const stateDir = path.join(stateHome, "canicode-watch");
        yield* fs.makeDirectory(stateDir, { recursive: true, mode: 0o700 });
        yield* fs.writeFileString(path.join(stateDir, "state.sqlite"), "");
        const lockPath = path.join(stateDir, "upstream.lock");

        const policyPath = path.join(dir, "policy.json");
        yield* writeJson(policyPath, makeV2Policy());
        const logPath = path.join(dir, "watch.log");
        const fakeWatch = path.join(dir, "fake-watch.mjs");
        yield* writeRecorderScript(fakeWatch, logPath, 0);

        const holderScript = path.join(dir, "hold-lock.mjs");
        yield* fs.writeFileString(
          holderScript,
          [
            'process.stdout.write("ready\\n");',
            "process.stdin.resume();",
            'process.stdin.once("end", () => process.exit(0));',
            "",
          ].join("\n"),
        );

        const releaseLock = yield* Deferred.make<void>();
        const holder = yield* spawner.spawn(
          ChildProcess.make("flock", [lockPath, process.execPath, holderScript], {
            stdin: Stream.fromEffect(Deferred.await(releaseLock).pipe(Effect.as(new Uint8Array()))),
            stdout: "pipe",
            stderr: "pipe",
          }),
        );

        const readyLine = yield* holder.stdout.pipe(
          Stream.decodeText(),
          Stream.splitLines,
          Stream.take(1),
          Stream.mkString,
        );
        assert.strictEqual(readyLine, "ready");

        const env = yield* baseTestEnv({
          CANICODE_PINNED_POLICY: policyPath,
          CANICODE_WATCH_BIN: fakeWatch,
          XDG_STATE_HOME: stateHome,
        });

        yield* runFeederWithEnv({ ...defaultFeederWatchArgs, integrate: true }, env, {
          scriptPath: script,
        });
        assert.isFalse(yield* fs.exists(logPath));

        yield* Deferred.succeed(releaseLock, undefined);
        const holderExit = Number(yield* holder.exitCode);
        assert.strictEqual(holderExit, 0);

        yield* runFeederWithEnv({ ...defaultFeederWatchArgs, integrate: true, dryRun: true }, env, {
          scriptPath: script,
        });
        const calls = yield* readJsonLines<string[]>(logPath);
        assert.deepStrictEqual(calls, [["--integrate", "--dry-run"]]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "orchestrates locking, private dirs, mirror sync, policy drift gate, wave-preflight, and atomic scan promotion",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "feeder-pipeline-" });
        const script = yield* feederScriptPath;

        const remoteRepo = path.join(dir, "remote-canicode.git");
        const seedRepo = path.join(dir, "seed");
        const checkoutRepo = path.join(dir, "checkout");
        const stateHome = path.join(dir, "state-home");
        const stateDir = path.join(stateHome, "canicode-watch");
        const snapshotDir = path.join(dir, "snapshots");

        // Pre-create permissive directories to confirm feeder tightens both to 0700.
        yield* fs.makeDirectory(stateDir, { recursive: true });
        yield* fs.chmod(stateDir, 0o755);
        yield* fs.makeDirectory(snapshotDir, { recursive: true });
        yield* fs.chmod(snapshotDir, 0o755);

        yield* fs.makeDirectory(seedRepo, { recursive: true });
        yield* git(seedRepo, "init", "-b", "main");
        yield* fs.writeFileString(path.join(seedRepo, "README.md"), "base\n");
        yield* git(seedRepo, "add", "README.md");
        yield* git(seedRepo, "commit", "-m", "base commit");
        const baseCommit = yield* git(seedRepo, "rev-parse", "HEAD");

        yield* fs.writeFileString(path.join(seedRepo, "README.md"), "target\n");
        yield* git(seedRepo, "add", "README.md");
        yield* git(seedRepo, "commit", "-m", "target commit");
        const targetCommit = yield* git(seedRepo, "rev-parse", "HEAD");

        const pinnedPolicy = makeV2Policy({
          canicodeBaseline: {
            upstreamTag: "v0.1.14",
            upstreamCommit: baseCommit,
            effectVersion: "4.2.0",
          },
        });
        const pinnedPolicyPath = path.join(dir, "pinned-policy.json");
        yield* writeJson(pinnedPolicyPath, pinnedPolicy);

        yield* writeJson(path.join(seedRepo, "docs/internals/upstream-watch.json"), pinnedPolicy);
        yield* git(seedRepo, "add", "docs/internals/upstream-watch.json");
        yield* git(seedRepo, "commit", "-m", "add policy");
        const canicodeHead = yield* git(seedRepo, "rev-parse", "HEAD");

        yield* git(dir, "init", "--bare", remoteRepo);
        yield* git(seedRepo, "push", remoteRepo, "refs/heads/main:refs/heads/main");

        yield* fs.makeDirectory(checkoutRepo, { recursive: true });
        yield* git(checkoutRepo, "init", "-b", "main");
        yield* git(checkoutRepo, "fetch", "--no-tags", remoteRepo, "refs/heads/main");
        yield* git(
          checkoutRepo,
          "update-ref",
          "refs/canicode-watch/custody/sync/forks-2026-12-23",
          baseCommit,
        );
        yield* git(checkoutRepo, "update-ref", "refs/canicode-watch/t3code/stale", baseCommit);

        const callsLog = path.join(dir, "calls.log");
        const fakeScanner = path.join(dir, "fake-scanner.mjs");
        yield* fs.writeFileString(
          fakeScanner,
          [
            'import * as cp from "node:child_process";',
            'import * as fs from "node:fs";',
            'import * as path from "node:path";',
            "const args = process.argv.slice(2);",
            `fs.appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify({ tool: "scanner", args, env: { remoteUrl: process.env.CANICODE_UPSTREAM_REMOTE_URL ?? null, head: process.env.CANICODE_UPSTREAM_HEAD ?? null } }) + "\\n");`,
            'const cacheDir = args[args.indexOf("--cache-dir") + 1];',
            'const outPath = args[args.indexOf("--out") + 1];',
            'const mirror = path.join(cacheDir, "mirror.git");',
            `cp.execFileSync("git", ["-C", mirror, "update-ref", "refs/canicode-watch/t3code/main", ${JSON.stringify(targetCommit)}]);`,
            `cp.execFileSync("git", ["-C", mirror, "update-ref", "refs/canicode-watch/t3code/tags/v0.1.14", ${JSON.stringify(baseCommit)}]);`,
            `cp.execFileSync("git", ["-C", mirror, "update-ref", "refs/canicode-watch/t3code/tags/v0.1.15", ${JSON.stringify(targetCommit)}]);`,
            `cp.execFileSync("git", ["-C", mirror, "update-ref", "refs/canicode-watch/s2code/main", ${JSON.stringify(baseCommit)}]);`,
            `cp.execFileSync("git", ["-C", mirror, "update-ref", "refs/canicode-watch/m3code/main", ${JSON.stringify(baseCommit)}]);`,
            'const reportedHead = process.env.FAKE_SCANNER_REPORT_HEAD || process.env.CANICODE_UPSTREAM_HEAD || cp.execFileSync("git", ["-C", mirror, "rev-parse", "--verify", "refs/remotes/origin/main^{commit}"], { encoding: "utf8" }).trim();',
            'fs.writeFileSync(outPath, JSON.stringify({ canicodeHead: reportedHead, scanComplete: true }) + "\\n");',
            "",
          ].join("\n"),
        );

        const fakeWatch = path.join(dir, "fake-watch.mjs");
        yield* fs.writeFileString(
          fakeWatch,
          [
            'import * as fs from "node:fs";',
            `fs.appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify({ tool: "watch", args: process.argv.slice(2) }) + "\\n");`,
            "",
          ].join("\n"),
        );

        const fakePreflight = path.join(dir, "fake-preflight.mjs");
        yield* fs.writeFileString(
          fakePreflight,
          [
            'import * as fs from "node:fs";',
            "const args = process.argv.slice(2);",
            `fs.appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify({ tool: "preflight", args }) + "\\n");`,
            'const jsonOut = args[args.indexOf("--json-out") + 1];',
            'const mdOut = args[args.indexOf("--md-out") + 1];',
            'fs.writeFileSync(jsonOut, JSON.stringify({ ok: true }) + "\\n");',
            'fs.writeFileSync(mdOut, "# Wave report\\n");',
            "",
          ].join("\n"),
        );

        const baseEnv = yield* baseTestEnv({
          CANICODE_PINNED_POLICY: pinnedPolicyPath,
          CANICODE_CHECKOUT: checkoutRepo,
          CANICODE_SNAPSHOT_DIR: snapshotDir,
          CANICODE_WATCH_BIN: fakeWatch,
          CANICODE_SCANNER_BIN: fakeScanner,
          CANICODE_WAVE_PREFLIGHT_BIN: fakePreflight,
          XDG_STATE_HOME: stateHome,
        });

        // First run exercises real flock acquisition and canicodeRemoteUrl propagation across re-exec.
        yield* runFeederWithEnv(defaultFeederWatchArgs, baseEnv, {
          scriptPath: script,
          canicodeRemoteUrl: remoteRepo,
        });

        const stateStat = yield* fs.stat(stateDir);
        const snapshotStat = yield* fs.stat(snapshotDir);
        assert.strictEqual(stateStat.mode & 0o777, 0o700);
        assert.strictEqual(snapshotStat.mode & 0o777, 0o700);
        assert.isTrue(yield* fs.exists(path.join(stateDir, "upstream.lock")));
        assert.isTrue(yield* fs.exists(path.join(stateDir, "scan.json")));
        assert.isFalse(yield* fs.exists(path.join(stateDir, "next.json")));
        assert.isTrue(yield* fs.exists(path.join(snapshotDir, "wave-v0.1.14-v0.1.15.json")));
        assert.isTrue(yield* fs.exists(path.join(snapshotDir, "wave-v0.1.14-v0.1.15.md")));
        assert.isFalse(yield* fs.exists(path.join(snapshotDir, "wave-v0.1.14-v0.1.15.json.next")));
        assert.isFalse(yield* fs.exists(path.join(snapshotDir, "wave-v0.1.14-v0.1.15.md.next")));

        assert.strictEqual(
          yield* git(checkoutRepo, "rev-parse", "refs/canicode-watch/t3code/main"),
          targetCommit,
        );
        assert.strictEqual(
          yield* git(checkoutRepo, "rev-parse", "refs/remotes/origin/main"),
          canicodeHead,
        );
        assert.strictEqual(
          yield* git(
            checkoutRepo,
            "rev-parse",
            "refs/canicode-watch/custody/sync/forks-2026-12-23",
          ),
          baseCommit,
        );
        assert.strictEqual(
          yield* git(
            checkoutRepo,
            "for-each-ref",
            "--format=%(refname)",
            "refs/canicode-watch/t3code/stale",
          ),
          "",
        );

        const calls = yield* readJsonLines<{
          tool: string;
          args: string[];
          env?: { remoteUrl: string | null; head: string | null };
        }>(callsLog);
        assert.deepStrictEqual(
          calls.map((c) => c.tool),
          ["scanner", "watch", "preflight", "watch"],
        );
        assert.includeMembers(calls[0]!.args, [
          "--config",
          path.join(stateDir, "policy.json"),
          "--cache-dir",
          stateDir,
          "--out",
          path.join(stateDir, "next.json"),
        ]);
        assert.notInclude(calls[0]!.args, "--state");
        assert.deepStrictEqual(calls[0]!.env, {
          remoteUrl: remoteRepo,
          head: canicodeHead,
        });
        assert.deepStrictEqual(calls[1]!.args, [
          "--manifest",
          path.join(stateDir, "next.json"),
          "--skip-wave",
        ]);
        assert.deepStrictEqual(calls[2]!.args, [
          "--base-tag",
          "v0.1.14",
          "--target-tag",
          "v0.1.15",
          "--repo-dir",
          path.join(stateDir, "mirror.git"),
          "--canicode-ref",
          canicodeHead,
          "--s2code-ref",
          "refs/canicode-watch/s2code/main",
          "--m3code-ref",
          "refs/canicode-watch/m3code/main",
          "--policy-path",
          path.join(stateDir, "policy.json"),
          "--json-out",
          path.join(snapshotDir, "wave-v0.1.14-v0.1.15.json.next"),
          "--md-out",
          path.join(snapshotDir, "wave-v0.1.14-v0.1.15.md.next"),
        ]);
        assert.deepStrictEqual(calls[3]!.args, [
          "--preflight-json",
          path.join(snapshotDir, "wave-v0.1.14-v0.1.15.json"),
        ]);

        // Second run with updated canicodeBaseline passes --state and skips wave-preflight (no tag > v0.1.15)
        yield* fs.writeFileString(callsLog, "");
        const baselineAdvancedPolicy = makeV2Policy({
          canicodeBaseline: {
            upstreamTag: "v0.1.15",
            upstreamCommit: targetCommit,
            effectVersion: "4.2.0",
          },
        });
        yield* writeJson(
          path.join(seedRepo, "docs/internals/upstream-watch.json"),
          baselineAdvancedPolicy,
        );
        yield* git(seedRepo, "add", "docs/internals/upstream-watch.json");
        yield* git(seedRepo, "commit", "-m", "advance baseline");
        yield* git(seedRepo, "push", remoteRepo, "refs/heads/main:refs/heads/main");
        const secondCanicodeHead = yield* git(seedRepo, "rev-parse", "HEAD");

        yield* runFeederWithEnv(
          defaultFeederWatchArgs,
          { ...baseEnv, CANICODE_UPSTREAM_LOCK_HELD: "1" },
          { scriptPath: script, canicodeRemoteUrl: remoteRepo },
        );
        const secondCalls = yield* readJsonLines<{
          tool: string;
          args: string[];
          env?: { remoteUrl: string | null; head: string | null };
        }>(callsLog);
        assert.deepStrictEqual(
          secondCalls.map((c) => c.tool),
          ["scanner", "watch"],
        );
        assert.includeMembers(secondCalls[0]!.args, ["--state", path.join(stateDir, "scan.json")]);
        assert.deepStrictEqual(secondCalls[0]!.env, {
          remoteUrl: remoteRepo,
          head: secondCanicodeHead,
        });
        assert.strictEqual(
          yield* git(checkoutRepo, "rev-parse", "refs/remotes/origin/main"),
          secondCanicodeHead,
        );
        assert.strictEqual(
          yield* git(
            checkoutRepo,
            "rev-parse",
            "refs/canicode-watch/custody/sync/forks-2026-12-23",
          ),
          baseCommit,
        );

        // Reject scanner manifests whose canicodeHead does not match the validated origin/main commit
        yield* fs.writeFileString(callsLog, "");
        const mismatchError = yield* Effect.flip(
          runFeederWithEnv(
            defaultFeederWatchArgs,
            {
              ...baseEnv,
              CANICODE_UPSTREAM_LOCK_HELD: "1",
              FAKE_SCANNER_REPORT_HEAD: baseCommit,
            },
            { scriptPath: script, canicodeRemoteUrl: remoteRepo },
          ),
        );
        assert.strictEqual(mismatchError._tag, "FeederError");
        assert.include(mismatchError.message, "does not match validated origin/main");
        const mismatchCalls = yield* readJsonLines<{ tool: string; args: string[] }>(callsLog);
        assert.deepStrictEqual(
          mismatchCalls.map((c) => c.tool),
          ["scanner"],
        );
        // Third run with drifted non-baseline field fails with FeederError
        const driftedPolicy = makeV2Policy({
          forkSyncCadenceDays: 7,
          canicodeBaseline: {
            upstreamTag: "v0.1.15",
            upstreamCommit: targetCommit,
            effectVersion: "4.2.0",
          },
        });
        yield* writeJson(path.join(seedRepo, "docs/internals/upstream-watch.json"), driftedPolicy);
        yield* git(seedRepo, "add", "docs/internals/upstream-watch.json");
        yield* git(seedRepo, "commit", "-m", "drift policy");
        yield* git(seedRepo, "push", remoteRepo, "refs/heads/main:refs/heads/main");

        const driftError = yield* Effect.flip(
          runFeederWithEnv(
            defaultFeederWatchArgs,
            { ...baseEnv, CANICODE_UPSTREAM_LOCK_HELD: "1" },
            { scriptPath: script, canicodeRemoteUrl: remoteRepo },
          ),
        );
        assert.strictEqual(driftError._tag, "FeederError");
        assert.include(driftError.message, "drifted");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

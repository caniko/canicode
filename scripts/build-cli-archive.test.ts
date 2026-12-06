import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as HostProcess from "@t3tools/shared/HostProcess";

import {
  awaitCliNotarization,
  cliArchiveFileName,
  signMacArchiveContents,
  signWindowsArchiveExecutables,
  stageNativeBinary,
  stageNodeRuntime,
} from "./build-cli-archive.ts";

const signedEnv = {
  T3CODE_CLI_MAC_SIGN_IDENTITY: "Developer ID Application: Test (TEAM)",
  APPLE_API_KEY: "/tmp/AuthKey_TEST.p8",
  APPLE_API_KEY_ID: "TEST",
  APPLE_API_ISSUER: "issuer",
};

it.each([
  ["linux", "x64", "canicode-1.2.3-linux-x64.tar.gz"],
  ["mac", "arm64", "canicode-1.2.3-darwin-arm64.tar.gz"],
  ["win", "arm64", "canicode-1.2.3-win32-arm64.zip"],
] as const)("names the %s %s download for the npm launcher", (platform, arch, expected) => {
  assert.equal(cliArchiveFileName("1.2.3", platform, arch), expected);
});

type NotaryReply = { readonly exitCode: number; readonly stdout?: string };

/** Stands in for `xcrun notarytool`, codesign and ditto; records each invocation. */
function stubSpawner(notary: (subcommand: string) => NotaryReply) {
  const calls: Array<ReadonlyArray<string>> = [];
  const spawner = ChildProcessSpawner.make((command) => {
    const argv = ChildProcess.isStandardCommand(command)
      ? [command.command, ...command.args.map(String)]
      : [];
    calls.push(argv);
    const reply = argv[1] === "notarytool" ? notary(argv[2] ?? "") : { exitCode: 0 };
    return Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(reply.exitCode)),
        exitStatus: Effect.succeed({
          _tag: "Exited",
          code: ChildProcessSpawner.ExitCode(reply.exitCode),
        }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: reply.stdout ? Stream.make(new TextEncoder().encode(reply.stdout)) : Stream.empty,
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    );
  });
  return { calls, spawner };
}

const withStubs = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  stub: ReturnType<typeof stubSpawner>,
  env: Record<string, string> = signedEnv,
) =>
  effect.pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, stub.spawner),
    Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
  );

const makeContent = Effect.fn("test.makeContent")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-notary-" });
  const contentDir = path.join(root, "content");
  yield* fs.makeDirectory(contentDir);
  const executablePath = path.join(contentDir, "t3");
  yield* fs.writeFileString(executablePath, "t3");
  return { root, contentDir, executablePath, submissionFile: path.join(root, "submission") };
});

const notarySubcommands = (calls: ReadonlyArray<ReadonlyArray<string>>) =>
  calls.filter((argv) => argv[1] === "notarytool").map((argv) => argv.slice(2));

it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "runs staged JavaScript with an empty PATH",
  () =>
    Effect.gen(function* () {
      const { root, contentDir } = yield* makeContent();
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const node = yield* HostProcess.ExecutablePath;
      const nodeRuntime = path.join(root, "node fixture");
      yield* fs.writeFileString(
        nodeRuntime,
        `#!/bin/sh\nexec '${node.replaceAll("'", "'\\''")}' "$@"\n`,
      );
      const serverDist = path.join(root, "dist");
      for (const dir of ["chunks", "client", "resource-monitor"]) {
        yield* fs.makeDirectory(path.join(serverDist, dir), { recursive: true });
      }
      yield* fs.writeFileString(
        path.join(serverDist, "bin.mjs"),
        'import version from "./chunks/version.cjs"; console.log(version, process.argv[2]);',
      );
      yield* fs.writeFileString(
        path.join(serverDist, "chunks/version.cjs"),
        'module.exports = "1.2.3";',
      );
      yield* fs.writeFileString(path.join(serverDist, "client/sw.js"), "not a server chunk");
      yield* fs.writeFileString(
        path.join(serverDist, "resource-monitor/helper.js"),
        "not a server chunk",
      );

      yield* stageNodeRuntime({ nodeRuntime, serverDist, contentDir });
      for (const executable of [path.join(contentDir, "canicode"), "./canicode"]) {
        const stdout = yield* spawner.string(
          ChildProcess.make(executable, ["two words"], {
            cwd: contentDir,
            env: { PATH: "" },
            extendEnv: false,
          }),
        );
        assert.equal(stdout.trim(), "1.2.3 two words");
      }
      assert.isFalse(yield* fs.exists(path.join(contentDir, "client")));
      assert.isFalse(yield* fs.exists(path.join(contentDir, "resource-monitor")));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.layer(NodeServices.layer)("build-cli-archive portable Node", (it) => {
  it.effect("rejects a missing Node file, a directory, or a missing server entrypoint", () =>
    Effect.gen(function* () {
      const { root, contentDir, executablePath } = yield* makeContent();
      const path = yield* Path.Path;
      const missing = path.join(root, "missing");
      for (const nodeRuntime of [missing, root]) {
        const error = yield* stageNodeRuntime({ nodeRuntime, serverDist: root, contentDir }).pipe(
          Effect.flip,
        );
        assert.include(error.message, "--node-runtime must point to an existing regular file");
      }
      const error = yield* stageNodeRuntime({
        nodeRuntime: executablePath,
        serverDist: root,
        contentDir,
      }).pipe(Effect.flip);
      assert.include(error.message, path.join(root, "bin.mjs"));
    }).pipe(Effect.scoped),
  );
});

it.layer(NodeServices.layer)("build-cli-archive native sidecar", (it) => {
  it.effect("stages an explicit sidecar beside the CLI with the target name and mode", () =>
    Effect.gen(function* () {
      const { root, contentDir } = yield* makeContent();
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const hostPlatform = yield* HostProcess.Platform;
      const source = path.join(root, "rust-build-output");
      yield* fs.writeFileString(source, "sidecar", { mode: 0o644 });

      for (const [platform, name] of [
        ["linux", "canicode-native"],
        ["win", "canicode-native.exe"],
      ] as const) {
        yield* stageNativeBinary({
          repoRoot: root,
          contentDir,
          platform,
          arch: "arm64",
          nativeBin: Option.some(source),
        });
        const staged = path.join(contentDir, name);
        assert.equal(yield* fs.readFileString(staged), "sidecar");
        if (platform === "linux" && hostPlatform !== "win32") {
          assert.equal((yield* fs.stat(staged)).mode & 0o777, 0o755);
        }
      }
    }).pipe(Effect.scoped),
  );

  it.effect("auto-discovers a host build but does not package it for another target", () =>
    Effect.gen(function* () {
      const { root, contentDir } = yield* makeContent();
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const release = path.join(root, "target", "release");
      const name = "canicode-native.exe";
      const input = {
        repoRoot: root,
        contentDir,
        platform: "win",
        nativeBin: Option.none(),
      } as const;
      yield* fs.makeDirectory(release, { recursive: true });
      yield* fs.writeFileString(path.join(release, name), "host build");

      yield* stageNativeBinary({ ...input, arch: "arm64" });
      assert.isFalse(yield* fs.exists(path.join(contentDir, name)));
      yield* stageNativeBinary({ ...input, arch: "x64" });
      assert.equal(yield* fs.readFileString(path.join(contentDir, name)), "host build");
    }).pipe(
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provideService(HostProcess.Architecture, "x64"),
      Effect.scoped,
    ),
  );

  it.effect("rejects a missing explicit path or a directory instead of falling back", () =>
    Effect.gen(function* () {
      const { root, contentDir, executablePath } = yield* makeContent();
      const path = yield* Path.Path;
      for (const source of [path.join(root, "missing"), root, path.join(executablePath, "child")]) {
        const error = yield* stageNativeBinary({
          repoRoot: root,
          contentDir,
          platform: "linux",
          arch: "x64",
          nativeBin: Option.some(source),
        }).pipe(Effect.flip);
        assert.include(error.message, source);
        assert.include(error.message, "--native-bin must point to an existing regular file");
      }
    }).pipe(Effect.scoped),
  );

  it.effect("signs both Windows executables, clearing the stale entry only on the SEA", () =>
    Effect.gen(function* () {
      const { contentDir } = yield* makeContent();
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const executable = path.join(contentDir, "canicode.exe");
      const native = path.join(contentDir, "canicode-native.exe");
      const sea = new Uint8Array(512);
      const header = new DataView(sea.buffer);
      header.setUint32(0x3c, 64, true);
      header.setUint32(64, 0x4550, true);
      header.setUint16(88, 0x20b, true);
      const securityEntry = 88 + 112 + 4 * 8;
      header.setUint32(securityEntry, 300, true);
      header.setUint32(securityEntry + 4, 25, true);
      yield* fs.writeFile(executable, sea);
      yield* fs.writeFile(native, sea);

      const stub = stubSpawner(() => ({ exitCode: 0 }));
      yield* withStubs(signWindowsArchiveExecutables(executable, native), stub, {
        AZURE_TRUSTED_SIGNING_ENDPOINT: "https://example.test",
        AZURE_TRUSTED_SIGNING_ACCOUNT_NAME: "account",
        AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME: "profile",
      });
      assert.deepEqual(
        stub.calls.map(([command, ...args]) => [command, args.at(-1)?.split(" -Files ")[1]]),
        [
          ["pwsh", `'${executable}'`],
          ["pwsh", `'${native}'`],
        ],
      );
      assert.deepEqual(
        (yield* fs.readFile(executable)).slice(securityEntry, securityEntry + 8),
        new Uint8Array(8),
      );
      assert.deepEqual(yield* fs.readFile(native), sea);
    }).pipe(Effect.provideService(HostProcess.Platform, "win32"), Effect.scoped),
  );
});

it.layer(NodeServices.layer)("build-cli-archive notarization", (it) => {
  it.effect("records a deferred submission without waiting, then gates on Accepted", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      // Apple documents id and path for an unwaited submit; a pending status must not fail it.
      for (const submitted of [
        '{"id":"new-id","message":"Successfully uploaded file","path":"t3.zip"}',
        '{"id":"new-id","status":"In Progress"}',
      ]) {
        const content = yield* makeContent();
        const runtimeDir = path.join(content.contentDir, "runtime");
        const nodePath = path.join(runtimeDir, "node");
        const launcher = path.join(content.contentDir, "canicode");
        yield* fs.makeDirectory(runtimeDir);
        yield* fs.writeFileString(nodePath, "node");
        yield* fs.writeFileString(launcher, "#!/bin/sh\n");
        const nativeExecutablePath = path.join(content.contentDir, "canicode-native");
        yield* fs.writeFileString(nativeExecutablePath, "sidecar");
        yield* fs.writeFileString(content.submissionFile, "stale-id");
        const stub = stubSpawner((subcommand) =>
          subcommand === "submit"
            ? { exitCode: 0, stdout: submitted }
            : { exitCode: 0, stdout: '{"id":"new-id","status":"Accepted"}' },
        );

        yield* withStubs(
          signMacArchiveContents({
            repoRoot: content.root,
            contentDir: content.contentDir,
            executablePath: nodePath,
            nativeExecutablePath,
            notarySubmissionFile: Option.some(content.submissionFile),
          }),
          stub,
        );
        const signed = stub.calls.filter((argv) => argv[0] === "codesign");
        assert.deepEqual(
          signed.map((argv) => argv.at(-1)),
          [nativeExecutablePath, nodePath],
        );
        assert.notInclude(signed[0] ?? [], "--entitlements");
        assert.include(signed[1] ?? [], "--entitlements");
        assert.equal(yield* fs.readFileString(content.submissionFile), "new-id");
        const [submit] = notarySubcommands(stub.calls);
        assert.equal(submit?.[0], "submit");
        assert.isFalse(submit?.includes("--wait"));
        const ditto = stub.calls.find((argv) => argv[0] === "ditto");
        const zip = submit?.[1] ?? "";
        assert.deepEqual(ditto, ["ditto", "-c", "-k", "--keepParent", content.contentDir, zip]);
        assert.equal(path.dirname(zip), path.dirname(content.contentDir));

        yield* withStubs(awaitCliNotarization(content.submissionFile), stub);
        assert.deepEqual(notarySubcommands(stub.calls)[1]?.slice(0, 2), ["wait", "new-id"]);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("fails the gate unless Apple accepted the submission", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cases: ReadonlyArray<{
        readonly name: string;
        readonly wait: NotaryReply;
        readonly submitted?: boolean;
        readonly env?: Record<string, string>;
        readonly error: string | undefined;
        readonly fetchesLog?: boolean;
      }> = [
        {
          name: "invalid",
          wait: { exitCode: 0, stdout: '{"id":"sub","status":"Invalid"}' },
          error: "CliArchiveNotarizationRejectedError",
          fetchesLog: true,
        },
        {
          name: "rejected with a non-zero exit",
          wait: { exitCode: 1, stdout: '{"id":"sub","status":"Rejected"}' },
          error: "CliArchiveNotarizationRejectedError",
          fetchesLog: true,
        },
        {
          name: "still in progress",
          wait: { exitCode: 0, stdout: '{"id":"sub","status":"In Progress"}' },
          error: "CliArchiveNotarizationRejectedError",
        },
        {
          name: "still in progress with a non-zero exit",
          wait: { exitCode: 1, stdout: '{"id":"sub","status":"In Progress"}' },
          error: "CliArchiveCommandFailedError",
        },
        {
          name: "notarytool failed",
          wait: { exitCode: 69 },
          error: "CliArchiveCommandFailedError",
        },
        {
          name: "no status",
          wait: { exitCode: 0, stdout: '{"id":"sub"}' },
          error: "CliArchiveNotarizationRejectedError",
        },
        {
          name: "accepted with a non-zero exit",
          wait: { exitCode: 1, stdout: '{"id":"sub","status":"Accepted"}' },
          error: "CliArchiveCommandFailedError",
        },
        {
          name: "submission missing",
          wait: { exitCode: 0, stdout: '{"id":"sub","status":"Accepted"}' },
          submitted: false,
          error: "CliArchiveInputMissingError",
        },
        {
          name: "submission without credentials",
          wait: { exitCode: 0, stdout: '{"id":"sub","status":"Accepted"}' },
          env: { T3CODE_CLI_MAC_SIGN_IDENTITY: signedEnv.T3CODE_CLI_MAC_SIGN_IDENTITY },
          error: "CliArchiveInputMissingError",
        },
        {
          name: "notarization not configured",
          wait: { exitCode: 0 },
          submitted: false,
          env: {},
          error: undefined,
        },
      ];
      for (const testCase of cases) {
        const content = yield* makeContent();
        if (testCase.submitted !== false) yield* fs.writeFileString(content.submissionFile, "sub");
        const stub = stubSpawner(() => testCase.wait);
        const exit = yield* withStubs(
          awaitCliNotarization(content.submissionFile),
          stub,
          testCase.env,
        ).pipe(Effect.flip, Effect.option);
        assert.equal(Option.getOrUndefined(exit)?._tag, testCase.error, testCase.name);
        assert.equal(
          notarySubcommands(stub.calls).some((argv) => argv[0] === "log"),
          testCase.fetchesLog ?? false,
          testCase.name,
        );
      }
    }).pipe(Effect.scoped),
  );

  it.effect("fails a standalone build whose waited submission is not Accepted", () =>
    Effect.gen(function* () {
      const content = yield* makeContent();
      const stub = stubSpawner(() => ({ exitCode: 0, stdout: '{"id":"sub","status":"Invalid"}' }));
      const error = yield* withStubs(
        signMacArchiveContents({
          repoRoot: content.root,
          contentDir: content.contentDir,
          executablePath: content.executablePath,
          nativeExecutablePath: undefined,
          notarySubmissionFile: Option.none(),
        }),
        stub,
      ).pipe(Effect.flip);
      assert.equal(error._tag, "CliArchiveNotarizationRejectedError");
      assert.isTrue(notarySubcommands(stub.calls)[0]?.includes("--wait"));
    }).pipe(Effect.scoped),
  );
});

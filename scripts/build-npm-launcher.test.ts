// @effect-diagnostics nodeBuiltinImport:off - Serves a fake GitHub Release over real HTTP to the published launcher.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeHttp from "node:http";

import { npmReleaseDatabaseMigration } from "@t3tools/shared/cliRelease";

import { buildNpmLauncher } from "./build-npm-launcher.ts";

const VERSION = "1.2.3";
const decodeManifest = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

const collect = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  stream.pipe(
    Stream.decodeText(),
    Stream.runFold(
      () => "",
      (acc, chunk) => acc + chunk,
    ),
  );

const run = Effect.fn("test.run")(function* (
  command: string,
  args: ReadonlyArray<string>,
  options: { readonly cwd: string; readonly env: Record<string, string | undefined> },
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(command, args, { cwd: options.cwd, env: options.env, extendEnv: false }),
  );
  const [stdout, stderr, exitCode] = yield* Effect.all(
    [collect(child.stdout), collect(child.stderr), child.exitCode.pipe(Effect.map(Number))],
    { concurrency: "unbounded" },
  );
  return { stdout, stderr, exitCode };
}, Effect.scoped);

const serveFakeRelease = Effect.fn("test.serveFakeRelease")(function* (
  root: string,
  executable = `#!/bin/sh
if [ -n "$CANICODE_TEST_CALLS" ]; then echo "$*|$CANICODE_NPM_LAUNCHER_PATH" >> "$CANICODE_TEST_CALLS"; fi
if [ "$1" = "--version" ]; then echo "${VERSION}"; exit 0; fi
echo "stub $* launcher=$CANICODE_NPM_LAUNCHER_PATH"
exit 7
`,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const key = `${yield* HostProcess.Platform}-${yield* HostProcess.Architecture}`;
  const stem = `canicode-${VERSION}-${key}`;
  const archiveName = `${stem}.tar.gz`;
  yield* fs.makeDirectory(path.join(root, "release", stem, "node_modules/native"), {
    recursive: true,
  });
  yield* fs.writeFileString(path.join(root, "release", stem, "canicode"), executable);
  yield* fs.chmod(path.join(root, "release", stem, "canicode"), 0o755);
  const tar = yield* run("tar", ["-czf", archiveName, stem], {
    cwd: path.join(root, "release"),
    env: { PATH: (yield* HostProcess.Environment).PATH },
  });
  assert.equal(tar.exitCode, 0, tar.stderr);
  const archive = yield* fs.readFile(path.join(root, "release", archiveName));
  let checksum = NodeCrypto.createHash("sha256").update(archive).digest("hex");
  const requests: Array<string> = [];
  const failures: Array<number> = [];
  const server = NodeHttp.createServer((request, response) => {
    requests.push(request.url ?? "");
    const failure = failures.shift();
    if (failure !== undefined) {
      response.writeHead(failure).end("upstream timed out");
    } else if (request.url === `/v${VERSION}/SHA256SUMS`) {
      response.end(`${checksum}  ${archiveName}\n`);
    } else if (request.url === `/v${VERSION}/${archiveName}`) {
      response.writeHead(200, { "Content-Length": archive.length }).end(archive);
    } else {
      response.writeHead(404).end();
    }
  });
  yield* Effect.acquireRelease(
    Effect.callback<void>((resume) => {
      server.listen(0, "127.0.0.1", () => resume(Effect.void));
    }),
    () =>
      Effect.callback<void>((resume) => {
        server.close(() => resume(Effect.void));
      }),
  );
  const address = server.address();
  if (address === null || typeof address === "string") return yield* Effect.die("no TCP address");
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    corruptChecksum: () => {
      checksum = "0".repeat(64);
    },
    failNextRequests: (...statuses: Array<number>) => {
      failures.push(...statuses);
    },
  };
});

it.layer(NodeServices.layer)("build-npm-launcher", (it) => {
  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "publishes a launcher that downloads, verifies, caches, and runs the release executable",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        // macOS temp directories sit under /var, a link to /private/var, and the launcher
        // reports the resolved path it runs from.
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-npm-launcher-test-" }),
        );
        const output = yield* buildNpmLauncher({
          version: VERSION,
          outputDir: path.join(root, "out"),
        });

        const manifest = yield* decodeManifest(
          yield* fs.readFileString(path.join(output.packageDir, "package.json")),
        );
        assert.equal(manifest.name, "@canicode/cli");
        assert.equal(manifest.version, VERSION);
        assert.deepStrictEqual(manifest.bin, {
          canicode: "./bin/canicode.mjs",
          c2: "./bin/canicode.mjs",
        });
        assert.isUndefined(manifest.dependencies);
        assert.deepStrictEqual(
          manifest.optionalDependencies,
          Object.fromEntries(
            [
              "linux-x64",
              "linux-arm64",
              "darwin-x64",
              "darwin-arm64",
              "win32-x64",
              "win32-arm64",
            ].map((key) => [`@canicode/native-${key}`, VERSION]),
          ),
        );
        assert.isAbove(npmReleaseDatabaseMigration(manifest) ?? 0, 0);

        const installed = path.join(root, "installed");
        yield* fs.makeDirectory(installed);
        const unpack = yield* run("tar", ["-xzf", output.tarball, "-C", installed], {
          cwd: root,
          env: { PATH: (yield* HostProcess.Environment).PATH },
        });
        assert.equal(unpack.exitCode, 0, unpack.stderr);
        const packageDir = path.join(installed, "package");
        for (const name of ["LICENSE", "NOTICE.md"]) {
          const source = yield* path.fromFileUrl(new URL(`../${name}`, import.meta.url));
          assert.equal(
            yield* fs.readFileString(path.join(packageDir, name)),
            yield* fs.readFileString(source),
          );
        }

        const release = yield* serveFakeRelease(root);
        // regression: #32897
        release.failNextRequests(504, 524);
        const home = path.join(root, "home");
        const env = {
          PATH: (yield* HostProcess.Environment).PATH,
          CANICODE_HOME: home,
          CANICODE_TEST_CALLS: path.join(root, "calls"),
          CANICODE_RELEASE_BASE_URL: release.baseUrl,
        };
        const launcher = path.join(packageDir, "bin/canicode.mjs");
        const first = yield* run(process.execPath, [launcher, "serve", "a b"], {
          cwd: root,
          env,
        });
        assert.equal(first.stdout.trim(), `stub serve a b launcher=${launcher}`, first.stderr);
        assert.equal(first.exitCode, 7);
        assert.deepStrictEqual(
          (yield* fs.readFileString(env.CANICODE_TEST_CALLS)).trim().split("\n"),
          ["--version|", `serve a b|${launcher}`],
        );
        const versionDir = path.join(home, "runtime/versions", VERSION);
        assert.equal(
          (yield* fs.readFileString(path.join(versionDir, ".install-complete"))).trim(),
          VERSION,
        );
        assert.isTrue(yield* fs.exists(path.join(versionDir, "node_modules/native")));
        assert.deepStrictEqual(
          (yield* fs.readDirectory(path.join(home, "runtime/versions"))).sort(),
          [VERSION],
        );

        const requestsAfterFirst = release.requests.length;
        const second = yield* run(process.execPath, [launcher, "--version"], { cwd: root, env });
        assert.equal(second.exitCode, 0);
        assert.equal(release.requests.length, requestsAfterFirst);
        assert.deepStrictEqual(
          (yield* fs.readFileString(env.CANICODE_TEST_CALLS)).trim().split("\n"),
          ["--version|", `serve a b|${launcher}`, `--version|${launcher}`],
        );

        yield* fs.writeFileString(path.join(versionDir, "canicode"), "#!/t3-test-missing-loader\n");
        for (const _attempt of [1, 2]) {
          const cached = yield* run(process.execPath, [launcher, "serve"], { cwd: root, env });
          assert.equal(cached.exitCode, 1, cached.stderr);
          assert.include(cached.stderr, "could not run");
          assert.equal(release.requests.length, requestsAfterFirst);
          assert.equal(
            yield* fs.readFileString(path.join(versionDir, ".install-complete")),
            `${VERSION}\n`,
          );
        }

        const versionExecutable = path.join(versionDir, "canicode");
        for (const asDirectory of [false, true]) {
          const previousRequests = release.requests.length;
          yield* fs.remove(versionExecutable);
          if (asDirectory) yield* fs.makeDirectory(versionExecutable);
          const repaired = yield* run(process.execPath, [launcher, "--version"], {
            cwd: root,
            env,
          });
          assert.equal(repaired.exitCode, 0, repaired.stderr);
          assert.equal(repaired.stdout.trim(), VERSION);
          assert.equal(release.requests.length, previousRequests + 2);
        }

        const ipcServer = path.join(home, "runtime/versions", VERSION, "canicode");
        yield* fs.writeFileString(
          ipcServer,
          `#!${process.execPath}\nprocess.on("SIGTERM", () => process.exit(23));\nprocess.on("message", (m) => process.send({ reply: m }));\nprocess.send({ args: process.argv.slice(2) });\n`,
        );
        const legacy = NodeChildProcess.fork(
          path.join(packageDir, "bin/canicode.mjs"),
          ["__service-preflight", "a b"],
          { env, silent: true },
        );
        yield* Effect.promise(async () => {
          assert.deepStrictEqual((await NodeEvents.EventEmitter.once(legacy, "message"))[0], {
            args: ["__service-preflight", "a b"],
          });
          const reply = NodeEvents.EventEmitter.once(legacy, "message");
          legacy.send({ type: "trial-accepted" });
          assert.deepStrictEqual((await reply)[0], { reply: { type: "trial-accepted" } });
          const exit = NodeEvents.EventEmitter.once(legacy, "exit");
          legacy.kill("SIGTERM");
          assert.deepStrictEqual(await exit, [23, null]);
        });

        const raceHome = path.join(root, "race-home");
        const launch = run(process.execPath, [launcher, "--version"], {
          cwd: root,
          env: { ...env, CANICODE_HOME: raceHome },
        });
        const [one, two] = yield* Effect.all([launch, launch], { concurrency: "unbounded" });
        assert.equal(one.exitCode, 0, one.stderr);
        assert.equal(two.exitCode, 0, two.stderr);
        assert.deepStrictEqual(yield* fs.readDirectory(path.join(raceHome, "runtime/versions")), [
          VERSION,
        ]);

        const foreignHome = path.join(root, "foreign-home");
        const foreignRuntime = path.join(foreignHome, "runtime/versions", VERSION);
        yield* fs.makeDirectory(foreignRuntime, { recursive: true });
        yield* fs.writeFileString(path.join(foreignHome, ".product-identity"), "canicode\n");
        yield* fs.writeFileString(path.join(foreignRuntime, "canicode"), "leave untouched");
        yield* fs.writeFileString(path.join(foreignRuntime, ".install-complete"), `${VERSION}\n`);
        const foreign = yield* run(process.execPath, [launcher, "--version"], {
          cwd: root,
          env: { ...env, CANICODE_HOME: foreignHome },
        });
        assert.equal(foreign.exitCode, 1);
        assert.include(foreign.stderr, "Refusing to replace unowned runtime");
        assert.equal(
          yield* fs.readFileString(path.join(foreignRuntime, "canicode")),
          "leave untouched",
        );

        // While another launch holds the lock, a stale folder is left alone and the error says
        // how to clear a lock left by a crash.
        const staleOnlyHome = path.join(root, "stale-only-home");
        const staleOnlyDir = path.join(staleOnlyHome, "runtime/versions", VERSION);
        yield* fs.makeDirectory(staleOnlyDir, { recursive: true });
        yield* fs.writeFileString(path.join(staleOnlyHome, ".product-identity"), "canicode\n");
        yield* fs.writeFileString(path.join(staleOnlyDir, ".install-product"), "canicode\n");
        yield* fs.writeFileString(path.join(staleOnlyDir, "canicode"), "incomplete");
        yield* fs.makeDirectory(`${staleOnlyDir}.lock`);
        const locked = yield* run(process.execPath, [launcher, "--version"], {
          cwd: root,
          env: { ...env, CANICODE_HOME: staleOnlyHome },
        });
        assert.equal(locked.exitCode, 1);
        assert.include(locked.stderr, `delete ${staleOnlyDir}.lock`);
        assert.equal(yield* fs.readFileString(path.join(staleOnlyDir, "canicode")), "incomplete");

        // Without a peer, the stale folder is replaced by our own download.
        yield* fs.remove(`${staleOnlyDir}.lock`, { recursive: true });
        const replaced = yield* run(process.execPath, [launcher, "--version"], {
          cwd: root,
          env: { ...env, CANICODE_HOME: staleOnlyHome },
        });
        assert.equal(replaced.stdout.trim(), VERSION, replaced.stderr);
        assert.equal(replaced.exitCode, 0);
        assert.deepStrictEqual(
          yield* fs.readDirectory(path.join(staleOnlyHome, "runtime/versions")),
          [VERSION],
        );

        release.corruptChecksum();
        const corrupt = yield* run(process.execPath, [launcher, "--version"], {
          cwd: root,
          env: { ...env, CANICODE_HOME: path.join(root, "other-home") },
        });
        assert.equal(corrupt.exitCode, 1);
        assert.include(corrupt.stderr, "checksum mismatch");
        assert.deepStrictEqual(
          yield* fs.readDirectory(path.join(root, "other-home/runtime/versions")),
          [],
        );

        const nativeName = `@canicode/native-${yield* HostProcess.Platform}-${yield* HostProcess.Architecture}`;
        const native = path.join(packageDir, "node_modules", nativeName, "bin", "canicode");
        yield* fs.makeDirectory(path.dirname(native), { recursive: true });
        yield* fs.writeFileString(native, '#!/bin/sh\nprintf "native: %s\\n" "$1"\nexit 19\n', {
          mode: 0o755,
        });
        const nativeRequests = release.requests.length;
        const nativeRun = yield* run(process.execPath, [launcher, "native-argument"], {
          cwd: root,
          env,
        });
        assert.equal(nativeRun.stdout.trim(), "native: native-argument", nativeRun.stderr);
        assert.equal(nativeRun.exitCode, 19);
        assert.equal(release.requests.length, nativeRequests);
      }),
  );
});

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { ClaudeSettings, ProviderInstanceId } from "@t3tools/contracts";
import { makeWorkspaceResolver } from "@t3tools/provider-core/server/textGenerationOperations";
import { composeWorkspaceConsumerEnv } from "@t3tools/provider-core/server/workspaceEnvironment";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { createModelSelection } from "@t3tools/shared/model";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcessSpawner } from "effect/process";
import { expect } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import { processProbeSource } from "../testUtils/processProbe.ts";
import {
  SYNTHETIC_CLAUDE_CAPABLE_MODEL,
  SYNTHETIC_CLAUDE_MODEL_CATALOG,
  SYNTHETIC_CLAUDE_STANDARD_MODEL,
} from "../provider/ClaudeModelCatalog.testFixtures.ts";
import * as TextGeneration from "./TextGeneration.ts";
import { sanitizeThreadTitle } from "@t3tools/provider-core/server/textGenerationUtils";
import { makeClaudeTextGeneration } from "./ClaudeTextGeneration.ts";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
const decodeClaudeSettings = Schema.decodeSync(ClaudeSettings);

const layerClaudeTextGenerationTest = ServerConfig.ServerConfig.layerTest(process.cwd(), {
  prefix: "t3code-claude-text-generation-test-",
}).pipe(Layer.provideMerge(NodeServices.layer));

// The stub behaviour lives in Node so the same implementation runs on Windows,
// where a shebang file is not executable and would fall through to the real
// Claude CLI on PATH; `writeFakeCli` picks the launcher shape per host.
function makeFakeClaudeBinary(dir: string, lifecyclePort?: number) {
  return Effect.gen(function* () {
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const platform = yield* HostProcess.Platform;
    const binDir = path.join(dir, "bin");
    const fixturePath = yield* path.fromFileUrl(
      new URL("./testing/ClaudeTextGeneration.fixture.mjs", import.meta.url),
    );
    const source = yield* fs.readFileString(fixturePath);
    writeFakeCli({
      directory: binDir,
      name: "claude",
      platform,
      source:
        lifecyclePort === undefined
          ? source
          : `process.on("SIGTERM", () => {}); ${processProbeSource(lifecyclePort)}`,
    });
    return binDir;
  });
}

function withFakeClaudeEnv<A, E, R>(
  input: {
    output: string;
    rejectsNoSessionPersistence?: boolean;
    lifecyclePort?: number;
    exitCode?: number;
    stderr?: string;
    argsMustContain?: string;
    expectedTools?: string;
    argsMustNotContain?: string;
    stdinMustContain?: string;
    imageRejection?: string;
    imageAttemptLog?: string;
    configDirMustBe?: string;
    cwdMustNotBe?: string;
    settingsLog?: string;
    claudeConfig?: Partial<ClaudeSettings>;
  },
  effectFn: (textGeneration: TextGeneration.TextGeneration["Service"]) => Effect.Effect<A, E, R>,
) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-claude-text-" });
    const binDir = yield* makeFakeClaudeBinary(tempDir, input.lifecyclePort);
    const pathDelimiter = (yield* HostProcess.isWindows) ? ";" : ":";
    const hostEnv = yield* HostProcess.Environment;
    const fakeClaudeEnv: Record<string, string | undefined> = {
      T3_FAKE_CLAUDE_OUTPUT: input.output,
      T3_FAKE_CLAUDE_REJECTS_NO_SESSION_PERSISTENCE: input.rejectsNoSessionPersistence
        ? "1"
        : undefined,
      T3_FAKE_CLAUDE_EXIT_CODE: input.exitCode === undefined ? undefined : String(input.exitCode),
      T3_FAKE_CLAUDE_STDERR: input.stderr,
      T3_FAKE_CLAUDE_EXPECTED_TOOLS: input.expectedTools,
      T3_FAKE_CLAUDE_ARGS_MUST_CONTAIN: input.argsMustContain,
      T3_FAKE_CLAUDE_ARGS_MUST_NOT_CONTAIN: input.argsMustNotContain,
      T3_FAKE_CLAUDE_STDIN_MUST_CONTAIN: input.stdinMustContain,
      T3_FAKE_CLAUDE_IMAGE_REJECTION: input.imageRejection,
      T3_FAKE_CLAUDE_IMAGE_ATTEMPT_LOG: input.imageAttemptLog,
      T3_FAKE_CLAUDE_CWD_MUST_NOT_BE: input.cwdMustNotBe,
      T3_FAKE_CLAUDE_SETTINGS_LOG: input.settingsLog,
      T3_FAKE_CLAUDE_CONFIG_DIR_MUST_BE: input.configDirMustBe,
    };
    const environment: NodeJS.ProcessEnv = {
      ...Object.fromEntries(
        Object.entries(hostEnv).filter(([name]) => !name.startsWith("T3_FAKE_CLAUDE_")),
      ),
      ...Object.fromEntries(
        Object.entries(fakeClaudeEnv).filter(([, value]) => value !== undefined),
      ),
      PATH: `${binDir}${pathDelimiter}${hostEnv.PATH ?? ""}`,
    };

    const config = decodeClaudeSettings(input.claudeConfig ?? {});
    const textGeneration = yield* makeClaudeTextGeneration(
      config,
      environment,
      Effect.succeed(SYNTHETIC_CLAUDE_MODEL_CATALOG),
    );
    return yield* effectFn(textGeneration);
  }).pipe(Effect.scoped);
}

const reviewGuideInput = {
  number: 12,
  title: "Review a change",
  description: "",
  baseBranch: "main",
  baseCommit: "base",
  settledReview: "",
  modelSelection: createModelSelection(
    ProviderInstanceId.make("claudeAgent"),
    SYNTHETIC_CLAUDE_CAPABLE_MODEL,
  ),
};

it.layer(layerClaudeTextGenerationTest)("ClaudeTextGeneration", (it) => {
  it.effect("never expands a Windows executable with the workspace PATHEXT", () =>
    Effect.gen(function* () {
      const cwd = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const binaryPath = "C:\\Tools\\claude";
      const host = { PATHEXT: ".EXE", PATH: "C:\\Tools", USERPROFILE: "C:\\Users\\host" };
      const spawner = ChildProcessSpawner.make((command) => {
        if (command._tag !== "StandardCommand") return Effect.die("unexpected pipeline");
        expect(command.command).toBe(binaryPath);
        expect(command.options.shell).toBe(false);
        expect(command.options.env?.PATHEXT).toBe(".EXE;.CMD");
        return Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
            exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.encodeText(
              Stream.make('{"structured_output":{"title":"Host executable"}}'),
            ),
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          }),
        );
      });
      const generator = yield* makeClaudeTextGeneration(
        decodeClaudeSettings({ binaryPath }),
        host,
        Effect.succeed(SYNTHETIC_CLAUDE_MODEL_CATALOG),
        Effect.succeed,
        () =>
          Effect.succeed({
            cwd,
            environment: { ...host, PATHEXT: ".EXE;.CMD" },
            verify: Effect.void,
          }),
      ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
      const result = yield* generator.generateThreadTitle({
        cwd,
        modelSelection: reviewGuideInput.modelSelection,
        message: "title",
      });
      expect(result.title).toBe("Host executable");
    }).pipe(
      Effect.scoped,
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provideService(SpawnExecutableResolution, (command, _platform, env) =>
        env.PATHEXT?.includes(".CMD") ? `${command}.cmd` : undefined,
      ),
    ),
  );

  it.effect(
    "routes and launches titles with the live workspace but keeps reviews and managed calls isolated",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const platform = yield* HostProcess.Platform;
        const isWindows = platform === "win32";
        const root = yield* fs.makeTempDirectoryScoped();
        const cwd = path.join(root, "project");
        yield* fs.makeDirectory(cwd);
        const physical = yield* fs.realPath(cwd);
        const bin = path.join(root, "bin");
        writeFakeCli({
          directory: cwd,
          name: "claude",
          platform,
          source: `throw new Error("Claude was resolved on the workspace PATH");`,
        });
        writeFakeCli({
          directory: bin,
          name: "claude",
          platform,
          source: `
          import { basename } from "node:path";
          for await (const _ of process.stdin) {}
          const title = process.env.ANTHROPIC_BASE_URL + " " + basename(process.cwd());
          process.stdout.write(JSON.stringify({ structured_output: { title, stops: [], transcription: title } }));
        `,
        });
        const host = yield* HostProcess.Environment;
        const environment = {
          ...host,
          PATH: bin + (isWindows ? ";" : ":") + (host.PATH ?? ""),
          ANTHROPIC_BASE_URL: "host",
        };
        let managed = false;
        let replace = false;
        let generation = "first";
        let revoke = false;
        const probes: string[] = [];
        const routes: Array<[string | null, string | undefined]> = [];
        const generator = yield* makeClaudeTextGeneration(
          decodeClaudeSettings({}),
          environment,
          Effect.succeed(SYNTHETIC_CLAUDE_MODEL_CATALOG),
          (catalog, directory, _settings, env, _sources, canLaunch) =>
            Effect.gen(function* () {
              routes.push([directory, env?.ANTHROPIC_BASE_URL]);
              if (revoke) generation = "second";
              if (replace) {
                yield* fs.rename(cwd, path.join(root, "previous"));
                yield* fs.makeDirectory(cwd);
              }
              if (!managed && directory && path.basename(directory) === "claude-title") {
                expect(canLaunch && (yield* canLaunch)).toBe(!revoke && !replace);
              }
              return catalog;
            }).pipe(Effect.orDie),
          makeWorkspaceResolver({
            fileSystem: fs,
            path,
            isWindows,
            hostEnvironment: environment,
            managed: Effect.sync(() => managed),
            compose: (delta, baseEnv) =>
              composeWorkspaceConsumerEnv({ kind: "provider", baseEnv, delta, isWindows }).env,
            service: {
              resolve: (input) =>
                Effect.sync(() => {
                  probes.push(input.cwd);
                  return {
                    ...input,
                    status: "ready" as const,
                    source: "approved-local" as const,
                    generation,
                    resolvedAtMs: 0,
                    rcPath: path.join(cwd, ".envrc"),
                    delta: {
                      ANTHROPIC_BASE_URL: "workspace",
                      PATH: cwd + (isWindows ? ";" : ":") + (host.PATH ?? ""),
                    },
                  };
                }),
            },
          }),
        );
        const modelSelection = reviewGuideInput.modelSelection;
        const title = generator.generateThreadTitle({ cwd, message: "hello", modelSelection });
        expect((yield* title).title).toBe("workspace claude-title");
        const scratch = path.join(
          (yield* ServerConfig.ServerConfig).providerStatusCacheDir,
          "claude-title",
        );
        expect(routes.at(-1)).toEqual([scratch, "workspace"]);
        expect(new Set(probes)).toEqual(new Set([physical]));
        probes.length = 0;
        managed = true;
        expect((yield* title).title).toBe("host claude-title");
        expect(routes.at(-1)).toEqual([scratch, "host"]);
        managed = false;
        yield* generator.generateReviewGuide({ ...reviewGuideInput, cwd, projectCwd: root });
        expect(routes.at(-1)).toEqual([physical, "host"]);
        const cleanup = yield* generator.generateTranscriptionPostProcessing({
          cwd,
          modelSelection,
          prompt: "clean up",
        });
        expect(cleanup.transcription).toBe("host project");
        expect(probes).toEqual([]);
        revoke = true;
        expect((yield* Effect.flip(title)).detail).toContain("changed during text generation");
        if (!isWindows) {
          revoke = false;
          replace = true;
          expect((yield* Effect.flip(title)).detail).toContain("changed during text generation");
        }
      }).pipe(Effect.scoped),
  );

  it.effect("releases the request permit before a timed-out CLI is reaped", () =>
    Effect.gen(function* () {
      const permit = yield* Semaphore.make(1);
      const started = yield* Deferred.make<void>();
      const reaping = yield* Deferred.make<void>();
      const allowReap = yield* Deferred.make<void>();
      const reaped = yield* Deferred.make<void>();
      const nativeSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          yield* Effect.addFinalizer(() => Deferred.succeed(reaped, undefined));
          const child = yield* nativeSpawner.spawn(command);
          yield* Effect.addFinalizer(() =>
            Deferred.succeed(reaping, undefined).pipe(Effect.andThen(Deferred.await(allowReap))),
          );
          yield* Deferred.succeed(started, undefined);
          return ChildProcessSpawner.makeHandle({ ...child, exitCode: Effect.never });
        }),
      );
      yield* withFakeClaudeEnv({ output: "" }, (textGeneration) =>
        Effect.gen(function* () {
          const result = yield* textGeneration
            .generateReviewGuide({
              ...reviewGuideInput,
              cwd: process.cwd(),
              projectCwd: process.cwd(),
            })
            .pipe(permit.withPermit, Effect.flip, Effect.forkChild);
          yield* Deferred.await(started);
          yield* TestClock.adjust("15 minutes");
          yield* Deferred.await(reaping);
          const next = yield* permit.withPermit(Effect.succeed(true)).pipe(Effect.forkChild);
          yield* TestClock.adjust("1 millis");
          expect(next.pollUnsafe()).toEqual(Exit.succeed(true));
          expect((yield* Fiber.join(result)).detail).toBe("Claude CLI request timed out.");
        }).pipe(Effect.ensuring(Deferred.succeed(allowReap, undefined))),
      ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
      yield* Deferred.await(reaped);
    }),
  );

  it.effect("gives a review guide the user's settings without their pre-approved tools", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-claude-guide-" });
      const home = path.join(root, "home");
      yield* fs.makeDirectory(home);
      yield* fs.writeFileString(
        path.join(home, "settings.json"),
        JSON.stringify({
          env: { ENDPOINT: "user", SHARED: "user" },
          permissions: { allow: ["Bash(touch:*)"], deny: ["Read(./private/**)"] },
        }),
      );
      const settingsLog = path.join(root, "settings.json");
      const launchSettings = JSON.stringify({
        env: { SHARED: "launch" },
        permissions: { allow: ["Bash(npm test:*)"], deny: ["Read(./keys/**)"] },
      });
      yield* withFakeClaudeEnv(
        {
          output: JSON.stringify({ structured_output: { stops: [] } }),
          // The CLI loads no settings file of its own.
          argsMustContain: "--setting-sources  --disable-slash-commands",
          argsMustNotContain: "ENDPOINT",
          expectedTools: "Read,Grep,Glob,Bash",
          settingsLog,
          claudeConfig: { homePath: home, launchArgs: `--settings '${launchSettings}'` },
        },
        (textGeneration) =>
          textGeneration.generateReviewGuide({
            ...reviewGuideInput,
            cwd: process.cwd(),
            projectCwd: process.cwd(),
          }),
      );
      expect(JSON.parse(yield* fs.readFileString(settingsLog))).toEqual({
        env: { ENDPOINT: "user", SHARED: "launch" },
        permissions: { deny: ["Read(./private/**)", "Read(./keys/**)"] },
        disableAllHooks: true,
      });
    }),
  );

  it.effect(
    "generates thread titles outside the project with tools, skills, and hooks disabled",
    () =>
      withFakeClaudeEnv(
        {
          output: JSON.stringify({
            structured_output: {
              title:
                '  "Reconnect failures after restart because the session state does not recover"  ',
            },
          }),
          cwdMustNotBe: process.cwd(),
          stdinMustContain: "/call-script",
        },
        (textGeneration) =>
          Effect.gen(function* () {
            const generated = yield* textGeneration.generateThreadTitle({
              cwd: process.cwd(),
              message: "/call-script",
              modelSelection: {
                instanceId: ProviderInstanceId.make("claudeAgent"),
                model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
              },
            });

            expect(generated.title).toBe(
              sanitizeThreadTitle(
                '"Reconnect failures after restart because the session state does not recover"',
              ),
            );
          }),
      ),
  );

  it.effect.each([
    // A rejection of this request's images says nothing about the model.
    {
      rejection:
        "At least one of the image dimensions exceed max allowed size for many-image requests: 2000 pixels",
      imageAttempts: 2,
    },
  ])("still generates text when images are rejected: $rejection", ({ rejection, imageAttempts }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const logDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-claude-image-log-" });
      const imageAttemptLog = path.join(logDir, "image-attempts.log");
      return yield* withFakeClaudeEnv(
        {
          output: JSON.stringify({ structured_output: { branch: "fix/login-button" } }),
          imageRejection: rejection,
          imageAttemptLog,
        },
        (textGeneration) =>
          Effect.gen(function* () {
            const { attachmentsDir } = yield* ServerConfig.ServerConfig;
            const attachmentId = "thread-1-claude-text-only-attachment";
            const imagePath = path.join(attachmentsDir, `${attachmentId}.png`);
            yield* fs.makeDirectory(attachmentsDir, { recursive: true });
            yield* fs.writeFile(imagePath, Buffer.from("hello"));
            const generate = textGeneration.generateBranchName({
              cwd: process.cwd(),
              message: "fix this",
              attachments: [
                {
                  type: "image",
                  id: attachmentId,
                  name: "screen.png",
                  mimeType: "image/png",
                  sizeBytes: 5,
                },
              ],
              modelSelection: {
                instanceId: ProviderInstanceId.make("claudeAgent"),
                model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
              },
            });

            const [first, second] = yield* Effect.all([generate, generate]).pipe(
              Effect.ensuring(fs.remove(imagePath).pipe(Effect.ignore)),
            );

            expect(first.branch).toBe("fix/login-button");
            expect(second.branch).toBe("fix/login-button");
            const attempts = yield* fs.readFileString(imageAttemptLog);
            expect(attempts.trim().split("\n")).toHaveLength(imageAttempts);
          }),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("runs Claude text generation with the configured CLAUDE_CONFIG_DIR", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const claudeConfigDir = path.join(process.cwd(), ".claude-work-test");
      return yield* withFakeClaudeEnv(
        {
          output: JSON.stringify({
            structured_output: {
              title: "Use Claude home",
            },
          }),
          configDirMustBe: claudeConfigDir,
          claudeConfig: { homePath: claudeConfigDir },
        },
        (textGeneration) =>
          Effect.gen(function* () {
            const generated = yield* textGeneration.generateThreadTitle({
              cwd: process.cwd(),
              message: "thread title",
              modelSelection: {
                instanceId: ProviderInstanceId.make("claudeAgent"),
                model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
              },
            });

            expect(generated.title).toBe(sanitizeThreadTitle("Use Claude home"));
          }),
      );
    }),
  );

  it.effect("passes --settings from the instance launch args to Claude text generation", () =>
    withFakeClaudeEnv(
      {
        output: JSON.stringify({
          structured_output: {
            title: "Use instance settings",
          },
        }),
        argsMustContain: `"env":{"ANTHROPIC_VERTEX_PROJECT_ID":"vertex-project-a"}`,
        claudeConfig: {
          launchArgs: `--settings '{"env":{"ANTHROPIC_VERTEX_PROJECT_ID":"vertex-project-a"}}'`,
        },
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generateThreadTitle({
            cwd: process.cwd(),
            message: "thread title",
            modelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
            },
          });

          expect(generated.title).toBe(sanitizeThreadTitle("Use instance settings"));
        }),
    ),
  );

  it.effect.each([{ previousTitle: undefined, label: "generating" }])(
    "reads the result from verbose Claude output when $label a title",
    ({ previousTitle }) =>
      withFakeClaudeEnv(
        {
          output: JSON.stringify([
            { type: "system", subtype: "init" },
            { type: "assistant", message: { content: [] } },
            { type: "user", message: { content: [] } },
            { type: "rate_limit_event" },
            {
              type: "result",
              subtype: "success",
              result: '{"title":"Refresh ev-stg APP ASG Instances"}',
              structured_output: { title: "Refresh ev-stg APP ASG Instances" },
            },
          ]),
        },
        (textGeneration) =>
          Effect.gen(function* () {
            const generated = yield* textGeneration.generateThreadTitle({
              cwd: process.cwd(),
              message: "Refresh ev-stg APP ASG instances",
              previousTitle,
              modelSelection: {
                instanceId: ProviderInstanceId.make("claudeAgent"),
                model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
              },
            });

            expect(generated.title).toBe("Refresh ev-stg APP ASG Instances");
          }),
      ),
  );

  const apiError = "API Error: 400 Model blocked by guardrail: 4 endpoints excluded";
  const wrapperNotice = "Using the OpenRouter credential from the global credential file.";
  it.effect.each([
    [
      "the stdout error over a stderr notice",
      JSON.stringify({ is_error: true, api_error_status: 400, result: apiError }),
      apiError,
    ],
  ] as const)("reports %s when the Claude CLI fails", ([, output, expected]) =>
    withFakeClaudeEnv({ output, stderr: wrapperNotice, exitCode: 1 }, (textGeneration) =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(
          textGeneration.generateThreadTitle({
            cwd: process.cwd(),
            message: "Name this thread",
            modelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
            },
          }),
        );

        expect(error.detail).toBe(`Claude CLI command failed: ${expected}`);
      }),
    ),
  );
});

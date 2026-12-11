import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS, ProviderInstanceId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import type { PiSettings } from "../settings.ts";
import { PiDriver } from "./driver.ts";

const layerTest = Layer.mergeAll(
  TestProviderHost.layer({
    cwd: "/machine",
    settings: { ...DEFAULT_SERVER_SETTINGS, enableProviderUpdateChecks: false },
    runBackgroundWork: false,
  }),
  IdAllocator.layer,
  McpProviderSessions.layer,
  ProviderLatestVersions.layer,
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make(() => Effect.die("Unexpected HTTP")),
  ),
).pipe(Layer.provideMerge(NodeServices.layer));

const decodeRequest = Schema.decodeSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const encoder = new TextEncoder();
const personalSkill = {
  name: "skill:personal",
  source: "skill",
  sourceInfo: { scope: "user", path: "/home/.pi/agent/skills/personal/SKILL.md" },
};

const makePiSpawner = Effect.fnUntraced(function* (
  discovery: { readonly state?: unknown; readonly models?: ReadonlyArray<unknown> } = {},
) {
  const pendingCommand = yield* Deferred.make<void>();
  const launches: Array<ChildProcess.StandardCommand> = [];
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      assert.isTrue(ChildProcess.isStandardCommand(command));
      if (!ChildProcess.isStandardCommand(command)) return yield* Effect.die("Unexpected pipeline");
      launches.push(command);
      const version = command.args.includes("--version");
      const stdout = yield* Queue.unbounded<Uint8Array>();
      const cwd = command.options.cwd;
      return ChildProcessSpawner.makeHandle({
        // Outside the valid PID range, so transport cleanup cannot signal a real process.
        pid: ChildProcessSpawner.ProcessId(999_999_999),
        exitCode: version ? Effect.succeed(ChildProcessSpawner.ExitCode(0)) : Effect.never,
        exitStatus: version
          ? Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) })
          : Effect.never,
        isRunning: Effect.succeed(!version),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.forEach((chunk: Uint8Array) => {
          const request = decodeRequest(new TextDecoder().decode(chunk).trim());
          if (cwd === "/pending" && request.type === "get_commands") {
            return Deferred.succeed(pendingCommand, undefined).pipe(Effect.asVoid);
          }
          const failed = cwd === "/failed" && request.type === "get_commands";
          const data =
            request.type === "get_commands"
              ? {
                  commands: [
                    personalSkill,
                    ...(cwd?.endsWith("/pi-status-probe")
                      ? []
                      : [
                          {
                            name: `skill:${cwd?.slice(1)}`,
                            source: "skill",
                            sourceInfo: {
                              scope: "project",
                              path: `${cwd}/.agents/skills/SKILL.md`,
                            },
                          },
                          { name: `prompt-${cwd?.slice(1)}`, source: "prompt" },
                        ]),
                  ],
                }
              : request.type === "get_available_models"
                ? { models: discovery.models ?? [{ provider: "test", id: "model" }] }
                : request.type === "get_state"
                  ? (discovery.state ?? {})
                  : {};
          return Queue.offer(
            stdout,
            encoder.encode(
              `${JSON.stringify({ type: "response", id: request.id, success: !failed, data, ...(failed ? { error: "commands unavailable" } : {}) })}\n`,
            ),
          ).pipe(Effect.asVoid);
        }),
        stdout: version ? Stream.succeed(encoder.encode("pi 1.0.2\n")) : Stream.fromQueue(stdout),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );
  return { spawner, launches, pendingCommand };
});

const create = (config: Partial<PiSettings> = {}, enabled = true) =>
  PiDriver.create({
    instanceId: ProviderInstanceId.make("pi-workspace-test"),
    displayName: "My Pi",
    accentColor: "#abcdef",
    environment: [{ name: "PI_CODING_AGENT_DIR", value: "/isolated-pi", sensitive: false }],
    enabled,
    config: { ...PiDriver.defaultConfig(), binaryPath: "custom-pi", ...config },
  });

it.layer(layerTest)("PiDriver workspace discovery", (it) => {
  it.effect("keeps each workspace's skills and commands separate from the machine catalog", () =>
    Effect.gen(function* () {
      const { spawner, launches } = yield* makePiSpawner();
      const instance = yield* create({ launchArgs: '--approve --skill "extra skill"' }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      yield* instance.snapshot.refresh;
      assert.isDefined(instance.snapshotForCwd);
      const [first, second] = yield* Effect.all(
        [instance.snapshotForCwd!("/first"), instance.snapshotForCwd!("/second")],
        { concurrency: "unbounded" },
      );
      assert.deepEqual(
        first.skills.map((skill) => skill.name),
        ["personal", "first"],
      );
      assert.deepEqual(
        second.skills.map((skill) => skill.name),
        ["personal", "second"],
      );
      assert.deepEqual(
        first.slashCommands.map((command) => command.name),
        ["compact", "prompt-first"],
      );
      const machine = yield* instance.snapshot.getSnapshot;
      assert.deepEqual(
        machine.skills.map((skill) => skill.name),
        ["personal"],
      );
      assert.deepEqual(
        machine.slashCommands.map((command) => command.name),
        ["compact"],
      );
      assert.equal(first.instanceId, instance.instanceId);
      assert.equal(first.displayName, "My Pi");
      assert.equal(first.accentColor, "#abcdef");
      assert.deepEqual(first.models, machine.models);
      const workspaceLaunch = launches.find((launch) => launch.options.cwd === "/first");
      assert.isDefined(workspaceLaunch);
      assert.equal(workspaceLaunch!.command, "custom-pi");
      assert.includeMembers(
        [...workspaceLaunch!.args],
        ["--approve", "--skill", "extra skill", "--no-session"],
      );
      assert.equal(workspaceLaunch!.options.env?.PI_CODING_AGENT_DIR, "/isolated-pi");
      // Discovery processes are stopped as soon as they answer, so neither may start Pi's
      // network refresh at launch.
      assert.isFalse(launches.some((launch) => launch.options.cwd === "/machine"));
      for (const isLaunch of [
        (cwd: string | undefined) => cwd?.endsWith("/pi-status-probe") === true,
        (cwd: string | undefined) => cwd === "/first",
      ]) {
        const discovery = launches.find(
          (launch) => isLaunch(launch.options.cwd) && launch.args.includes("--mode"),
        );
        assert.deepEqual(
          discovery?.args.filter((arg) => arg === "--offline"),
          ["--offline"],
        );
      }
    }),
  );

  it.effect.each([true])(
    "limits discovered thinking defaults to the known active model, known=%s",
    (known) =>
      Effect.gen(function* () {
        const { spawner } = yield* makePiSpawner({
          state: {
            thinkingLevel: "high",
            ...(known ? { model: { provider: "test", id: "model" } } : {}),
          },
          models: [
            { provider: "test", id: "model", reasoning: true },
            { provider: "other", id: "model", reasoning: true },
            { provider: "test", id: "other", reasoning: true },
          ],
        });
        const instance = yield* create().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        yield* instance.snapshot.refresh;
        const snapshot = yield* instance.snapshot.getSnapshot;
        assert.deepEqual(
          snapshot.models.map((model) => [
            model.slug,
            (model.capabilities?.optionDescriptors ?? []).flatMap((descriptor) =>
              descriptor.type === "select"
                ? descriptor.options.filter((option) => option.isDefault).map((option) => option.id)
                : [],
            ),
          ]),
          [
            ["default", []],
            ["test/model", known ? ["high"] : []],
            ["other/model", []],
            ["test/other", []],
          ],
        );
      }),
  );

  it.effect(
    "revalidates physical cwd after blocked discovery and discards stale catalogs on repeated retargets",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "pi-driver-retarget-" });
        const dirA = path.join(root, "dir-a");
        const dirB = path.join(root, "dir-b");
        const dirC = path.join(root, "dir-c");
        const linkPath = path.join(root, "active-workspace");
        yield* fs.makeDirectory(dirA, { recursive: true });
        yield* fs.makeDirectory(dirB, { recursive: true });
        yield* fs.makeDirectory(dirC, { recursive: true });
        const realDirA = yield* fs.realPath(dirA);
        const realDirB = yield* fs.realPath(dirB);
        const realDirC = yield* fs.realPath(dirC);
        yield* fs.symlink(realDirA, linkPath);

        const commandGates = new Map<
          string,
          {
            readonly entered: Deferred.Deferred<void>;
            readonly release: Deferred.Deferred<void>;
          }
        >();
        const addGate = Effect.fnUntraced(function* (cwd: string) {
          const gate = {
            entered: yield* Deferred.make<void>(),
            release: yield* Deferred.make<void>(),
          };
          commandGates.set(cwd, gate);
          return gate;
        });

        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            assert.isTrue(ChildProcess.isStandardCommand(command));
            if (!ChildProcess.isStandardCommand(command)) {
              return yield* Effect.die("Unexpected pipeline");
            }
            const version = command.args.includes("--version");
            const stdout = yield* Queue.unbounded<Uint8Array>();
            const cwd = command.options.cwd ?? "";
            const label = path.basename(cwd);
            return ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(999_999_999),
              exitCode: version ? Effect.succeed(ChildProcessSpawner.ExitCode(0)) : Effect.never,
              exitStatus: version
                ? Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) })
                : Effect.never,
              isRunning: Effect.succeed(!version),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.forEach((chunk: Uint8Array) =>
                Effect.gen(function* () {
                  const request = decodeRequest(new TextDecoder().decode(chunk).trim());
                  if (request.type === "get_commands") {
                    const gate = commandGates.get(cwd);
                    if (gate !== undefined) {
                      yield* Deferred.succeed(gate.entered, undefined);
                      yield* Deferred.await(gate.release);
                    }
                  }
                  const data =
                    request.type === "get_commands"
                      ? {
                          commands: [
                            personalSkill,
                            ...(cwd.endsWith("/pi-status-probe")
                              ? []
                              : [{ name: `prompt-${label}`, source: "prompt" }]),
                          ],
                        }
                      : request.type === "get_available_models"
                        ? { models: [{ provider: "test", id: "model" }] }
                        : {};
                  yield* Queue.offer(
                    stdout,
                    encoder.encode(
                      `${JSON.stringify({ type: "response", id: request.id, success: true, data })}\n`,
                    ),
                  );
                }),
              ),
              stdout: version
                ? Stream.succeed(encoder.encode("pi 1.0.2\n"))
                : Stream.fromQueue(stdout),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            });
          }),
        );

        const instance = yield* create().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        yield* instance.snapshot.refresh;
        assert.isDefined(instance.snapshotForCwd);

        // Case 1: Retarget dir-a -> dir-b while dir-a discovery is blocked.
        // snapshotForCwd must detect the drift, re-probe dir-b, and return dir-b's commands.
        const gateA = yield* addGate(realDirA);
        const firstScan = yield* instance.snapshotForCwd!(linkPath).pipe(Effect.forkChild);
        yield* Deferred.await(gateA.entered);
        yield* fs.remove(linkPath);
        yield* fs.symlink(realDirB, linkPath);
        yield* Deferred.succeed(gateA.release, undefined);
        const recovered = yield* Fiber.join(firstScan);
        assert.isUndefined(recovered.discardStale);
        assert.equal(recovered.slashCommandsPending, false);
        assert.deepEqual(
          recovered.slashCommands.map((command) => command.name),
          ["compact", "prompt-dir-b"],
        );
        recovered.onPublish?.();
        assert.isFalse(yield* instance.isWorkspaceSnapshotStale!(linkPath));

        // Case 2: Repeated retarget during BOTH attempts (dir-b -> dir-a -> dir-c) must return
        // `discardStale: true` instead of publishing stale dir-a commands as current.
        commandGates.clear();
        const gateB = yield* addGate(realDirB);
        const gateARetry = yield* addGate(realDirA);
        const churningScan = yield* instance.snapshotForCwd!(linkPath).pipe(Effect.forkChild);
        yield* Deferred.await(gateB.entered);
        yield* fs.remove(linkPath);
        yield* fs.symlink(realDirA, linkPath);
        yield* Deferred.succeed(gateB.release, undefined);

        yield* Deferred.await(gateARetry.entered);
        yield* fs.remove(linkPath);
        yield* fs.symlink(realDirC, linkPath);
        yield* Deferred.succeed(gateARetry.release, undefined);

        const discarded = yield* Fiber.join(churningScan);
        assert.isTrue(discarded.discardStale);
        assert.isTrue(discarded.slashCommandsPending);
        assert.isTrue(yield* instance.isWorkspaceSnapshotStale!(linkPath));
      }),
  );
});

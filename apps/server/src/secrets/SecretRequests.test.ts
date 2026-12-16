import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  CommandId,
  NodeId,
  RunId,
  ProjectId,
  type OrchestrationV2ServerCommand,
  SecretProviderId,
  SecretProviderKind,
  SecretRef,
  ThreadId,
  TurnItemId,
  type CanixSecretTarget,
} from "@t3tools/contracts";
import { defineSecretProviderDriver } from "@t3tools/secret-provider-core/server/driver";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { defineSecretProvider } from "@t3tools/secret-provider-core/shared/definition";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Tracer from "effect/Tracer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Redacted from "effect/Redacted";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as SecretRequests from "./SecretRequests.ts";

const threadId = ThreadId.make("thread-orchestrator");
const turnItemId = TurnItemId.make("turn-item:secret-request:1");
const projectId = ProjectId.make("project-1");

const FAKE_KIND = SecretProviderKind.make("fake");
const vault = SecretProviderId.make("vault");
/** Reads `fake://` references from `values` while unlocked, as a password manager would. */
const fakeVault = () => {
  const state = { unlocked: true, values: new Map([["fake://github/token", "ghp_from_vault"]]) };
  const driver = defineSecretProviderDriver({
    kind: FAKE_KIND,
    definition: defineSecretProvider({
      kind: FAKE_KIND,
      label: "Fake",
      configSchema: Schema.Struct({}),
      isReference: (reference) => reference.startsWith("fake://"),
      referencePlaceholder: "fake://item",
      invalidReferenceMessage: "Use fake://item.",
    }),
    read: (_config, references) =>
      Effect.sync(() =>
        references.map((reference) => (state.unlocked ? state.values.get(reference) : undefined)),
      ),
  });
  return {
    state,
    layer: SecretResolver.layer({
      drivers: [driver],
      secretProviders: Effect.succeed({ [vault]: { kind: FAKE_KIND, label: "Vault", config: {} } }),
    }).pipe(Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
  };
};

const withService = <A, E>(
  body: (input: {
    readonly service: SecretRequests.SecretRequests["Service"];
    readonly stored: Map<string, Uint8Array>;
    readonly dispatched: Array<OrchestrationV2ServerCommand>;
  }) => Effect.Effect<A, E>,
  options: {
    readonly threadId?: ThreadId;
    readonly delivery?: "file";
    readonly fields?: ReadonlyArray<{ readonly name: string; readonly label: string }>;
    readonly directory?: string;
    readonly runStatus?: string;
    readonly removeFails?: boolean;
    readonly closedFirst?: boolean;
    readonly failedRecords?: number;
    readonly resolver?: Layer.Layer<SecretResolver.SecretResolver>;
    readonly afterCreate?: Effect.Effect<void>;
  } = {},
) =>
  Effect.gen(function* () {
    const stored = new Map<string, Uint8Array>();
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    let secretStatus = "pending";
    let failedRecords = options.failedRecords ?? 0;
    const requestThreadId = options.threadId ?? threadId;
    const layerDependencies = Layer.mergeAll(
      NodeCrypto.layer,
      NodeServices.layer,
      options.resolver ?? fakeVault().layer,
      Layer.succeed(
        ServerSecretStore.ServerSecretStore,
        ServerSecretStore.ServerSecretStore.of({
          ...(options.directory === undefined ? {} : { directory: options.directory }),
          get: (name) => Effect.yieldNow.pipe(Effect.as(Option.fromNullishOr(stored.get(name)))),
          set: (name, value) => Effect.sync(() => void stored.set(name, value)),
          create: (name, value) =>
            stored.has(name)
              ? Effect.fail(
                  new ServerSecretStore.SecretStorePersistError({
                    resource: name,
                    cause: new PlatformError.PlatformError(
                      new PlatformError.SystemError({
                        _tag: "AlreadyExists",
                        module: "FileSystem",
                        method: "open",
                      }),
                    ),
                  } as never),
                )
              : Effect.sync(() => void stored.set(name, value)).pipe(
                  Effect.andThen(options.afterCreate ?? Effect.void),
                ),
          getOrCreateRandom: (name, bytes) =>
            Effect.sync(() => {
              const existing = stored.get(name);
              if (existing) return existing;
              const value = new Uint8Array(bytes).fill(7);
              stored.set(name, value);
              return value;
            }),
          remove: (name) =>
            options.removeFails
              ? Effect.fail(
                  new ServerSecretStore.SecretStorePersistError({
                    resource: name,
                    cause: new Error("read-only"),
                  }),
                )
              : Effect.sync(() => void stored.delete(name)),
        }),
      ),
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        // Reads yield like a real store, so two answers can both see a pending card.
        getThreadRecords: () =>
          Effect.yieldNow.pipe(
            Effect.as({
              thread: { projectId },
              runs: [{ id: "run-1", status: options.runStatus ?? "running" }],
              turnItems: [
                {
                  id: turnItemId,
                  threadId: requestThreadId,
                  runId: "run-1",
                  nodeId: "node-root",
                  type: "secret_request",
                  label: "GitHub token",
                  reason: "Used as GH_TOKEN.",
                  url: "https://github.com/settings/tokens",
                  ...(options.delivery === undefined ? {} : { delivery: options.delivery }),
                  ...(options.fields === undefined ? {} : { fields: options.fields }),
                  secretStatus,
                },
              ],
            } as never),
          ),
        dispatch: (command) => {
          if (command.type === "secret_request.record" && failedRecords > 0) {
            failedRecords -= 1;
            return Effect.fail(new Error("orchestrator unavailable") as never);
          }
          return Effect.sync(() => {
            dispatched.push(command);
            if (options.closedFirst && command.type === "secret_request.record") {
              secretStatus = "cancelled";
            } else if (command.type === "secret_request.record" && secretStatus === "pending") {
              secretStatus = command.secretStatus;
            }
            return {} as never;
          });
        },
      }),
    );
    return yield* Effect.gen(function* () {
      const service = yield* SecretRequests.SecretRequests;
      return yield* body({ service, stored, dispatched });
    }).pipe(Effect.provide(SecretRequests.layer.pipe(Layer.provide(layerDependencies))));
  });

const singleFile = (saved: { readonly file: string } | { readonly files: unknown }) =>
  "file" in saved ? saved.file : assert.fail("expected a single file");

const valuesOf = (stored: Map<string, Uint8Array>) =>
  Array.from(stored.entries())
    .filter(([name]) => name !== "secret-request-salt")
    .map(([, bytes]) => new TextDecoder().decode(bytes));

it.effect("a saved answer becomes a one-use ref, and the thread only learns it was saved", () =>
  withService(({ service, stored, dispatched }) =>
    Effect.gen(function* () {
      yield* service.answer({
        threadId,
        turnItemId,
        answer: { type: "save", secret: "ghp_secret" },
      });
      assert.equal(dispatched.length, 1);
      assert.include(dispatched[0] as object, {
        type: "secret_request.record",
        secretStatus: "saved",
        url: "https://github.com/settings/tokens",
      });
      assert.notInclude(Object.values(dispatched[0] as object).map(String), "ghp_secret");

      const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
      assert.equal(yield* service.consume({ ref, projectId }), "ghp_secret");
      assert.isFalse(valuesOf(stored).some((value) => value.includes("ghp_secret")));
      const again = yield* service.consume({ ref, projectId }).pipe(Effect.flip);
      assert.include(again.message, "already used");
    }),
  ),
);

it.effect("a secret provider reference is read once and saved like a typed value", () =>
  withService(({ service, dispatched }) =>
    Effect.gen(function* () {
      yield* service.answer({
        threadId,
        turnItemId,
        answer: {
          type: "reference",
          reference: { provider: vault, reference: "fake://github/token" },
        },
      });
      assert.include(dispatched[0] as object, { secretStatus: "saved" });
      assert.notInclude(JSON.stringify(dispatched), "fake://");
      const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
      assert.equal(yield* service.consume({ ref, projectId }), "ghp_from_vault");
    }),
  ),
);

it.effect(
  "an unreadable reference leaves the request pending, and a retry after unlocking works",
  () => {
    const { state, layer } = fakeVault();
    state.unlocked = false;
    return withService(
      ({ service, stored, dispatched }) =>
        Effect.gen(function* () {
          const reference = { provider: vault, reference: "fake://github/token" };
          const locked = yield* service
            .answer({ threadId, turnItemId, answer: { type: "reference", reference } })
            .pipe(Effect.flip);
          assert.equal(locked.reason, "reference_unreadable");
          assert.include(locked.message, '"Vault"');
          assert.deepEqual(dispatched, []);
          assert.deepEqual(valuesOf(stored), []);

          state.unlocked = true;
          yield* service.answer({ threadId, turnItemId, answer: { type: "reference", reference } });
          const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
          assert.equal(yield* service.consume({ ref, projectId }), "ghp_from_vault");
        }),
      { resolver: layer },
    );
  },
);

it.effect("a ref only works in the project it was entered for", () =>
  withService(({ service }) =>
    Effect.gen(function* () {
      yield* service.answer({
        threadId,
        turnItemId,
        answer: { type: "save", secret: "ghp_secret" },
      });
      const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
      const elsewhere = yield* service
        .consume({ ref, projectId: ProjectId.make("project-other") })
        .pipe(Effect.flip);
      assert.include(elsewhere.message, "does not exist");
      assert.equal(yield* service.consume({ ref, projectId }), "ghp_secret");
    }),
  ),
);

it.effect("declining stores nothing, and a request is answered once", () =>
  withService(({ service, stored, dispatched }) =>
    Effect.gen(function* () {
      yield* service.answer({ threadId, turnItemId, answer: { type: "decline" } });
      assert.deepEqual(valuesOf(stored), []);
      assert.isTrue(Option.isNone(yield* service.savedRef({ threadId, turnItemId })));
      const late = yield* service
        .answer({ threadId, turnItemId, answer: { type: "save", secret: "ghp_secret" } })
        .pipe(Effect.flip);
      assert.include(late.message, "already answered");
      assert.equal(dispatched.length, 1);
      assert.deepEqual(valuesOf(stored), []);
    }),
  ),
);

it.effect("traces and counts a saved answer without ever recording the value", () =>
  Effect.gen(function* () {
    const spans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    const counted = Metric.snapshot.pipe(
      Effect.map((snapshots) => {
        const found = snapshots.find(
          (snapshot) =>
            snapshot.id === "t3_secret_refs_consumed_total" &&
            snapshot.attributes?.result === "used",
        );
        return found?.type === "Counter" ? Number(found.state.count) : 0;
      }),
    );
    const before = yield* counted;
    yield* withService(({ service }) =>
      Effect.gen(function* () {
        yield* service.answer({
          threadId,
          turnItemId,
          answer: { type: "save", secret: "ghp_secret" },
        });
        const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
        yield* service.consume({ ref, projectId });
      }),
    ).pipe(Effect.withTracer(tracer));
    assert.equal((yield* counted) - before, 1);
    const recorded = spans.flatMap((span) => [
      span.name,
      ...Array.from(span.attributes.values(), String),
    ]);
    assert.include(recorded, "SecretRequests.answer");
    assert.include(recorded, "SecretRequests.consume");
    assert.isFalse(recorded.some((value) => value.includes("ghp_secret")));
  }),
);

it.effect("works in threads with long ids, such as a delegated subagent's", () => {
  const delegatedThreadId = ThreadId.make(
    `thread:delegated-task:command%3Amcp%3A${"a".repeat(36)}%3Adelegate-task%3Arelease-notes-v0.2.0-${"b".repeat(40)}`,
  );
  return withService(
    ({ service, stored }) =>
      Effect.gen(function* () {
        yield* service.answer({
          threadId: delegatedThreadId,
          turnItemId,
          answer: { type: "save", secret: "ghp_secret" },
        });
        assert.isTrue(Array.from(stored.keys()).every((name) => name.length < 100));
        const ref = Option.getOrThrow(
          yield* service.savedRef({ threadId: delegatedThreadId, turnItemId }),
        );
        assert.equal(yield* service.consume({ ref, projectId }), "ghp_secret");
      }),
    { threadId: delegatedThreadId },
  );
});

it.effect("refuses an answer once the agent that asked has stopped", () =>
  withService(
    ({ service, stored, dispatched }) =>
      Effect.gen(function* () {
        const late = yield* service
          .answer({ threadId, turnItemId, answer: { type: "save", secret: "ghp_secret" } })
          .pipe(Effect.flip);
        assert.include(late.message, "has stopped");
        assert.deepEqual(valuesOf(stored), []);
        assert.equal(dispatched.length, 0);
      }),
    { runStatus: "completed" },
  ),
);

const SECRET_FILE_TTL_MS = 24 * 60 * 60 * 1000;

it.effect("a file request moves its value to an owner-only file, once", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "secret-files-test-" });
    const file = yield* withService(
      ({ service, stored, dispatched }) =>
        Effect.gen(function* () {
          yield* service.answer({
            threadId,
            turnItemId,
            answer: { type: "save", secret: "cf_token'$(id)" },
          });
          assert.include(dispatched[0] as object, { secretStatus: "saved", delivery: "file" });
          const file = singleFile(yield* service.saveToFile({ threadId, turnItemId }));
          assert.equal(yield* fs.readFileString(file), "cf_token'$(id)");
          assert.deepEqual(valuesOf(stored), []);
          if ((yield* HostProcess.Platform) !== "win32") {
            assert.equal((yield* fs.stat(file)).mode & 0o777, 0o600);
            assert.equal((yield* fs.stat(path.dirname(file))).mode & 0o777, 0o700);
          }
          // A retried request_secret gets the same file; the value is never a ref again.
          assert.deepEqual(yield* service.saveToFile({ threadId, turnItemId }), { file });
          const ref = SecretRef.make(`secret-ref:${path.basename(file)}`);
          const reused = yield* service.consume({ ref, projectId }).pipe(Effect.flip);
          assert.equal(reused.reason, "ref_unavailable");
          return file;
        }),
      { delivery: "file", directory },
    );

    const { mtime } = yield* fs.stat(file);
    yield* TestClock.setTime(Option.getOrThrow(mtime).getTime() + SECRET_FILE_TTL_MS);
    yield* withService(() => Effect.void, { directory });
    assert.isTrue(yield* fs.exists(file));
    yield* TestClock.setTime(Option.getOrThrow(mtime).getTime() + SECRET_FILE_TTL_MS + 1);
    yield* withService(() => Effect.void, { directory });
    assert.isFalse(yield* fs.exists(file));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a fields request keeps each value apart and delivers one file per field", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "secret-files-test-" });
    yield* withService(
      ({ service, stored, dispatched }) =>
        Effect.gen(function* () {
          const answer = (values: Record<string, string>) =>
            service.answer({ threadId, turnItemId, answer: { type: "save", values } });
          // An older client answers with one secret; a partial answer is just as wrong.
          for (const wrong of [
            service.answer({ threadId, turnItemId, answer: { type: "save", secret: "pw" } }),
            answer({ email: "qa@acme.dev" }),
            answer({ email: "qa@acme.dev", password: "pw", extra: "x" }),
          ]) {
            assert.equal((yield* wrong.pipe(Effect.flip)).reason, "fields_mismatch");
          }
          assert.deepEqual(valuesOf(stored), []);
          // A failed record removes every field's value, not just the first.
          const failed = yield* answer({ email: "qa@acme.dev", password: "pw" }).pipe(Effect.flip);
          assert.equal(failed.reason, "record_failed");
          assert.deepEqual(valuesOf(stored), []);

          yield* answer({ email: "qa@acme.dev", password: "hunter2" });
          assert.include(dispatched[0] as object, { secretStatus: "saved", delivery: "file" });
          assert.deepEqual((dispatched[0] as { fields?: unknown }).fields, [
            { name: "email", label: "Email" },
            { name: "password", label: "Password" },
          ]);
          assert.notInclude(JSON.stringify(dispatched), "hunter2");
          const saved = yield* service.saveToFile({ threadId, turnItemId });
          assert.isTrue("files" in saved);
          const files = "files" in saved ? saved.files : {};
          assert.deepEqual(Object.keys(files), ["email", "password"]);
          assert.equal(yield* fs.readFileString(files.email ?? ""), "qa@acme.dev");
          assert.equal(yield* fs.readFileString(files.password ?? ""), "hunter2");
          assert.deepEqual(valuesOf(stored), []);
        }),
      {
        delivery: "file",
        directory,
        failedRecords: 1,
        fields: [
          { name: "email", label: "Email" },
          { name: "password", label: "Password" },
        ],
      },
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a secret the card promised to keep from the agent is never written to a file", () =>
  withService(({ service, stored }) =>
    Effect.gen(function* () {
      yield* service.answer({
        threadId,
        turnItemId,
        answer: { type: "save", secret: "ghp_secret" },
      });
      const refused = yield* service.saveToFile({ threadId, turnItemId }).pipe(Effect.flip);
      assert.equal(refused.reason, "not_a_file_request");
      assert.isTrue(valuesOf(stored).some((value) => value.includes("ghp_secret")));
    }),
  ),
);

it.effect("a pasted secret goes straight to an owner-only file, with no card", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "secret-files-test-" });
    const spans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    const pasted = "4829'$(id) 16";
    const file = yield* withService(
      ({ service, stored, dispatched }) =>
        Effect.gen(function* () {
          const file = yield* service.savePasted({
            threadId,
            requestNamespace: "session-a",
            requestKey: "key-1",
            value: pasted,
          });
          assert.equal(path.dirname(file), path.join(directory, "files"));
          assert.match(path.basename(file), /^[0-9a-f]{32}$/);
          assert.equal(yield* fs.readFileString(file), pasted);
          if ((yield* HostProcess.Platform) !== "win32") {
            assert.equal((yield* fs.stat(file)).mode & 0o777, 0o600);
            assert.equal((yield* fs.stat(path.dirname(file))).mode & 0o777, 0o700);
          }
          // No card and no stored copy: the thread never hears of it.
          assert.deepEqual(dispatched, []);
          assert.deepEqual(valuesOf(stored), []);
          // A retry with the same key gets the same file, unchanged even if the value differs.
          assert.equal(
            yield* service.savePasted({
              threadId,
              requestNamespace: "session-a",
              requestKey: "key-1",
              value: "other",
            }),
            file,
          );
          assert.equal(yield* fs.readFileString(file), pasted);
          // Another key, or the same key from another provider session, gets its own file.
          const other = yield* service.savePasted({
            threadId,
            requestNamespace: "session-a",
            requestKey: "key-2",
            value: "x",
          });
          assert.notEqual(other, file);
          const otherSession = yield* service.savePasted({
            threadId,
            requestNamespace: "session-b",
            requestKey: "key-1",
            value: "y",
          });
          assert.notEqual(otherSession, file);
          assert.equal(yield* fs.readFileString(file), pasted);
          // Its name is not a ref to the value.
          const ref = SecretRef.make(`secret-ref:${path.basename(file)}`);
          const reused = yield* service.consume({ ref, projectId }).pipe(Effect.flip);
          assert.equal(reused.reason, "ref_unavailable");
          return file;
        }).pipe(Effect.withTracer(tracer)),
      { directory },
    );
    const recorded = spans.flatMap((span) => [
      span.name,
      ...Array.from(span.attributes.values(), String),
    ]);
    assert.include(recorded, "SecretRequests.savePasted");
    assert.isFalse(recorded.some((value) => value.includes("4829")));

    const { mtime } = yield* fs.stat(file);
    yield* TestClock.setTime(Option.getOrThrow(mtime).getTime() + SECRET_FILE_TTL_MS);
    yield* withService(() => Effect.void, { directory });
    assert.isTrue(yield* fs.exists(file));
    yield* TestClock.setTime(Option.getOrThrow(mtime).getTime() + SECRET_FILE_TTL_MS + 1);
    yield* withService(() => Effect.void, { directory });
    assert.isFalse(yield* fs.exists(file));
  }).pipe(Effect.provide(NodeServices.layer)),
);

const canixTarget: CanixSecretTarget = {
  name: "github-token",
  category: "forge",
  user: "can",
  env: ["GITHUB_TOKEN"],
  expires: "2027-01-01",
  custodian: "can",
  project: "canicode",
  verifyUrl: "https://api.github.com/user",
};
const canixItemId = TurnItemId.make("turn-item:canix-secret-request:1");

const withCanixService = <A, E>(
  body: (input: {
    readonly service: SecretRequests.SecretRequests["Service"];
    readonly stored: Map<string, Uint8Array>;
    readonly dispatched: Array<OrchestrationV2ServerCommand>;
  }) => Effect.Effect<A, E>,
  options: {
    readonly bin?: string;
    readonly repoRoot?: string;
    readonly target?: CanixSecretTarget;
    readonly runStatus?: string;
    readonly runnerLayer?: Layer.Layer<ProcessRunner.ProcessRunner>;
    readonly failDispatchCount?: number;
  } = {},
) =>
  Effect.gen(function* () {
    const stored = new Map<string, Uint8Array>();
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    let canixStatus: "pending" | "registered" | "declined" | "cancelled" | "failed" = "pending";
    let remainingDispatchFailures = options.failDispatchCount ?? 0;
    const target = options.target ?? canixTarget;
    const env: Record<string, string | undefined> = {
      ...(options.bin === undefined ? {} : { CANICODE_CANIX_SECRET_STORE_BIN: options.bin }),
      ...(options.repoRoot === undefined ? {} : { CANICODE_CANIX_REPO_ROOT: options.repoRoot }),
    };
    const layerDependencies = Layer.mergeAll(
      NodeCrypto.layer,
      NodeServices.layer,
      fakeVault().layer,
      options.runnerLayer ?? ProcessRunner.layer.pipe(Layer.provide(NodeServices.layer)),
      Layer.succeed(HostProcess.Environment, env),
      Layer.succeed(HostProcess.Hostname, "atlas"),
      Layer.succeed(
        ServerSecretStore.ServerSecretStore,
        ServerSecretStore.ServerSecretStore.of({
          get: (name) => Effect.yieldNow.pipe(Effect.as(Option.fromNullishOr(stored.get(name)))),
          set: (name, value) => Effect.sync(() => void stored.set(name, value)),
          create: (name, value) => Effect.sync(() => void stored.set(name, value)),
          getOrCreateRandom: (name, bytes) =>
            Effect.sync(() => {
              const existing = stored.get(name);
              if (existing) return existing;
              const value = new Uint8Array(bytes).fill(7);
              stored.set(name, value);
              return value;
            }),
          remove: (name) => Effect.sync(() => void stored.delete(name)),
        }),
      ),
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadRecords: () =>
          Effect.yieldNow.pipe(
            Effect.as({
              thread: { projectId },
              runs: [{ id: "run-1", status: options.runStatus ?? "running" }],
              turnItems: [
                {
                  id: canixItemId,
                  threadId,
                  runId: "run-1",
                  nodeId: "node-root",
                  type: "canix_secret_request",
                  label: "GitHub token",
                  reason: "Register token in Canix.",
                  canix: target,
                  environmentLabel: "atlas",
                  canixStatus,
                },
              ],
            } as never),
          ),
        dispatch: (command) =>
          Effect.suspend(() => {
            if (remainingDispatchFailures > 0) {
              remainingDispatchFailures -= 1;
              return Effect.fail(new Error("transient persistence error") as never);
            }
            dispatched.push(command);
            if (
              command.type === "canix_secret_request.record" &&
              (canixStatus === "pending" ||
                (canixStatus === "cancelled" && command.receipt !== undefined))
            ) {
              canixStatus = command.canixStatus;
            }
            return Effect.succeed({} as never);
          }),
      }),
    );
    return yield* Effect.gen(function* () {
      const service = yield* SecretRequests.SecretRequests;
      return yield* body({ service, stored, dispatched });
    }).pipe(Effect.provide(SecretRequests.layer.pipe(Layer.provide(layerDependencies))));
  });

/** Disposable CLI fixture recording exact stdin bytes, argv, cwd, and env to a JSON file. */
const makeDisposableCanixCli = (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  dir: string,
  modeScript: string,
) =>
  Effect.gen(function* () {
    const scriptPath = path.join(dir, "fake-canix.mjs");
    const capturePath = path.join(dir, "capture.json");
    const script = [
      `#!${process.execPath}`,
      'import * as fs from "node:fs";',
      "const chunks = [];",
      "for await (const chunk of process.stdin) chunks.push(chunk);",
      'const stdin = Buffer.concat(chunks).toString("utf8");',
      `const capturePath = ${JSON.stringify(capturePath)};`,
      "let count = 0;",
      'try { count = JSON.parse(fs.readFileSync(capturePath, "utf8")).count ?? 0; } catch {}',
      "fs.writeFileSync(capturePath, JSON.stringify({ count: count + 1, argv: process.argv.slice(2), cwd: process.cwd(), flakeRoot: process.env.CANIX_FLAKE_ROOT, stdin }));",
      modeScript,
    ].join("\n");
    yield* fs.writeFileString(scriptPath, script);
    yield* fs.chmod(scriptPath, 0o755);
    return { scriptPath, capturePath };
  });

it.effect(
  "Canix registration pipes exact bytes over stdin, enforces allowlisted flags, bypasses T3 store, and records value-free receipts",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-canix-cli-" });
      const repoRoot = path.join(dir, "repo");
      yield* fs.makeDirectory(repoRoot, { recursive: true });
      const secretValue = "  ghp_exact_spaces_98765  ";
      const { scriptPath, capturePath } = yield* makeDisposableCanixCli(
        fs,
        path,
        dir,
        'console.log(JSON.stringify({ path: "age/secrets/home/can/forge/github_token.age", committed_sha: "0123456789abcdef0123456789abcdef01234567", verify: "pass", rekey: "queued", ops_id: "ops-rekey-42" }));',
      );
      const spans: Array<Tracer.NativeSpan> = [];
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      });

      yield* withCanixService(
        ({ service, stored, dispatched }) =>
          Effect.gen(function* () {
            assert.deepEqual(yield* service.canixStatus(), {
              configured: true,
              environmentLabel: "atlas",
            });
            yield* service.answer({
              threadId,
              turnItemId: canixItemId,
              answer: {
                type: "registerCanix",
                secret: Redacted.make(secretValue),
                confirmedVerifyUrl: "https://api.github.com/user",
              },
            });
            assert.deepEqual(valuesOf(stored), []);
            assert.equal(dispatched.length, 1);
            assert.deepEqual(dispatched[0], {
              type: "canix_secret_request.record",
              commandId: CommandId.make(`canix-secret-request:${canixItemId}:registered`),
              threadId,
              runId: RunId.make("run-1"),
              nodeId: NodeId.make("node-root"),
              turnItemId: canixItemId,
              label: "GitHub token",
              reason: "Register token in Canix.",
              canix: canixTarget,
              environmentLabel: "atlas",
              canixStatus: "registered",
              receipt: {
                outcome: "registered",
                path: "age/secrets/home/can/forge/github_token.age",
                committedSha: "0123456789abcdef0123456789abcdef01234567",
                verify: "pass",
                rekey: "queued",
                opsId: "ops-rekey-42",
              },
            });
            // Secret value never leaks into dispatched commands or tracing spans.
            assert.isFalse(JSON.stringify(dispatched).includes("ghp_exact_spaces"));
            // Second submission fails closed with already_answered.
            const dup = yield* service
              .answer({
                threadId,
                turnItemId: canixItemId,
                answer: {
                  type: "registerCanix",
                  secret: Redacted.make("other"),
                  confirmedVerifyUrl: "https://api.github.com/user",
                },
              })
              .pipe(Effect.flip);
            assert.equal(dup.reason, "already_answered");
          }).pipe(Effect.withTracer(tracer)),
        { bin: scriptPath, repoRoot },
      );

      const captured = JSON.parse(yield* fs.readFileString(capturePath)) as {
        count: number;
        argv: Array<string>;
        cwd: string;
        flakeRoot: string;
        stdin: string;
      };
      assert.equal(captured.count, 1);
      assert.equal(captured.stdin, secretValue);
      assert.equal(captured.cwd, repoRoot);
      assert.equal(captured.flakeRoot, repoRoot);
      assert.deepEqual(captured.argv, [
        "secret",
        "store",
        "--user",
        "can",
        "--env",
        "GITHUB_TOKEN",
        "--category",
        "forge",
        "--name",
        "github-token",
        "--expires",
        "2027-01-01",
        "--custodian",
        "can",
        "--project",
        "canicode",
        "--verify-url",
        "https://api.github.com/user",
      ]);
      const recordedSpans = spans.flatMap((span) => [
        span.name,
        ...Array.from(span.attributes.values(), String),
      ]);
      assert.isFalse(recordedSpans.some((entry) => entry.includes("ghp_exact_spaces")));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "Canix registration handles rekey pending, commit_failed, pre-write rejections, uncertain outputs, and simultaneous submissions",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-canix-outcomes-" });
      const repoRoot = path.join(dir, "repo");
      yield* fs.makeDirectory(repoRoot, { recursive: true });
      const bareHostTarget: CanixSecretTarget = {
        name: "db-pass",
        category: "app",
        host: "atlas",
      };

      // 1. Rekey pending succeeds with terminal registered receipt.
      {
        const sub = path.join(dir, "pending");
        yield* fs.makeDirectory(sub, { recursive: true });
        const { scriptPath } = yield* makeDisposableCanixCli(
          fs,
          path,
          sub,
          'console.log(JSON.stringify({ path: "age/secrets/root/hosts/atlas/app/db_pass.age", committed_sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", verify: "skipped", rekey: "pending" }));',
        );
        yield* withCanixService(
          ({ service, dispatched }) =>
            Effect.gen(function* () {
              yield* service.answer({
                threadId,
                turnItemId: canixItemId,
                answer: { type: "registerCanix", secret: Redacted.make("pw-1") },
              });
              assert.equal(dispatched.length, 1);
              const record = dispatched[0];
              assert.equal(record?.type, "canix_secret_request.record");
              if (record?.type === "canix_secret_request.record") {
                assert.equal(record.canixStatus, "registered");
                assert.deepEqual(record.receipt, {
                  outcome: "registered",
                  path: "age/secrets/root/hosts/atlas/app/db_pass.age",
                  committedSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                  verify: "skipped",
                  rekey: "pending",
                });
              }
            }),
          { bin: scriptPath, repoRoot, target: bareHostTarget },
        );
      }

      // 2. commit_failed closes the card terminally (files were written) and blocks retries.
      {
        const sub = path.join(dir, "commit-failed");
        yield* fs.makeDirectory(sub, { recursive: true });
        const { scriptPath } = yield* makeDisposableCanixCli(
          fs,
          path,
          sub,
          'console.log(JSON.stringify({ error: { code: "commit_failed", message: "git failed", path: "age/secrets/root/hosts/atlas/app/db_pass.age" } })); process.exit(1);',
        );
        yield* withCanixService(
          ({ service, dispatched }) =>
            Effect.gen(function* () {
              yield* service.answer({
                threadId,
                turnItemId: canixItemId,
                answer: { type: "registerCanix", secret: Redacted.make("pw-2") },
              });
              const record = dispatched[0];
              assert.equal(record?.type, "canix_secret_request.record");
              if (record?.type === "canix_secret_request.record") {
                assert.equal(record.canixStatus, "failed");
                assert.equal(record.receipt?.outcome, "commit_failed");
              }
            }),
          { bin: scriptPath, repoRoot, target: bareHostTarget },
        );
      }

      // 3. Pre-write rejection (verify_failed) returns safe error without closing card, allowing retry.
      {
        const sub = path.join(dir, "verify-failed");
        yield* fs.makeDirectory(sub, { recursive: true });
        const { scriptPath } = yield* makeDisposableCanixCli(
          fs,
          path,
          sub,
          'if (stdin === "bad-token") { console.log(JSON.stringify({ error: { code: "verify_failed", message: "rejected bad-token" } })); process.exit(1); } console.log(JSON.stringify({ path: "age/secrets/root/hosts/atlas/app/db_pass.age", committed_sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", verify: "pass", rekey: "queued", ops_id: "ops-9" }));',
        );
        yield* withCanixService(
          ({ service, dispatched }) =>
            Effect.gen(function* () {
              const rejected = yield* service
                .answer({
                  threadId,
                  turnItemId: canixItemId,
                  answer: { type: "registerCanix", secret: Redacted.make("bad-token") },
                })
                .pipe(Effect.flip);
              assert.equal(rejected.reason, "canix_verify_failed");
              assert.isFalse(rejected.message.includes("bad-token"));
              assert.deepEqual(dispatched, []);
              // Retry with valid token succeeds.
              yield* service.answer({
                threadId,
                turnItemId: canixItemId,
                answer: { type: "registerCanix", secret: Redacted.make("good-token") },
              });
              assert.equal(dispatched.length, 1);
              if (dispatched[0]?.type === "canix_secret_request.record") {
                assert.equal(dispatched[0].canixStatus, "registered");
              }
            }),
          { bin: scriptPath, repoRoot, target: bareHostTarget },
        );
      }

      // 4. Malformed / path-mismatch stdout closes card terminally with uncertain receipt.
      {
        const sub = path.join(dir, "uncertain");
        yield* fs.makeDirectory(sub, { recursive: true });
        const { scriptPath } = yield* makeDisposableCanixCli(
          fs,
          path,
          sub,
          'console.log(JSON.stringify({ path: "age/secrets/wrong.age", committed_sha: "cccc", verify: "skipped", rekey: "pending" }));',
        );
        yield* withCanixService(
          ({ service, dispatched }) =>
            Effect.gen(function* () {
              yield* service.answer({
                threadId,
                turnItemId: canixItemId,
                answer: { type: "registerCanix", secret: Redacted.make("pw-3") },
              });
              const record = dispatched[0];
              if (record?.type === "canix_secret_request.record") {
                assert.equal(record.canixStatus, "failed");
                assert.equal(record.receipt?.outcome, "uncertain");
                if (record.receipt?.outcome === "uncertain") {
                  assert.equal(record.receipt.code, "invalid_output");
                }
              }
            }),
          { bin: scriptPath, repoRoot, target: bareHostTarget },
        );
      }

      // 5. Simultaneous submissions across two devices execute the runner exactly once.
      {
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let runCount = 0;
        yield* withCanixService(
          ({ service }) =>
            Effect.gen(function* () {
              const firstFiber = yield* Effect.forkChild(
                service.answer({
                  threadId,
                  turnItemId: canixItemId,
                  answer: { type: "registerCanix", secret: Redacted.make("first-device") },
                }),
              );
              yield* Deferred.await(started);
              const secondErr = yield* service
                .answer({
                  threadId,
                  turnItemId: canixItemId,
                  answer: { type: "registerCanix", secret: Redacted.make("second-device") },
                })
                .pipe(Effect.flip);
              assert.equal(secondErr.reason, "canix_in_progress");
              yield* Deferred.succeed(release, undefined);
              yield* Fiber.join(firstFiber);
            }),
          {
            bin: "/usr/bin/canix-admin",
            repoRoot,
            target: bareHostTarget,
            runnerLayer: Layer.succeed(
              ProcessRunner.ProcessRunner,
              ProcessRunner.ProcessRunner.of({
                run: (input) =>
                  Effect.gen(function* () {
                    runCount += 1;
                    input.onSpawn?.();
                    yield* Deferred.succeed(started, undefined);
                    yield* Deferred.await(release);
                    return {
                      stdout: JSON.stringify({
                        path: "age/secrets/root/hosts/atlas/app/db_pass.age",
                        committed_sha: "dddddddddddddddddddddddddddddddddddddddd",
                        verify: "skipped",
                        rekey: "queued",
                        ops_id: "ops-race",
                      }),
                      stderr: "",
                      code: 0 as ProcessRunner.ProcessRunOutput["code"],
                      timedOut: false,
                      stdoutTruncated: false,
                      stderrTruncated: false,
                      stdoutInvalidUtf8: false,
                      stderrInvalidUtf8: false,
                    };
                  }),
              }),
            ),
          },
        );
        assert.equal(runCount, 1);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "Canix registration fails closed on mismatched answer types, missing verifyUrl consent, bad values, unconfigured servers, and mid-flight interrupts",
  () =>
    Effect.gen(function* () {
      // Unconfigured server rejects registerCanix with canix_not_configured.
      yield* withCanixService(({ service }) =>
        Effect.gen(function* () {
          assert.equal((yield* service.canixStatus()).configured, false);
          const err = yield* service
            .answer({
              threadId,
              turnItemId: canixItemId,
              answer: {
                type: "registerCanix",
                secret: Redacted.make("tok"),
                confirmedVerifyUrl: "https://api.github.com/user",
              },
            })
            .pipe(Effect.flip);
          assert.equal(err.reason, "canix_not_configured");
        }),
      );

      // Ordinary save / reference answers fail closed with fields_mismatch on a Canix card.
      yield* withCanixService(
        ({ service, stored }) =>
          Effect.gen(function* () {
            for (const badAnswer of [
              { type: "save" as const, secret: "tok" },
              {
                type: "reference" as const,
                reference: { provider: vault, reference: "fake://github/token" },
              },
            ]) {
              const err = yield* service
                .answer({ threadId, turnItemId: canixItemId, answer: badAnswer })
                .pipe(Effect.flip);
              assert.equal(err.reason, "fields_mismatch");
            }
            const badConsent = yield* service
              .answer({
                threadId,
                turnItemId: canixItemId,
                answer: { type: "registerCanix", secret: Redacted.make("tok") },
              })
              .pipe(Effect.flip);
            assert.equal(badConsent.reason, "canix_verify_consent_mismatch");
            const multiline = yield* service
              .answer({
                threadId,
                turnItemId: canixItemId,
                answer: {
                  type: "registerCanix",
                  secret: Redacted.make("line1\nline2"),
                  confirmedVerifyUrl: "https://api.github.com/user",
                },
              })
              .pipe(Effect.flip);
            assert.equal(multiline.reason, "invalid_secret_value");
            assert.isFalse(multiline.message.includes("line1"));
            assert.deepEqual(valuesOf(stored), []);
          }),
        { bin: "/usr/bin/canix-admin", repoRoot: "/repo" },
      );

      // registerCanix on an ordinary secret_request card fails closed with fields_mismatch.
      yield* withService(({ service, stored }) =>
        Effect.gen(function* () {
          const err = yield* service
            .answer({
              threadId,
              turnItemId,
              answer: { type: "registerCanix", secret: Redacted.make("tok") },
            })
            .pipe(Effect.flip);
          assert.equal(err.reason, "fields_mismatch");
          assert.deepEqual(valuesOf(stored), []);
        }),
      );

      // Interrupting after spawn records an uncertain outcome and prevents retries.
      const spawnedDeferred = yield* Deferred.make<void>();
      yield* withCanixService(
        ({ service, dispatched }) =>
          Effect.gen(function* () {
            const fiber = yield* Effect.forkChild(
              service.answer({
                threadId,
                turnItemId: canixItemId,
                answer: {
                  type: "registerCanix",
                  secret: Redacted.make("tok-int"),
                  confirmedVerifyUrl: "https://api.github.com/user",
                },
              }),
            );
            yield* Deferred.await(spawnedDeferred);
            yield* Fiber.interrupt(fiber);
            assert.equal(dispatched.length, 1);
            if (dispatched[0]?.type === "canix_secret_request.record") {
              assert.equal(dispatched[0].canixStatus, "failed");
              assert.equal(dispatched[0].receipt?.outcome, "uncertain");
              if (dispatched[0].receipt?.outcome === "uncertain") {
                assert.equal(dispatched[0].receipt.code, "interrupted");
              }
            }
          }),
        {
          bin: "/usr/bin/canix-admin",
          repoRoot: "/repo",
          runnerLayer: Layer.succeed(
            ProcessRunner.ProcessRunner,
            ProcessRunner.ProcessRunner.of({
              run: (input) =>
                Effect.sync(() => {
                  input.onSpawn?.();
                }).pipe(
                  Effect.andThen(Deferred.succeed(spawnedDeferred, undefined)),
                  Effect.andThen(Effect.never),
                ),
            }),
          ),
        },
      );

      // Failed receipt persistence retains the value-free outcome so a retry records it without running Canix again.
      let retryRunCount = 0;
      yield* withCanixService(
        ({ service, dispatched }) =>
          Effect.gen(function* () {
            const firstErr = yield* service
              .answer({
                threadId,
                turnItemId: canixItemId,
                answer: {
                  type: "registerCanix",
                  secret: Redacted.make("tok-retry"),
                  confirmedVerifyUrl: "https://api.github.com/user",
                },
              })
              .pipe(Effect.flip);
            assert.equal(firstErr.reason, "record_failed");
            assert.equal(retryRunCount, 1);
            assert.equal(dispatched.length, 0);

            yield* service.answer({
              threadId,
              turnItemId: canixItemId,
              answer: {
                type: "registerCanix",
                secret: Redacted.make("tok-retry"),
                confirmedVerifyUrl: "https://api.github.com/user",
              },
            });
            assert.equal(retryRunCount, 1);
            assert.equal(dispatched.length, 1);
            if (dispatched[0]?.type === "canix_secret_request.record") {
              assert.equal(dispatched[0].canixStatus, "registered");
              assert.equal(dispatched[0].receipt?.outcome, "registered");
            }
          }),
        {
          bin: "/usr/bin/canix-admin",
          repoRoot: "/repo",
          failDispatchCount: 1,
          runnerLayer: Layer.succeed(
            ProcessRunner.ProcessRunner,
            ProcessRunner.ProcessRunner.of({
              run: (input) =>
                Effect.sync(() => {
                  retryRunCount += 1;
                  input.onSpawn?.();
                  return {
                    stdout: JSON.stringify({
                      path: "age/secrets/home/can/forge/github_token.age",
                      committed_sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                      verify: "pass",
                      rekey: "queued",
                      ops_id: "ops-retry-1",
                    }),
                    stderr: "",
                    code: 0 as ProcessRunner.ProcessRunOutput["code"],
                    timedOut: false,
                    stdoutTruncated: false,
                    stderrTruncated: false,
                    stdoutInvalidUtf8: false,
                    stderrInvalidUtf8: false,
                  };
                }),
            }),
          ),
        },
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);

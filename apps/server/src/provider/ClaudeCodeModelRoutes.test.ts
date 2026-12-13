import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { type ModelSelection, ProviderInstanceId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import {
  makeClaudeCodeModelRoutes,
  NO_CLAUDE_MODEL_SETTINGS_KEY,
  resolveClaudeModelSettingsKey,
} from "./ClaudeCodeModelRoutes.ts";
import {
  BUNDLED_CLAUDE_MODEL_CATALOG,
  resolveClaudeCatalogApiModelId,
} from "./ClaudeModelCatalog.ts";

describe("Claude Code model routes", () => {
  it.effect("lets an approved title request retry discovery when the owner loses approval", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const routes = yield* makeClaudeCodeModelRoutes(
        () => Effect.succeed(NO_CLAUDE_MODEL_SETTINGS_KEY),
        "/state",
        {
          probeEnv: {},
          probeWorkspaceModels: (_cwd, _env, _sources, _settings, canLaunch) =>
            Effect.gen(function* () {
              if (!canLaunch || !(yield* canLaunch)) return "launch-rejected" as const;
              return { models: [{ value: "haiku", resolvedModel: "claude-haiku-4-5-20251001" }] };
            }),
        },
      );
      yield* routes.settle;
      const title = (approval: Effect.Effect<boolean>) =>
        routes.route(
          BUNDLED_CLAUDE_MODEL_CATALOG,
          "/state/claude-title",
          undefined,
          { ANTHROPIC_BASE_URL: "https://gateway.example" },
          undefined,
          approval,
        );
      const owner = yield* title(
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.as(false),
        ),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      const waiter = yield* title(Effect.succeed(true)).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* TestClock.adjust(0);
      yield* Deferred.succeed(release, undefined);
      assert.isDefined((yield* Fiber.join(owner)).unroutedBackendReason);
      const selection = {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-haiku-4-5",
      };
      assert.strictEqual(
        resolveClaudeCatalogApiModelId(yield* Fiber.join(waiter), selection),
        "haiku",
      );
      assert.strictEqual(
        resolveClaudeCatalogApiModelId(yield* title(Effect.succeed(true)), selection),
        "haiku",
      );
    }),
  );

  it.live("does not fingerprint a settings source rejected by the SDK schema", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fs.makeTempDirectoryScoped();
      const settingsDir = path.join(cwd, ".claude");
      yield* fs.makeDirectory(settingsDir);
      const settings = path.join(settingsDir, "settings.json");
      yield* fs.writeFileString(settings, '{"model":42}');
      assert.isUndefined(yield* resolveClaudeModelSettingsKey(["project"], cwd));
      yield* fs.writeFileString(settings, "{}");
      assert.strictEqual(
        yield* resolveClaudeModelSettingsKey(["project"], cwd),
        NO_CLAUDE_MODEL_SETTINGS_KEY,
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "a turn that starts before the first probe settles waits and then gets its routes",
    () =>
      Effect.gen(function* () {
        const haiku = {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-haiku-4-5",
        } satisfies ModelSelection;
        const routes = yield* makeClaudeCodeModelRoutes(
          () => Effect.succeed("same settings"),
          "/state",
        );
        const early = yield* routes
          .route(BUNDLED_CLAUDE_MODEL_CATALOG, "/project")
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* routes.record([
          { value: "haiku", resolvedModel: "us.anthropic.claude-haiku-4-5-20251001-v1:0" },
        ]);
        yield* routes.settle;
        assert.strictEqual(
          resolveClaudeCatalogApiModelId(yield* Fiber.join(early), haiku),
          "haiku",
        );

        // A first check that never reaches the probe still releases waiting turns.
        const unprobed = yield* makeClaudeCodeModelRoutes(
          () => Effect.succeed("same settings"),
          "/state",
        );
        const waiting = yield* unprobed
          .route(BUNDLED_CLAUDE_MODEL_CATALOG, "/project")
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* unprobed.settle;
        assert.strictEqual(yield* Fiber.join(waiting), BUNDLED_CLAUDE_MODEL_CATALOG);

        const stuck = yield* makeClaudeCodeModelRoutes(
          () => Effect.succeed("same settings"),
          "/state",
        );
        const fallback = yield* stuck
          .route(BUNDLED_CLAUDE_MODEL_CATALOG, "/project")
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* TestClock.adjust("2 minutes");
        assert.strictEqual(yield* Fiber.join(fallback), BUNDLED_CLAUDE_MODEL_CATALOG);
        // Later turns, steers and effort changes do not wait for the stuck probe again.
        const later = yield* stuck
          .route(BUNDLED_CLAUDE_MODEL_CATALOG, "/project")
          .pipe(Effect.timeoutOption("1 second"), Effect.forkChild({ startImmediately: true }));
        yield* TestClock.adjust("1 second");
        assert.deepStrictEqual(yield* Fiber.join(later), Option.some(BUNDLED_CLAUDE_MODEL_CATALOG));
      }),
  );
});

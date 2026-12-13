import type * as NodeWorkerThreads from "node:worker_threads";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { vi } from "vite-plus/test";

import { resolveClaudeSettingsOffMainThread } from "./ClaudeSettingsResolver.ts";

const workers = vi.hoisted((): Array<NodeWorkerThreads.Worker> => []);

vi.mock("node:worker_threads", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeWorkerThreads>();
  class SettingsWorker extends actual.Worker {
    constructor(...args: ConstructorParameters<typeof actual.Worker>) {
      super(workers.length === 0 ? "process.exit(7)" : args[0], args[1]);
      workers.push(this);
    }
  }
  return { ...actual, Worker: SettingsWorker };
});

it.live("resolves fresh settings after a worker exits during a request or while idle", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectoryScoped();
    const dir = path.join(cwd, ".claude");
    yield* fs.makeDirectory(dir);
    const file = path.join(dir, "settings.json");
    const resolve = resolveClaudeSettingsOffMainThread({ cwd, settingSources: ["project"] });
    const error = yield* Effect.flip(resolve);
    assert.match(error.detail, /exited with code 7/);
    yield* fs.writeFileString(file, '{"model":"sonnet"}');
    assert.strictEqual((yield* resolve).effective.model, "sonnet");
    yield* Effect.promise(() => workers.at(-1)!.terminate());
    yield* fs.writeFileString(file, '{"model":"opus"}');
    assert.strictEqual((yield* resolve).effective.model, "opus");
  }).pipe(
    Effect.ensuring(Effect.promise(() => Promise.all(workers.map((worker) => worker.terminate())))),
    Effect.scoped,
    Effect.provide(NodeServices.layer),
  ),
);

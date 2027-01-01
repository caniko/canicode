import {
  ClientSettingsSyncError,
  type ClientSettingsSyncSnapshot,
  type ClientSettingsSyncUpdateInput,
  SyncedClientSettingsPatch,
  SyncedClientSettingsSchema,
  type SyncedClientSettings,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { fromJsonStringPretty, fromLenientJson } from "@t3tools/shared/schemaJson";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Scope from "effect/Scope";

import * as ServerConfig from "./config.ts";
import { watchDirectoryEntry } from "./watchDirectoryReplacements.ts";

export const CLIENT_SETTINGS_FILE_NAME = "client-settings.json";

const decodeSettingsJson = Schema.decodeUnknownEffect(fromLenientJson(SyncedClientSettingsSchema));
const encodeSettingsJson = Schema.encodeEffect(fromJsonStringPretty(SyncedClientSettingsSchema));

export class ClientSettingsService extends Context.Service<
  ClientSettingsService,
  {
    readonly get: Effect.Effect<ClientSettingsSyncSnapshot, ClientSettingsSyncError>;
    readonly update: (
      input: ClientSettingsSyncUpdateInput,
    ) => Effect.Effect<ClientSettingsSyncSnapshot, ClientSettingsSyncError>;
    /** Subscribe before reading a snapshot so no change falls between the two. */
    readonly subscribeChanges: Effect.Effect<
      Stream.Stream<ClientSettingsSyncSnapshot>,
      never,
      Scope.Scope
    >;
  }
>()("t3/clientSettings/ClientSettingsService") {}

const make = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const settingsPath = path.join(stateDir, CLIENT_SETTINGS_FILE_NAME);
  const writeSemaphore = yield* Semaphore.make(1);
  const changes = yield* PubSub.unbounded<ClientSettingsSyncSnapshot>();
  // Only for suppressing echoes from our own atomic writes, never a merge base.
  const lastSnapshot = yield* Ref.make(Option.none<ClientSettingsSyncSnapshot>());

  const failure =
    (operation: ClientSettingsSyncError["operation"]) =>
    (cause: unknown): ClientSettingsSyncError =>
      new ClientSettingsSyncError({ settingsPath, operation, cause });

  const loadFromDisk = Effect.gen(function* () {
    const exists = yield* fs.exists(settingsPath).pipe(Effect.mapError(failure("check-exists")));
    if (!exists) {
      const defaults = yield* decodeSettingsJson("{}").pipe(
        Effect.mapError(failure("decode-file")),
      );
      return { settings: defaults, seeded: false };
    }
    const raw = yield* fs.readFileString(settingsPath).pipe(Effect.mapError(failure("read-file")));
    // A damaged file is reported, never replaced by defaults, so the next write cannot erase it.
    const settings = yield* decodeSettingsJson(raw).pipe(Effect.mapError(failure("decode-file")));
    return { settings, seeded: true };
  });

  const current = Effect.gen(function* () {
    const loaded = yield* loadFromDisk;
    const previous = yield* Ref.getAndSet(lastSnapshot, Option.some(loaded));
    if (Option.isSome(previous) && !Equal.equals(previous.value, loaded)) {
      yield* PubSub.publish(changes, loaded);
    }
    return loaded;
  });
  const refresh = writeSemaphore.withPermits(1)(current);
  const ready = yield* Deferred.make<void>();
  yield* watchDirectoryEntry(settingsPath, ready).pipe(
    Stream.runForEach(() => refresh.pipe(Effect.ignore({ log: true }))),
    Effect.ignore({ log: true }),
    Effect.ensuring(Deferred.succeed(ready, undefined)),
    Effect.forkScoped,
  );
  yield* Deferred.await(ready);

  const persist = Effect.fnUntraced(function* (settings: SyncedClientSettings) {
    const contents = yield* encodeSettingsJson(settings).pipe(
      Effect.mapError(failure("encode-file")),
    );
    yield* writeFileStringAtomically({ filePath: settingsPath, contents: `${contents}\n` }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.mapError(failure("write-file")),
    );
  });

  return ClientSettingsService.of({
    get: refresh,
    update: Effect.fn("clientSettings.update")(function* (input) {
      return yield* writeSemaphore.withPermits(1)(
        Effect.gen(function* () {
          const before = yield* current;
          if (input.onlyIfUnseeded === true && before.seeded) return before;
          // Filter before publishing, not just when encoding the file. An obsolete
          // patch must not claim the first seed on behalf of a stale client.
          const entries = Object.entries(input.patch).filter(([key]) =>
            Object.hasOwn(SyncedClientSettingsPatch.fields, key),
          );
          if (entries.length === 0) return before;
          const next = {
            // Later writes win per key they name.
            settings: { ...before.settings, ...Object.fromEntries(entries) },
            seeded: true,
          };
          yield* persist(next.settings);
          yield* Ref.set(lastSnapshot, Option.some(next));
          yield* PubSub.publish(changes, next);
          return next;
        }),
      );
    }),
    subscribeChanges: PubSub.subscribe(changes).pipe(
      Effect.map((subscription) => Stream.fromSubscription(subscription)),
    ),
  });
});

export const layer = Layer.effect(ClientSettingsService, make);

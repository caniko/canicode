import * as Context from "effect/Context";
import {
  ClientServerSettingsPatch,
  ClientSettingsSyncUpdateInput,
  DEFAULT_CLIENT_SETTINGS,
  ServerSettings,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ClientSettings from "./clientSettings.ts";
import * as ServerConfig from "./config.ts";

const layerClientSettings = () =>
  ClientSettings.layer.pipe(
    Layer.provideMerge(
      Layer.fresh(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3code-client-settings-test-" }),
      ),
    ),
  );

const settingsFile = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  return path.join(config.stateDir, ClientSettings.CLIENT_SETTINGS_FILE_NAME);
});

const decodeServerSettings = Schema.decodeUnknownSync(ServerSettings);
const encodeServerSettings = Schema.encodeSync(ServerSettings);
const decodeClientServerSettingsPatch = Schema.decodeUnknownSync(ClientServerSettingsPatch);
const decodeSyncUpdate = Schema.decodeUnknownSync(ClientSettingsSyncUpdateInput);

const retired = {
  githubStarPromptDismissed: true,
  effortDisplay: "bars",
  htmlPreviewWidth: "full",
  showSkillsInSlashMenu: false,
  confirmThreadUnpin: false,
  confirmThreadArchive: false,
  threadDetailsUsageEnabled: true,
  voiceMicrophone: "old-device",
  pullRequestMergeMethodOverrides: { demo: "merge" },
};

it("keeps the mobile star flag readable but not writable through server patches", () => {
  const settings = decodeServerSettings(retired);
  assert.isTrue(encodeServerSettings(settings).githubStarPromptDismissed);
  assert.deepEqual(decodeClientServerSettingsPatch(retired), {});
});

it.layer(NodeServices.layer)("client settings sync service", (it) => {
  it.effect("reports defaults as unseeded before anything is written", () =>
    Effect.gen(function* () {
      const service = yield* ClientSettings.ClientSettingsService;
      const fs = yield* FileSystem.FileSystem;

      const snapshot = yield* service.get;

      assert.equal(snapshot.seeded, false);
      assert.equal(snapshot.settings.wordWrap, DEFAULT_CLIENT_SETTINGS.wordWrap);
      assert.equal(yield* fs.exists(yield* settingsFile), false);
    }).pipe(Effect.provide(layerClientSettings())),
  );

  it.effect("ignores retired-only seeds and filters stale writes before broadcasting", () =>
    Effect.gen(function* () {
      const service = yield* ClientSettings.ClientSettingsService;
      const fs = yield* FileSystem.FileSystem;
      const file = yield* settingsFile;
      const updates = yield* service.subscribeChanges;
      const stale = decodeSyncUpdate({
        patch: retired,
        onlyIfUnseeded: true,
      });
      assert.deepEqual(stale.patch, {});
      assert.isFalse((yield* service.update(stale)).seeded);
      assert.isFalse(yield* fs.exists(file));

      const canonical = { threadDetailsItems: {}, voiceMicrophones: [], wordWrap: false };
      const patch = { ...retired, ...canonical };
      const saved = yield* service.update({ patch, onlyIfUnseeded: true });
      const [published] = yield* updates.pipe(Stream.take(1), Stream.runCollect);
      assert.isTrue(saved.seeded);
      assert.deepEqual(published, saved);
      assert.deepEqual(saved.settings.threadDetailsItems, {});
      assert.deepEqual(saved.settings.voiceMicrophones, []);
      assert.isFalse(saved.settings.wordWrap);
      const stored = JSON.parse(yield* fs.readFileString(file));
      for (const key of Object.keys(retired)) {
        assert.notProperty(saved.settings, key);
        assert.notProperty(stored, key);
      }
      assert.deepEqual(yield* service.get, saved);
    }).pipe(Effect.scoped, Effect.provide(layerClientSettings())),
  );

  it.effect("merges patches key by key and persists across a restart", () =>
    Effect.gen(function* () {
      const service = yield* ClientSettings.ClientSettingsService;
      const fs = yield* FileSystem.FileSystem;

      yield* service.update({ patch: { chatWidth: "comfortable", wordWrap: false } });
      const merged = yield* service.update({ patch: { wordWrap: true } });

      assert.equal(merged.seeded, true);
      assert.equal(merged.settings.chatWidth, "comfortable");
      assert.equal(merged.settings.wordWrap, true);
      assert.equal(merged.settings.timestampFormat, DEFAULT_CLIENT_SETTINGS.timestampFormat);

      const restarted = yield* Layer.build(ClientSettings.layer).pipe(
        Effect.map((context) => Context.get(context, ClientSettings.ClientSettingsService)),
      );
      assert.deepEqual(yield* restarted.get, merged);
      assert.include(yield* fs.readFileString(yield* settingsFile), '"chatWidth": "comfortable"');
    }).pipe(Effect.scoped, Effect.provide(layerClientSettings())),
  );

  it.effect("applies a seeding patch only while nothing is stored", () =>
    Effect.gen(function* () {
      const service = yield* ClientSettings.ClientSettingsService;

      const seeded = yield* service.update({
        patch: { chatWidth: "comfortable" },
        onlyIfUnseeded: true,
      });
      const ignored = yield* service.update({
        patch: { chatWidth: "full" },
        onlyIfUnseeded: true,
      });

      assert.equal(seeded.seeded, true);
      assert.equal(ignored.settings.chatWidth, "comfortable");
    }).pipe(Effect.provide(layerClientSettings())),
  );

  it.effect("publishes an external replacement and merges against disk before the next patch", () =>
    Effect.gen(function* () {
      const service = yield* ClientSettings.ClientSettingsService;
      const fs = yield* FileSystem.FileSystem;
      const file = yield* settingsFile;
      const updates = yield* service.subscribeChanges;
      assert.equal((yield* service.get).seeded, false);

      yield* fs.writeFileString(`${file}.tmp`, '{"wordWrap":false}');
      yield* fs.rename(`${file}.tmp`, file);
      const [external] = yield* updates.pipe(Stream.take(1), Stream.runCollect);
      assert.equal(external?.settings.wordWrap, false);

      yield* fs.writeFileString(`${file}.tmp`, '{"wordWrap":false,"chatWidth":"comfortable"}');
      yield* fs.rename(`${file}.tmp`, file);
      const next = yield* service.update({ patch: { wordWrap: true } });
      assert.equal(next.settings.chatWidth, "comfortable");
      assert.include(yield* fs.readFileString(file), '"chatWidth": "comfortable"');
    }).pipe(Effect.scoped, Effect.provide(layerClientSettings())),
  );

  it.effect("defaults missing settings and drops retired keys from older files", () =>
    Effect.gen(function* () {
      const service = yield* ClientSettings.ClientSettingsService;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const file = yield* settingsFile;
      yield* fs.makeDirectory(path.dirname(file), { recursive: true });
      yield* fs.writeFileString(file, JSON.stringify({ ...retired, chatWidth: "comfortable" }));

      const loaded = yield* service.get;
      assert.equal(loaded.seeded, true);
      assert.equal(loaded.settings.chatWidth, "comfortable");
      assert.equal(loaded.settings.wordWrap, DEFAULT_CLIENT_SETTINGS.wordWrap);
      assert.notProperty(loaded.settings, "threadDetailsItems");
      assert.notProperty(loaded.settings, "voiceMicrophones");
      yield* service.update({ patch: { wordWrap: false } });
      const rewritten = JSON.parse(yield* fs.readFileString(file));
      assert.notProperty(rewritten, "threadDetailsItems");
      assert.notProperty(rewritten, "voiceMicrophones");
      for (const key of Object.keys(retired)) {
        assert.notProperty(loaded.settings, key);
        assert.notProperty(rewritten, key);
      }
    }).pipe(Effect.provide(layerClientSettings())),
  );

  it.effect("refuses to overwrite an unreadable settings file", () =>
    Effect.gen(function* () {
      const service = yield* ClientSettings.ClientSettingsService;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const file = yield* settingsFile;
      yield* fs.makeDirectory(path.dirname(file), { recursive: true });
      yield* fs.writeFileString(file, `{ "chatWidth": `);

      const error = yield* Effect.flip(service.update({ patch: { wordWrap: false } }));

      assert.equal(error.operation, "decode-file");
      assert.equal(yield* fs.readFileString(file), `{ "chatWidth": `);
    }).pipe(Effect.provide(layerClientSettings())),
  );

  it.effect("publishes each applied update to subscribers", () =>
    Effect.gen(function* () {
      const service = yield* ClientSettings.ClientSettingsService;
      const updates = yield* service.subscribeChanges;

      yield* service.update({ patch: { chatWidth: "comfortable" } });
      yield* service.update({ patch: { wordWrap: false } });

      const received = yield* updates.pipe(Stream.take(2), Stream.runCollect);
      assert.deepEqual(
        Array.from(received).map((snapshot) => [
          snapshot.settings.chatWidth,
          snapshot.settings.wordWrap,
        ]),
        [
          ["comfortable", true],
          ["comfortable", false],
        ],
      );
    }).pipe(Effect.scoped, Effect.provide(layerClientSettings())),
  );
});

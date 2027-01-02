import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
} from "@t3tools/contracts";
import {
  ClientSettingsSyncSnapshot,
  DEFAULT_CLIENT_SETTINGS,
  type ClientSettings,
  type ClientSettingsPatch,
} from "@t3tools/contracts/settings";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const persistenceMocks = vi.hoisted(() => ({
  getClientSettings: vi.fn<() => Promise<unknown>>(),
  setClientSettings: vi.fn<(settings: ClientSettings) => Promise<void>>(),
}));

vi.mock("~/localApi", () => ({
  ensureLocalApi: () => ({ persistence: persistenceMocks }),
}));

import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
  ensureClientSettingsHydrated,
  getClientSettings,
  mergeEnvironmentSettings,
  persistClientSettingsPatch,
  persistClientSettingsUpdate,
  prepareModelPreferencesPatch,
  splitPatch,
  startClientSettingsSync,
} from "./useSettings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";

beforeEach(() => {
  persistenceMocks.getClientSettings.mockReset().mockResolvedValue(null);
  persistenceMocks.setClientSettings.mockReset().mockResolvedValue(undefined);
  __resetClientSettingsPersistenceForTests();
});

afterEach(() => {
  vi.restoreAllMocks();
});

const retiredSettings = {
  effortDisplay: "bars",
  htmlPreviewWidth: "full",
  showSkillsInSlashMenu: false,
  confirmThreadUnpin: true,
  confirmThreadArchive: true,
  githubStarPromptDismissed: true,
  pullRequestMergeMethodOverrides: { alpha: "rebase", beta: "merge" },
  threadDetailsUsageEnabled: true,
  voiceMicrophone: "old-mic",
};

describe("client settings hydration", () => {
  const savedSettings = {
    ...DEFAULT_CLIENT_SETTINGS,
    timestampFormat: "12-hour" as const,
    favorites: [{ provider: ProviderInstanceId.make("codex_work"), model: "gpt-5.6" }],
  };
  const onboardingCompletedAt = "2026-09-05T12:00:00.000Z";
  const complete = (current: ClientSettings) => ({ ...current, onboardingCompletedAt });

  it.each([true, false])("migrates usage %s and a device id only on load", async (usage) => {
    persistenceMocks.getClientSettings.mockResolvedValue({
      ...retiredSettings,
      threadDetailsUsageEnabled: usage,
      confirmQuit: false,
    });
    await ensureClientSettingsHydrated();

    const migrated = {
      ...DEFAULT_CLIENT_SETTINGS,
      confirmQuit: "direct",
      threadDetailsItems: { usage },
      voiceMicrophones: [{ kind: "device", deviceId: "old-mic", label: "" }],
    };
    expect(getClientSettings()).toStrictEqual(migrated);
    expect(persistenceMocks.setClientSettings).not.toHaveBeenCalled();

    const save = persistClientSettingsPatch({ ...retiredSettings, wordWrap: false });
    const saved = { ...migrated, wordWrap: false };
    expect(getClientSettings()).toStrictEqual(saved);
    await save;
    expect(persistenceMocks.setClientSettings).toHaveBeenCalledExactlyOnceWith(saved);
  });

  it.each([
    {
      threadDetailsItems: { usage: false, futureItem: true },
      voiceMicrophones: [{ kind: "default" }, { kind: "device", deviceId: "usb", label: "USB" }],
    },
    { threadDetailsItems: { futureItem: true }, voiceMicrophones: [] },
    { threadDetailsItems: {}, voiceMicrophones: [] },
  ])("honors explicit canonical preferences and resets: %j", async (canonical) => {
    persistenceMocks.getClientSettings.mockResolvedValue({ ...retiredSettings, ...canonical });
    await ensureClientSettingsHydrated();
    expect(getClientSettings()).toStrictEqual({ ...DEFAULT_CLIENT_SETTINGS, ...canonical });
    expect(persistenceMocks.setClientSettings).not.toHaveBeenCalled();
  });

  it("keeps the system default for an empty legacy device id", async () => {
    persistenceMocks.getClientSettings.mockResolvedValue({ voiceMicrophone: "" });
    await ensureClientSettingsHydrated();
    expect(getClientSettings().voiceMicrophones).toEqual([]);
  });

  it("waits for saved model preferences before applying the first server edit", async () => {
    const provider = ProviderInstanceId.make("codex_work");
    let finishRead!: (settings: ClientSettings) => void;
    persistenceMocks.getClientSettings.mockReturnValueOnce(
      new Promise((resolve) => {
        finishRead = resolve;
      }),
    );
    const patch = prepareModelPreferencesPatch(DEFAULT_SERVER_SETTINGS, {
      setModelFavorites: [{ provider, model: "new", favorite: true }],
      setModelsHidden: [{ provider, model: "new", hidden: true }],
    });
    expect(getClientSettings()).toBe(DEFAULT_CLIENT_SETTINGS);
    finishRead({
      ...savedSettings,
      providerModelPreferences: {
        [provider]: { hiddenModels: ["saved-hidden"], modelOrder: ["saved-order"] },
      },
    });
    const edited = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, await patch);
    expect(edited.favorites).toEqual([...savedSettings.favorites, { provider, model: "new" }]);
    expect(edited.providerModelPreferences?.[provider]).toEqual({
      hiddenModels: ["saved-hidden", "new"],
      modelOrder: ["saved-order"],
    });
  });

  it("rejects completion after a failed read and preserves saved preferences on retry", async () => {
    const failure = new Error("storage unavailable");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    persistenceMocks.getClientSettings
      .mockRejectedValueOnce(failure)
      .mockResolvedValue(savedSettings);

    await expect(persistClientSettingsUpdate(complete)).rejects.toBe(failure);
    expect(persistenceMocks.setClientSettings).not.toHaveBeenCalled();
    expect(getClientSettings()).toBe(DEFAULT_CLIENT_SETTINGS);

    const completedSettings = { ...savedSettings, onboardingCompletedAt };
    await expect(persistClientSettingsUpdate(complete)).resolves.toEqual(completedSettings);
    expect(persistenceMocks.setClientSettings).toHaveBeenCalledExactlyOnceWith(completedSettings);
    expect(persistenceMocks.getClientSettings).toHaveBeenCalledTimes(2);
  });

  it("holds patches until a pending read supplies the saved preferences", async () => {
    let finishRead!: (settings: ClientSettings) => void;
    persistenceMocks.getClientSettings.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishRead = resolve;
        }),
    );
    const persisted = new Promise<ClientSettings>((resolve) => {
      persistenceMocks.setClientSettings.mockImplementationOnce(async (settings) => {
        resolve(settings);
      });
    });

    const hydration = ensureClientSettingsHydrated();
    persistClientSettingsPatch({ wordWrap: false });
    expect(getClientSettings()).toBe(DEFAULT_CLIENT_SETTINGS);
    expect(persistenceMocks.setClientSettings).not.toHaveBeenCalled();

    finishRead(savedSettings);
    await hydration;
    await expect(persisted).resolves.toEqual({ ...savedSettings, wordWrap: false });
    expect(persistenceMocks.getClientSettings).toHaveBeenCalledOnce();
  });
});

describe("persistClientSettingsPatch", () => {
  it("ignores retired-only patches and filters stale full-snapshot writers", async () => {
    await persistClientSettingsPatch(retiredSettings as ClientSettingsPatch);
    expect(persistenceMocks.setClientSettings).not.toHaveBeenCalled();

    const next = await persistClientSettingsUpdate((current) => ({
      ...current,
      ...retiredSettings,
      confirmQuit: "double-click",
    }));
    expect(next).toStrictEqual({ ...DEFAULT_CLIENT_SETTINGS, confirmQuit: "double-click" });
    expect(persistenceMocks.setClientSettings).toHaveBeenCalledExactlyOnceWith(next);
  });

  it("waits for settings writes in request order", async () => {
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    let finishFirst!: () => void;
    let markFirstStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      markFirstStarted = resolve;
    });
    persistenceMocks.setClientSettings.mockImplementationOnce(() => {
      markFirstStarted();
      return new Promise<void>((resolve) => {
        finishFirst = resolve;
      });
    });

    const firstSettings = { ...DEFAULT_CLIENT_SETTINGS, snapShotFlash: false };
    const secondSettings = { ...firstSettings, snapShotPlaySound: false };
    const first = persistClientSettingsPatch({ snapShotFlash: false });
    await firstStarted;
    const second = persistClientSettingsPatch({ snapShotPlaySound: false });

    expect(persistenceMocks.setClientSettings).toHaveBeenCalledTimes(1);
    expect(getClientSettings()).toEqual(secondSettings);
    finishFirst();
    await Promise.all([first, second]);

    expect(persistenceMocks.setClientSettings).toHaveBeenNthCalledWith(1, firstSettings);
    expect(persistenceMocks.setClientSettings).toHaveBeenNthCalledWith(2, secondSettings);
  });

  const reset = { threadDetailsItems: {}, voiceMicrophones: [] };
  const selected = {
    threadDetailsItems: { usage: false },
    voiceMicrophones: [{ kind: "default" }],
  };

  it.each([reset, selected])("survives a stale-tab overwrite and reload: %j", async (local) => {
    vi.stubGlobal("window", new EventTarget());
    try {
      let stored: unknown = local;
      persistenceMocks.getClientSettings.mockImplementation(async () => stored);
      persistenceMocks.setClientSettings.mockImplementation(async (settings) => {
        stored = settings;
      });
      await ensureClientSettingsHydrated();
      stored = { ...retiredSettings, wordWrap: false };
      window.dispatchEvent(
        Object.assign(new Event("storage"), { key: "t3code:client-settings:v1" }),
      );
      const expected = { ...DEFAULT_CLIENT_SETTINGS, ...local, wordWrap: false };
      await vi.waitFor(() => expect(stored).toStrictEqual(expected));
      __resetClientSettingsPersistenceForTests();
      await ensureClientSettingsHydrated();
      expect(getClientSettings()).toStrictEqual(expected);
      expect(persistenceMocks.setClientSettings).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  // regression: #35010 a save in one tab reverted settings another tab saved after it loaded
  it.each([
    [reset, {}, reset],
    [selected, {}, selected],
    [selected, reset, reset],
  ])("keeps other-tab edits but ignores legacy fields (%#)", async (local, incoming, expected) => {
    vi.stubGlobal("window", new EventTarget());
    try {
      persistenceMocks.getClientSettings.mockResolvedValueOnce(local);
      await ensureClientSettingsHydrated();
      const otherTabSettings = { ...DEFAULT_CLIENT_SETTINGS, timestampFormat: "12-hour" as const };
      persistenceMocks.getClientSettings.mockResolvedValue({
        ...retiredSettings,
        ...incoming,
        timestampFormat: "12-hour",
      });
      window.dispatchEvent(
        Object.assign(new Event("storage"), { key: "t3code:client-settings:v1" }),
      );

      await persistClientSettingsPatch({ wordWrap: false });

      expect(persistenceMocks.setClientSettings).toHaveBeenLastCalledWith({
        ...otherTabSettings,
        ...expected,
        wordWrap: false,
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

const decodeSyncSnapshot = Schema.decodeUnknownSync(ClientSettingsSyncSnapshot);

describe("client settings sync", () => {
  it.each([
    { decode: false, wordWrap: true, canonical: {} },
    { decode: false, wordWrap: false, canonical: {} },
    { decode: true, wordWrap: false, canonical: {} },
    { decode: true, wordWrap: true, canonical: { threadDetailsItems: {}, voiceMicrophones: [] } },
  ])("applies only explicit synced preferences: %j", async ({ decode, wordWrap, canonical }) => {
    const local = {
      ...DEFAULT_CLIENT_SETTINGS,
      confirmQuit: "direct",
      threadDetailsItems: { usage: false },
      voiceMicrophones: [{ kind: "default" }],
    };
    persistenceMocks.getClientSettings.mockResolvedValue(local);
    vi.spyOn(appAtomRegistry, "subscribe").mockReturnValueOnce(() => {});
    const snapshot = {
      seeded: true,
      settings: { ...retiredSettings, confirmQuit: "hold", wordWrap, ...canonical },
    };
    vi.spyOn(appAtomRegistry, "get").mockReturnValueOnce({
      environmentId: EnvironmentId.make("primary"),
      result: AsyncResult.success(decode ? decodeSyncSnapshot(snapshot) : snapshot),
    });
    const stop = startClientSettingsSync();
    await ensureClientSettingsHydrated();
    stop();

    const expected = { ...local, wordWrap, ...canonical };
    expect(getClientSettings()).toStrictEqual(expected);
    if (wordWrap && !("threadDetailsItems" in canonical)) {
      expect(persistenceMocks.setClientSettings).not.toHaveBeenCalled();
    } else {
      expect(persistenceMocks.setClientSettings).toHaveBeenCalledExactlyOnceWith(expected);
    }
  });
});

describe("mergeEnvironmentSettings", () => {
  it("keeps private merge choices out of shared defaults and preserves bulk resets", async () => {
    persistenceMocks.getClientSettings.mockResolvedValue(retiredSettings);
    await ensureClientSettingsHydrated();
    const alpha = ProjectId.make("alpha");
    const beta = ProjectId.make("beta");
    const overrides = {
      [alpha]: { pullRequestMergeMethod: "squash" },
      [beta]: { pullRequestMergeMethod: null },
    } as const;
    const reset = { projectSettingsOverrides: { [alpha]: null, [beta]: null } };
    const { serverPatch, clientPatch } = splitPatch({
      ...retiredSettings,
      ...reset,
      compactIdleThreads: false,
      idleCompaction: "onReturn",
      threadDetailsItems: {},
      voiceMicrophones: [],
    });
    expect(serverPatch).toStrictEqual({
      ...reset,
      compactIdleThreads: false,
      idleCompaction: "onReturn",
    });
    expect(clientPatch).toStrictEqual({ threadDetailsItems: {}, voiceMicrophones: [] });

    for (const pullRequestMergeMethod of ["merge", "rebase"] as const) {
      const server = {
        ...DEFAULT_SERVER_SETTINGS,
        pullRequestMergeMethod,
        projectSettingsOverrides: overrides,
      };
      const client = getClientSettings();
      const merged = mergeEnvironmentSettings(server, client);
      expect(merged.pullRequestMergeMethod).toBe(pullRequestMergeMethod);
      expect(merged.projectSettingsOverrides).toEqual(overrides);
      const inherited = mergeEnvironmentSettings(
        applyServerSettingsPatch(server, serverPatch),
        client,
      );
      expect(inherited.projectSettingsOverrides).toEqual({});
      expect(inherited.pullRequestMergeMethod).toBe(pullRequestMergeMethod);
    }
    expect(persistenceMocks.setClientSettings).not.toHaveBeenCalled();
  });

  it("exposes only the server's read-only star flag when adapters return retired keys", () => {
    const client = { ...DEFAULT_CLIENT_SETTINGS, ...retiredSettings };
    const server = { ...DEFAULT_SERVER_SETTINGS, effortDisplay: "bars" };
    expect(mergeEnvironmentSettings(server, client)).toStrictEqual(
      mergeEnvironmentSettings(DEFAULT_SERVER_SETTINGS, DEFAULT_CLIENT_SETTINGS),
    );
    const dismissed = mergeEnvironmentSettings(
      { ...server, githubStarPromptDismissed: true },
      DEFAULT_CLIENT_SETTINGS,
    );
    expect(dismissed.githubStarPromptDismissed).toBe(true);
  });

  it("keeps server settlement settings when legacy client data contains retired keys", () => {
    const serverSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      sidebarAutoSettleAfterDays: 14,
      sidebarAutoSettleOnMerge: false,
    };
    const legacyClientSettings = {
      ...DEFAULT_CLIENT_SETTINGS,
      sidebarAutoSettleAfterDays: 1,
      sidebarAutoSettleOnMerge: true,
    };

    const settings = mergeEnvironmentSettings(serverSettings, legacyClientSettings);

    expect(settings.sidebarAutoSettleAfterDays).toBe(14);
    expect(settings.sidebarAutoSettleOnMerge).toBe(false);
  });
});

describe("onboarding completion persistence", () => {
  it("keeps onboarding incomplete after a failed save and preserves preferences on retry", async () => {
    const failure = new Error("disk full");
    const persist = vi
      .fn<(settings: typeof DEFAULT_CLIENT_SETTINGS) => Promise<void>>()
      .mockRejectedValueOnce(failure)
      .mockResolvedValue(undefined);
    const existingSettings = {
      ...DEFAULT_CLIENT_SETTINGS,
      timestampFormat: "12-hour" as const,
      favorites: [
        {
          provider: ProviderInstanceId.make("codex_work"),
          model: "gpt-5.6",
        },
      ],
    };
    __setClientSettingsForTests(existingSettings);
    const onboardingCompletedAt = "2026-09-01T12:00:00.000Z";
    const complete = (current: typeof DEFAULT_CLIENT_SETTINGS) => ({
      ...current,
      onboardingCompletedAt,
    });

    await expect(persistClientSettingsUpdate(complete, persist)).rejects.toBe(failure);
    expect(getClientSettings()).toBe(existingSettings);
    expect(getClientSettings().onboardingCompletedAt).toBeNull();

    const completedSettings = { ...existingSettings, onboardingCompletedAt };
    await expect(persistClientSettingsUpdate(complete, persist)).resolves.toEqual(
      completedSettings,
    );
    expect(getClientSettings()).toEqual(completedSettings);
    expect(persist).toHaveBeenLastCalledWith(completedSettings);
  });
});

it("uses the environment's model preferences after migration, including empty lists", () => {
  const client = {
    ...DEFAULT_CLIENT_SETTINGS,
    favorites: [{ provider: ProviderInstanceId.make("codex_work"), model: "old" }],
    providerModelPreferences: { codex_work: { hiddenModels: ["old"], modelOrder: [] } },
  };
  expect(mergeEnvironmentSettings(DEFAULT_SERVER_SETTINGS, client).favorites).toEqual(
    client.favorites,
  );
  const merged = mergeEnvironmentSettings(
    { ...DEFAULT_SERVER_SETTINGS, favorites: [], providerModelPreferences: {} },
    client,
  );
  expect(merged.favorites).toEqual([]);
  expect(merged.providerModelPreferences).toEqual({});
});

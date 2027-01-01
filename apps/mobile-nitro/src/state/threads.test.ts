import {
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  type ModelSelection,
  type ProviderInteractionMode,
  type RuntimeMode,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({
  startTurn: vi.fn(),
  threadAtom: null as unknown as Atom.Writable<{
    readonly projection: {
      readonly thread: {
        readonly modelSelection: ModelSelection;
        readonly runtimeMode: RuntimeMode;
        readonly interactionMode: ProviderInteractionMode;
      };
      readonly runs: ReadonlyArray<{ readonly status: string }>;
    };
  } | null>,
}));

vi.mock("@t3tools/client-runtime/state/threads", async () => {
  const { Atom: ReactivityAtom } = await import("effect/reactivity");
  harness.threadAtom = ReactivityAtom.make<{
    readonly projection: {
      readonly thread: {
        readonly modelSelection: ModelSelection;
        readonly runtimeMode: RuntimeMode;
        readonly interactionMode: ProviderInteractionMode;
      };
      readonly runs: ReadonlyArray<{ readonly status: string }>;
    };
  } | null>(null).pipe(ReactivityAtom.keepAlive);
  return {
    createEnvironmentThreadStateAtoms: () => ({ stateAtom: () => ReactivityAtom.make(null) }),
    createEnvironmentThreadDetailAtoms: () => ({ threadAtom: () => harness.threadAtom }),
    createThreadFamilyAtoms: () => ({ snapshotAtom: () => ReactivityAtom.make(null) }),
    createOlderSettledThreadAtoms: () => ({}),
    createThreadEnvironmentAtoms: () => ({
      startTurn: { run: harness.startTurn },
      setModelSelection: { run: vi.fn() },
      visitThread: { run: vi.fn() },
    }),
    createEnvironmentThreadShellAtoms: () => ({
      threadShellAtom: () => ReactivityAtom.make(null),
    }),
  };
});
vi.mock("@t3tools/client-runtime/state/projects", () => ({
  createEnvironmentProjectAtoms: () => ({}),
}));
vi.mock("@t3tools/client-runtime/state/thread-requests", () => ({
  createChildThreadApprovalsAtom: () => Atom.make([]),
}));
vi.mock("../connection/runtime.ts", () => ({ connectionAtomRuntime: {} }));
vi.mock("../platform/native.ts", () => ({ randomUUID: () => "msg-uuid" }));
vi.mock("./environments.ts", () => ({
  environmentCatalog: {},
  environmentPresentations: {},
  environmentShell: {
    stateAtom: () => Atom.make(null),
    statusAtom: () => Atom.make(null),
    commandHistoryAtom: () => Atom.make(null),
  },
}));
vi.mock("./preferences.ts", () => ({
  readPreferences: () => ({ followUpBehavior: "queue" }),
}));

import { appAtomRegistry } from "./registry.ts";
import {
  applyRemoteComposerSettings,
  composerSettingsAtom,
  sendMessage,
  snapshotComposerSendSettings,
} from "./threads.ts";

const envId = EnvironmentId.make("env-1");
const threadId = ThreadId.make("thread-1");
const ref = { environmentId: envId, threadId };
const baseModel: ModelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
};
const planModel: ModelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-opus-4-6",
};
const remoteModel: ModelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4-mini",
};

beforeEach(() => {
  harness.startTurn.mockReset();
  appAtomRegistry.set(composerSettingsAtom(ref), {});
  appAtomRegistry.set(harness.threadAtom, {
    projection: {
      thread: {
        modelSelection: baseModel,
        runtimeMode: "full-access",
        interactionMode: "default",
      },
      runs: [],
    },
  });
});

describe("mobile-nitro sendMessage settings snapshot", () => {
  it("dispatches with settings snapshotted before upload even when remote hydration replaces composerSettingsAtom", async () => {
    applyRemoteComposerSettings(ref, {
      modelSelection: planModel,
      runtimeMode: "approval-required",
      interactionMode: "plan",
    });

    // Capture execution settings before awaiting attachment uploads.
    const settingsSnapshot = snapshotComposerSendSettings(ref);

    // Another device updates the synced draft while uploads are in flight.
    applyRemoteComposerSettings(ref, {
      modelSelection: remoteModel,
      runtimeMode: "full-access",
      interactionMode: "default",
    });

    harness.startTurn.mockReturnValueOnce(Effect.succeed({}));
    const result = await sendMessage({
      ...ref,
      text: "Plan this refactor only",
      settingsSnapshot,
    });

    expect(result?._tag).toBe("Success");
    expect(harness.startTurn).toHaveBeenCalledWith(
      appAtomRegistry,
      expect.objectContaining({
        input: expect.objectContaining({
          modelSelection: planModel,
          runtimeMode: "approval-required",
          interactionMode: "plan",
        }),
      }),
    );
    // Remote edits arriving during upload stay intact on the composer for the next send.
    expect(appAtomRegistry.get(composerSettingsAtom(ref))).toEqual({
      modelSelection: remoteModel,
      runtimeMode: "full-access",
      interactionMode: "default",
    });
  });

  it("preserves inherited plan interactionMode when remote sync switches composerSettingsAtom to default during upload", async () => {
    appAtomRegistry.set(harness.threadAtom, {
      projection: {
        thread: {
          modelSelection: baseModel,
          runtimeMode: "approval-required",
          interactionMode: "plan",
        },
        runs: [],
      },
    });
    const settingsSnapshot = snapshotComposerSendSettings(ref);

    applyRemoteComposerSettings(ref, {
      runtimeMode: "full-access",
      interactionMode: "default",
    });

    harness.startTurn.mockReturnValueOnce(Effect.succeed({}));
    const result = await sendMessage({
      ...ref,
      text: "Draft plan",
      settingsSnapshot,
    });

    expect(result?._tag).toBe("Success");
    expect(harness.startTurn).toHaveBeenCalledWith(
      appAtomRegistry,
      expect.objectContaining({
        input: expect.objectContaining({
          runtimeMode: "approval-required",
          interactionMode: "plan",
        }),
      }),
    );
    expect(appAtomRegistry.get(composerSettingsAtom(ref))).toEqual({
      runtimeMode: "full-access",
      interactionMode: "default",
    });
  });
});

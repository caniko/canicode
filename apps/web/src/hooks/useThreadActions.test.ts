import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import * as ThreadUndo from "@t3tools/client-runtime/state/thread-undo";
import {
  AuthOrchestrationOperateScope,
  EnvironmentAuthorizationError,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { readEnvironmentServerConfigLoaded } from "../state/entities";
import { readEnvironmentScope } from "../state/session";
import { threadEnvironment } from "../state/threads";
import { showThreadUndoNotice } from "./showThreadUndoNotice";
import { useThreadActions } from "./useThreadActions";

vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useRouter: vi.fn(),
}));
vi.mock("./useHandleNewThread", () => ({ useNewThreadHandler: vi.fn() }));
vi.mock("./useSettings", () => ({ useClientSettings: vi.fn() }));
vi.mock("../state/use-atom-command", () => ({ useAtomCommand: vi.fn() }));
vi.mock("../state/use-atom-query-runner", () => ({ useAtomQueryRunner: vi.fn() }));
vi.mock("../state/session", () => ({ environmentSession: {}, readEnvironmentScope: vi.fn() }));
vi.mock("../state/entities", () => ({
  readEnvironmentServerConfigLoaded: vi.fn(() => true),
  readThreadShell: () => ({ pinnedAt: "2026-01-01T00:00:00Z", pinOrderKey: "a1" }),
}));
vi.mock("./showThreadUndoNotice", () => ({ showThreadUndoNotice: vi.fn() }));

const unpin = vi.fn();
const pin = vi.fn();
vi.mock("../state/use-orchestration-command", () => ({
  threadTriagePermitted: vi.fn(),
  useOrchestrationCommand: (command: unknown) => {
    if (command === threadEnvironment.unpin) return unpin;
    if (command === threadEnvironment.pin) return pin;
    return vi.fn();
  },
}));

function renderHook<T>(useHook: () => T) {
  let value!: T;
  function Probe() {
    value = useHook();
    return null;
  }
  renderToStaticMarkup(createElement(Probe));
  return value;
}

describe("useThreadActions unpinThread", () => {
  const target = scopeThreadRef(EnvironmentId.make("local"), ThreadId.make("thread-1"));
  const payload = { environmentId: target.environmentId, input: { threadId: target.threadId } };

  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it("unpins immediately and offers Undo that restores the pin position", async () => {
    vi.mocked(readEnvironmentScope).mockReturnValue(true);
    const success = AsyncResult.success(undefined);
    unpin.mockResolvedValueOnce(success);
    pin.mockResolvedValueOnce(success);
    const actions = renderHook(useThreadActions);
    expect(actions).not.toHaveProperty("confirmAndUnpinThread");

    const result = actions.unpinThread(target);
    expect(unpin).toHaveBeenCalledExactlyOnceWith(payload);
    await expect(result).resolves.toBe(success);
    expect(showThreadUndoNotice).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ action: "Unpinned" }),
    );
    const [notice] = vi.mocked(showThreadUndoNotice).mock.calls[0]!;
    await notice.undo();
    expect(pin).toHaveBeenCalledExactlyOnceWith({
      ...payload,
      input: { ...payload.input, orderKey: "a1" },
    });
  });

  it("rejects unauthorized targets before checking support, claiming Undo or mutating", async () => {
    vi.mocked(readEnvironmentScope).mockReturnValue(false);
    const begin = vi.spyOn(ThreadUndo, "begin");
    const result = await renderHook(useThreadActions).unpinThread(target);

    expect(readEnvironmentScope).toHaveBeenCalledWith(
      target.environmentId,
      AuthOrchestrationOperateScope,
    );
    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure") {
      expect(Cause.squash<unknown>(result.cause)).toBeInstanceOf(EnvironmentAuthorizationError);
    }
    expect(readEnvironmentServerConfigLoaded).not.toHaveBeenCalled();
    expect(begin).not.toHaveBeenCalled();
    expect(unpin).not.toHaveBeenCalled();
    expect(showThreadUndoNotice).not.toHaveBeenCalled();
  });

  it("releases the claim without offering Undo when unpin fails", async () => {
    vi.mocked(readEnvironmentScope).mockReturnValue(true);
    const failure = AsyncResult.failure(Cause.fail(new Error("unpin failed")));
    unpin.mockResolvedValueOnce(failure);
    const begin = vi.spyOn(ThreadUndo, "begin");
    await expect(renderHook(useThreadActions).unpinThread(target)).resolves.toBe(failure);
    expect(begin).toHaveBeenCalledWith("pin", scopedThreadKey(target));
    const claim = begin.mock.results[0]!;
    if (claim.type !== "return") throw claim.value;
    expect(claim.value.isCurrent()).toBe(false);
    expect(showThreadUndoNotice).not.toHaveBeenCalled();
  });
});

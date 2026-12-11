import { MessageId, ThreadId } from "@t3tools/contracts";
import { AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import type { ChatMessage } from "../../types";
import {
  applyOptimisticUserMessagesAction,
  dropOptimisticHandoff,
  emptyOptimisticUserMessages,
  loadedHandoffMessageIdsAtom,
  reconcileOptimisticUserMessages,
} from "./optimisticUserMessages";

const threadA = ThreadId.make("thread-a");
const threadB = ThreadId.make("thread-b");

function message(id: string, previewUrl?: string): ChatMessage {
  return {
    id: MessageId.make(id),
    role: "user",
    text: id,
    runId: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    streaming: false,
    ...(previewUrl
      ? {
          attachments: [
            {
              type: "image",
              id: `${id}-image`,
              name: "image.png",
              mimeType: "image/png",
              sizeBytes: 1,
              previewUrl,
            },
          ],
        }
      : {}),
  } as ChatMessage;
}

const ids = (...values: string[]) => new Set(values.map((value) => MessageId.make(value)));

describe("optimistic user messages", () => {
  it("an acknowledged message stays gone after the server drops its row", () => {
    let state = applyOptimisticUserMessagesAction(emptyOptimisticUserMessages(threadA), threadA, [
      message("m1"),
      message("m2", "blob:two"),
    ]);
    state = reconcileOptimisticUserMessages(state, threadA, ids("m1", "m2"));
    expect(state.messages).toEqual([]);
    expect(state.handoff).toEqual({ m2: ["blob:two"] });

    // A cancelled queued run or a rewind removes the server's copy again.
    state = reconcileOptimisticUserMessages(state, threadA, ids());
    expect(state.messages).toEqual([]);

    state = dropOptimisticHandoff(state, threadA, MessageId.make("m2"));
    expect(state.handoff).toEqual({});
  });

  it("releases the previous thread's messages when the thread changes", () => {
    let state = applyOptimisticUserMessagesAction(emptyOptimisticUserMessages(threadA), threadA, [
      message("a1"),
    ]);
    state = reconcileOptimisticUserMessages(state, threadB, ids());
    state = reconcileOptimisticUserMessages(state, threadA, ids());
    expect(state).toEqual(emptyOptimisticUserMessages(threadA));
  });

  it("drops a late update for a thread the view has left", () => {
    const state = reconcileOptimisticUserMessages(
      applyOptimisticUserMessagesAction(emptyOptimisticUserMessages(threadA), threadA, [
        message("a1"),
      ]),
      threadB,
      ids(),
    );
    expect(applyOptimisticUserMessagesAction(state, threadA, [message("a2")])).toBe(state);
  });

  it("limits simultaneous preview loads across handoffs before giving up blob URLs", async () => {
    const arrivals = Array.from({ length: 6 }, () => Promise.withResolvers<EventTarget>());
    let started = 0;
    vi.stubGlobal(
      "Image",
      class extends EventTarget {
        set src(url: string) {
          if (url) arrivals[started++]!.resolve(this);
        }
      },
    );
    using revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const registry = AtomRegistry.make();
    try {
      const atom = loadedHandoffMessageIdsAtom(
        JSON.stringify([
          ["first", ["a", "b", "c"], ["blob:first"]],
          ["second", ["d", "e", "f"], ["blob:second"]],
        ]),
      );
      const done = Promise.withResolvers<void>();
      registry.subscribe(atom, (ids) => {
        if (ids.length === 2) done.resolve();
      });

      const batch = await Promise.all(arrivals.slice(0, 3).map((arrival) => arrival.promise));
      expect(started).toBe(3);
      expect(revoke).not.toHaveBeenCalled();
      for (const image of batch) image.dispatchEvent(new Event("load"));
      for (const arrival of arrivals.slice(3)) {
        (await arrival.promise).dispatchEvent(new Event("load"));
      }
      await done.promise;
      expect(revoke.mock.calls.flat().toSorted()).toEqual(["blob:first", "blob:second"]);
    } finally {
      registry.dispose();
      vi.unstubAllGlobals();
    }
  });
});

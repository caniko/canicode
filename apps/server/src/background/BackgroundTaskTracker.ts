import type { BackgroundTaskSnapshot, BackgroundTaskWork } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { ServerActivity } from "./ServerActivity.ts";

const make = Effect.gen(function* () {
  const clock = yield* Clock.Clock;
  const activity = yield* ServerActivity;
  const active = new Map<
    string,
    { snapshot: BackgroundTaskSnapshot; controller: AbortController }
  >();
  const recent: BackgroundTaskSnapshot[] = [];
  const subscribers = new Set<Queue.Enqueue<readonly BackgroundTaskSnapshot[]>>();
  const list = () => {
    const rows = Array.from(active.values(), (entry) => entry.snapshot);
    rows.push(...recent);
    return rows;
  };
  const publish = () => {
    if (!subscribers.size) return;
    const rows = list();
    for (const queue of subscribers) Queue.offerUnsafe(queue, rows);
  };
  const stream = Stream.callback<readonly BackgroundTaskSnapshot[]>(
    (queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          subscribers.add(queue);
          Queue.offerUnsafe(queue, list());
        }),
        () => Effect.sync(() => subscribers.delete(queue)),
      ),
    { bufferSize: 1, strategy: "sliding" },
  );
  let closing = false;
  const drained = yield* Deferred.make<void>();
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      closing = true;
      for (const { controller } of active.values()) controller.abort();
      if (active.size) yield* Deferred.await(drained);
    }),
  );

  // Resolver flights start synchronously, before any caller can join their promise.
  const begin = (work: BackgroundTaskWork) => {
    const taskId = SecureRandom.uuidV4Unsafe();
    const controller = new AbortController();
    const entry: { snapshot: BackgroundTaskSnapshot; controller: AbortController } = {
      controller,
      snapshot: { taskId, work, status: "running", startedAtMs: clock.currentTimeMillisUnsafe() },
    };
    const release = activity?.acquire();
    active.set(taskId, entry);
    const cancel = () => {
      entry.snapshot = { ...entry.snapshot, status: "cancelling" };
      publish();
    };
    controller.signal.addEventListener("abort", cancel, { once: true });
    if (closing) controller.abort();
    else publish();
    return {
      controller,
      approvalApplied() {
        entry.snapshot = {
          ...entry.snapshot,
          work: { ...entry.snapshot.work, approvalApplied: true },
        };
        publish();
      },
      finish(
        status: "succeeded" | "cancelled" | "failed",
        problem?: BackgroundTaskWork["problem"],
      ) {
        if (!active.delete(taskId)) return;
        controller.signal.removeEventListener("abort", cancel);
        release?.();
        recent.unshift({
          ...entry.snapshot,
          status,
          finishedAtMs: clock.currentTimeMillisUnsafe(),
          work: problem ? { ...entry.snapshot.work, problem } : entry.snapshot.work,
        });
        if (recent.length > 20) recent.pop();
        publish();
        if (closing && !active.size) Deferred.doneUnsafe(drained, Effect.void);
      },
    };
  };
  const cancel = Effect.fn("BackgroundTaskTracker.cancel")(
    ({ taskId }: { readonly taskId: string }) =>
      Effect.sync(() => {
        const task = active.get(taskId);
        if (!task || task.controller.signal.aborted) return { applied: false };
        task.controller.abort();
        return { applied: true };
      }),
  );
  return { begin, stream, cancel };
});

export class BackgroundTaskTracker extends Context.Service<
  BackgroundTaskTracker,
  Effect.Success<typeof make>
>()("t3/background/BackgroundTaskTracker") {}
export const layer = Layer.effect(BackgroundTaskTracker, make);

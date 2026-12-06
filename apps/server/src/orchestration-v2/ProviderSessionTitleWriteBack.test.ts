import { expect, it } from "@effect/vitest";
import {
  EventId,
  type OrchestrationV2AppThread,
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as WriteBack from "./ProviderSessionTitleWriteBack.ts";

it.effect("writes a subsequent app title once, only to the active native session", () => {
  const calls: Array<{ readonly sessionId: string; readonly title: string }> = [];
  const threadId = ThreadId.make("title-write-back");
  const active = ProviderThreadId.make("active-omp-thread");
  const instanceId = ProviderInstanceId.make("ohmypi");
  const projections = Layer.mock(ProjectionStore.ProjectionStoreV2)({
    getThreadRecords: (() =>
      Effect.succeed({
        providerThreads: [
          { id: ProviderThreadId.make("older"), nativeThreadRef: { nativeId: "older-session" } },
          { id: active, nativeThreadRef: { nativeId: "live-session" } },
        ],
      })) as ProjectionStore.ProjectionStoreV2["Service"]["getThreadRecords"],
  });
  const instances = Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
    getInstance: (() =>
      Effect.succeed({
        acpSessionManagement: {
          renameSession: (input: (typeof calls)[number]) =>
            Effect.sync(() => {
              calls.push(input);
            }),
        },
      })) as unknown as ProviderInstanceRegistry.ProviderInstanceRegistry["Service"]["getInstance"],
  });
  return Effect.gen(function* () {
    const service = yield* WriteBack.ProviderSessionTitleWriteBack;
    const now = yield* DateTime.now;
    const thread: OrchestrationV2AppThread = {
      id: threadId,
      projectId: ProjectId.make("title-write-back-project"),
      title: "New thread",
      providerInstanceId: instanceId,
      modelSelection: { instanceId, model: "model" },
      createdBy: "user",
      creationSource: "web",
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: active,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    };
    const rename = (title: string, activeProviderThreadId: ProviderThreadId | null = active) =>
      service.handle({
        id: EventId.make(`rename:${title}`),
        threadId,
        occurredAt: now,
        type: "thread.metadata-updated",
        payload: { ...thread, title, activeProviderThreadId },
      });
    yield* rename(thread.title);
    expect(calls).toEqual([]);
    yield* rename("Review native tools");
    yield* rename("Review native tools");
    yield* rename("No active provider", null);
    expect(calls).toEqual([{ sessionId: "live-session", title: "Review native tools" }]);
  }).pipe(
    Effect.provide(
      WriteBack.layer.pipe(
        Layer.provide(
          Layer.mergeAll(Layer.mock(Orchestrator.OrchestratorV2)({}), projections, instances),
        ),
      ),
    ),
  );
});

import { EnvironmentId, PlanThreadId, ProjectId } from "@t3tools/contracts";
import * as plan from "@t3tools/shared/executionPlan";
import { afterEach, expect, it, vi } from "vite-plus/test";

import type { PlanWorkerRequest, PlanWorkerResponse } from "./types";
import { createPlanDraft } from "./usePlanDraft";

const routingContext = { catalog: [], defaults: [], rolesRevision: 1, policySnapshot: null };
const initialSource = "# Plan\n";

function setup() {
  vi.useFakeTimers();
  const requests: PlanWorkerRequest[] = [];
  let receive: (event: MessageEvent<PlanWorkerResponse>) => void;
  vi.stubGlobal(
    "Worker",
    class {
      set onmessage(handler: typeof receive) {
        receive = handler;
      }
      postMessage(request: PlanWorkerRequest) {
        requests.push(request);
      }
      terminate() {}
    },
  );
  const draft = createPlanDraft({
    environmentId: EnvironmentId.make("local"),
    projectId: ProjectId.make("project"),
    routingContext,
    initialSource,
    orientation: "LR",
  });
  const unsubscribe = draft.subscribe(vi.fn());
  function respond(request: PlanWorkerRequest) {
    const { requestId, environmentId, projectId, draftRevision, catalogGeneration } = request;
    receive(
      new MessageEvent("message", {
        data: {
          requestId,
          environmentId,
          projectId,
          draftRevision,
          catalogGeneration,
          viewModel: null,
        },
      }),
    );
  }
  return { ...draft, requests, respond, [Symbol.dispose]: unsubscribe };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("updates Markdown synchronously but only sends the last quiet revision", () => {
  using draft = setup();
  const { requests, respond, applyEdit, getSnapshot } = draft;
  applyEdit({ type: "replace-source", source: "a" });
  vi.advanceTimersByTime(100);
  applyEdit({ type: "replace-source", source: "ab" });
  respond(requests[0]!);
  expect(getSnapshot()).toMatchObject({ source: "ab", revision: 2, analyzing: true, stale: true });
  vi.advanceTimersByTime(119);
  expect(requests).toHaveLength(1);
  vi.advanceTimersByTime(1);
  expect(requests[1]).toMatchObject({ source: "ab", draftRevision: 2 });
  respond(requests[1]!);
  expect(getSnapshot()).toMatchObject({ analyzing: false, stale: false });
});

it("keeps the active job and future edits alive when the first subscriber leaves", () => {
  const draft = setup();
  const listener = vi.fn();
  using _second = { [Symbol.dispose]: draft.subscribe(listener) };
  draft[Symbol.dispose]();
  draft.respond(draft.requests[0]!);
  expect(listener).toHaveBeenCalledOnce();
  draft.resetSource("Updated");
  expect(draft.requests[1]).toMatchObject({ source: "Updated", draftRevision: 1 });
  draft.respond(draft.requests[1]!);
  expect(draft.getSnapshot()).toMatchObject({ analyzing: false, stale: false });
});

it("keeps one pending revision and ignores duplicate and mismatched responses", () => {
  using draft = setup();
  const { requests, respond, resetSource, getSnapshot } = draft;
  resetSource("first");
  resetSource("second");
  expect(requests).toHaveLength(1);
  respond(requests[0]!);
  expect(requests).toHaveLength(2);
  const current = requests[1]!;
  expect(current).toMatchObject({ source: "second", draftRevision: 2 });
  const pending = getSnapshot();
  respond(requests[0]!);
  respond({ ...current, environmentId: EnvironmentId.make("elsewhere") });
  respond({ ...current, projectId: ProjectId.make("other") });
  respond({ ...current, draftRevision: 1 });
  respond({ ...current, catalogGeneration: current.catalogGeneration + 1 });
  expect(getSnapshot()).toBe(pending);
  respond(current);
  expect(getSnapshot().analyzing).toBe(false);
});

it("invalidates an in-flight catalog and orientation without advancing the source revision", () => {
  using draft = setup();
  const { configure, requests, respond, getSnapshot } = draft;
  configure("TB", routingContext);
  const next = { ...routingContext, rolesRevision: 2 };
  configure("TB", next);
  respond(requests[0]!);
  expect(getSnapshot().analyzing).toBe(true);
  expect(requests[1]).toMatchObject({ orientation: "TB", routingContext: next, draftRevision: 0 });
  expect(requests[1]!.catalogGeneration).not.toBe(requests[0]!.catalogGeneration);
  respond(requests[1]!);
  expect(getSnapshot()).toMatchObject({ source: initialSource, revision: 0, stale: false });
});

it("patches the latest Markdown and sends a structured edit without waiting for typing", () => {
  using draft = setup();
  const { requests, respond, applyEdit, getSnapshot } = draft;
  respond(requests[0]!);
  const source = "# Plan\n## Section B — Contract\n**Thread 1: Draft**\n";
  applyEdit({ type: "replace-source", source });
  const edit = {
    type: "thread",
    id: PlanThreadId.make("T1"),
    baseRevision: 1,
    patch: { title: "Ready" },
  } as const;
  const patched = source.replace("Draft", "Ready");
  expect(applyEdit(edit)).toBe(true);
  expect(getSnapshot()).toMatchObject({ source: patched, revision: 2 });
  expect(requests[1]).toMatchObject({ source: patched, draftRevision: 2 });
  respond(requests[1]!);
  vi.advanceTimersByTime(120);
  expect(requests).toHaveLength(2);
});

it("rejects a stale inspector patch even before the next render or worker reply", () => {
  using draft = setup();
  const { applyEdit, getSnapshot } = draft;
  applyEdit({ type: "replace-source", source: "new text" });
  const accepted = applyEdit({
    type: "thread",
    id: PlanThreadId.make("T1"),
    baseRevision: 0,
    patch: { title: "old title" },
  });
  expect(accepted).toBe(false);
  expect(getSnapshot()).toMatchObject({ source: "new text", revision: 1 });
});

it("releases malformed jobs and reuses the parsed graph for orientation-only layout", async () => {
  using draft = setup();
  const replies: PlanWorkerResponse[] = [];
  const scope = {
    postMessage: (response: PlanWorkerResponse) => replies.push(response),
  };
  vi.stubGlobal("self", scope);
  // The worker installs its handler on self at module load, after the test port exists.
  await import("./plan.worker");
  const job = draft.requests[0]!;
  using parse = vi.spyOn(plan, "parsePlanDocument");
  parse.mockImplementationOnce(() => {
    throw new SyntaxError("Incomplete Markdown");
  });
  self.onmessage?.(new MessageEvent("message", { data: job }));
  expect(replies[0]).toMatchObject({ requestId: job.requestId, viewModel: null });
  const id = PlanThreadId.make("T1");
  const source = "# Plan\n## Section B — Contract\n**Thread 1: Ready**\n";
  const valid = { ...job, source, draftRevision: 1, requestId: 2 };
  self.onmessage?.(new MessageEvent("message", { data: valid }));
  self.onmessage?.(
    new MessageEvent("message", { data: { ...valid, requestId: 3, orientation: "TB" } }),
  );
  const horizontal = replies[1]?.viewModel;
  const vertical = replies[2]?.viewModel;
  expect(horizontal?.layout.cards[0]?.id).toBe(id);
  expect(vertical?.layout.cards[0]?.id).toBe(id);
  expect(vertical?.layout.bounds).not.toEqual(horizontal?.layout.bounds);
  expect(parse).toHaveBeenCalledTimes(2);
});

import * as NodeServices from "@effect/platform-node/NodeServices";
import { parseOmpTaskResults } from "@t3tools/provider-ohmypi/server";
import { extractOmpSubagentUpdate } from "@t3tools/provider-ohmypi/testing";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { makeOmpAsyncBatchReconciler, withOmpAsyncBatchSpawner } from "./OmpAsyncBatch.ts";
import { OMP_ASYNC_BATCH_FRAMES } from "./OmpAsyncBatchFrames.fixture.ts";

const launch = (toolCallId: string, count = 2) => ({
  sessionUpdate: "tool_call",
  toolCallId,
  status: "pending",
  rawInput: { tasks: Array.from({ length: count }, (_, index) => ({ task: `Task ${index}` })) },
});
const update = (
  toolCallId: string,
  status: string,
  details?: Record<string, unknown>,
  content?: string,
) => ({
  sessionUpdate: "tool_call_update",
  toolCallId,
  status,
  rawOutput: { details, content: content === undefined ? [] : [{ type: "text", text: content }] },
});
const running = (jobId: string) => ({ async: { state: "running", jobId } });
const result = (id: string, status = "completed") =>
  `<task-result status="${status}" agent="worker" id="${id}"><output>Result from ${id}</output></task-result>`;
const wait = (text: string, jobId?: string) => ({
  ...update("wait", "completed", { jobId }, text),
  name: "wait",
});
const settled = (update: {
  readonly rawOutput: { readonly content: ReadonlyArray<{ text: string }> };
}) => parseOmpTaskResults(update.rawOutput.content.map((block) => block.text).join("\n"));
const extract = ({
  toolCallId,
  status,
  rawInput,
  rawOutput,
  name,
  toolName,
  _meta,
}: Record<string, unknown>) =>
  extractOmpSubagentUpdate({
    toolCallId: toolCallId as string,
    status:
      status === "failed" || status === "completed" || status === "pending" ? status : "inProgress",
    data: { rawInput, rawOutput, name, toolName, meta: _meta },
  });

describe("OMP async batches", () => {
  it("preserves the captured per-member stop and completion without dropping the running sibling", () => {
    const batches = makeOmpAsyncBatchReconciler();
    const transitions = OMP_ASYNC_BATCH_FRAMES.map(
      (frame) => batches.reconcile("root", frame).replacement,
    );
    expect(transitions.at(-2)).toMatchObject({
      toolCallId: OMP_ASYNC_BATCH_FRAMES[0].toolCallId,
      status: "in_progress",
      rawOutput: {
        details: {
          progress: [
            { id: "SleepA", status: "running" },
            { id: "SleepB", status: "completed" },
          ],
        },
      },
    });
    expect(transitions.at(-1)).toMatchObject({
      status: "failed",
      rawOutput: {
        details: {
          progress: [
            { id: "SleepA", status: "aborted" },
            { id: "SleepB", status: "completed" },
          ],
        },
      },
    });
    expect(batches.interrupt()).toEqual([]);
  });

  it("projects pending children on the captured launch and first progress frame", () => {
    const batches = makeOmpAsyncBatchReconciler();
    const [launch, ...progress] = OMP_ASYNC_BATCH_FRAMES.slice(0, 2).map((frame) =>
      extract(batches.reconcile("root", frame).replacement ?? frame),
    );
    expect(launch?.status).toBe("pending");
    for (const projected of [launch, ...progress]) {
      expect(projected?.children?.map(({ status }) => status)).toEqual(["pending", "pending"]);
    }
  });

  it.each([false, true])(
    "corrects a provisional completion after the entire captured SleepA/SleepB batch (inline result: %s)",
    (inline) => {
      const batches = makeOmpAsyncBatchReconciler();
      const projected = OMP_ASYNC_BATCH_FRAMES.map((frame, index) => {
        const input =
          inline &&
          index === OMP_ASYNC_BATCH_FRAMES.length - 1 &&
          frame.sessionUpdate === "tool_call_update"
            ? {
                ...frame,
                rawOutput: {
                  ...frame.rawOutput,
                  details: {
                    ...frame.rawOutput.details,
                    results: [{ id: "SleepA", index: 0, aborted: true, output: "Inline stop" }],
                  },
                },
              }
            : frame;
        return extract(batches.reconcile("root", input).replacement ?? input);
      });
      expect(projected.at(-1)?.children?.map(({ status }) => status)).toEqual([
        "cancelled",
        "completed",
      ]);

      const report = result("SleepA", "merge failed") + result("SleepB", "merge failed");
      const [frame] = batches.reconcile("root", wait(report)).settlements;
      expect(extract(frame!.params.update)?.children).toMatchObject([
        { status: "cancelled", result: inline ? "Inline stop" : "Result from SleepA" },
        { status: "failed", result: "Result from SleepB" },
      ]);
      expect(batches.interrupt()).toEqual([]);
    },
  );

  it("keeps the most recent 128 completed calls per session until teardown", () => {
    const batches = makeOmpAsyncBatchReconciler();
    const launchFrame = launch("call", 1);
    batches.reconcile("root", launchFrame);
    batches.reconcile("root", update("call", "in_progress", running("job")));
    expect(batches.reconcile("root", wait(result("job"))).settlements).toHaveLength(1);
    const roster = {
      ...update("call", "completed", { results: [{ index: 0, id: "native-id", output: "Done" }] }),
      rawInput: launchFrame.rawInput,
    };
    // The first roster correlates the alias-only settlement and releases the tracked batch.
    batches.reconcile("root", roster);
    const otherRoster = (index: number) => ({ ...roster, toolCallId: `other-${index}` });
    for (let index = 0; index < 128; index++) batches.reconcile("other", otherRoster(index));
    expect(extract(batches.reconcile("root", roster).replacement!)?.updateOnly).toBe(true);

    batches.reconcile("other", otherRoster(128));
    expect(
      extract(batches.reconcile("other", otherRoster(0)).replacement!)?.updateOnly,
    ).toBeUndefined();
    expect(extract(batches.reconcile("other", otherRoster(128)).replacement!)?.updateOnly).toBe(
      true,
    );
    expect(extract(batches.reconcile("root", roster).replacement!)?.updateOnly).toBe(true);
    expect(extract(batches.reconcile("other", roster).replacement!)?.updateOnly).toBeUndefined();
    expect(batches.interrupt()).toEqual([]);
    expect(extract(batches.reconcile("root", roster).replacement!)?.updateOnly).toBeUndefined();
  });

  it.each([
    ["failed", "failed (exit 2)", "failed"],
    ["aborted", "cancelled", "cancelled"],
  ])("keeps wait's first result text after %s progress", (progress, report, status) => {
    const batches = makeOmpAsyncBatchReconciler();
    batches.reconcile("root", launch("call", 1));
    batches.reconcile(
      "root",
      update("call", "in_progress", {
        ...running("job"),
        progress: [{ id: "child", status: progress }],
      }),
    );
    batches.reconcile("root", update("call", "completed"));
    const [frame] = batches.reconcile("root", wait(result("child", report))).settlements;
    expect(extract(frame!.params.update)?.children?.[0]).toMatchObject({
      status,
      result: "Result from child",
    });
    expect(batches.reconcile("root", wait(result("child"))).settlements).toEqual([]);
  });

  it.each(["in_progress", "completed"])(
    "defers an unindexed %s result with two unbound children until its ID is known",
    (status) => {
      const batches = makeOmpAsyncBatchReconciler();
      batches.reconcile("root", launch("call"));
      const { replacement } = batches.reconcile(
        "root",
        update("call", status, { results: [{ id: "b", output: "Result from b" }] }),
      );
      expect(replacement).toMatchObject({ rawOutput: { details: { results: [] } } });

      const { replacement: correlated } = batches.reconcile(
        "root",
        update("call", "in_progress", { progress: [{ id: "b", index: 1 }] }),
      );
      expect(
        extract(correlated!)?.children?.map(({ nativeTaskId, result }) => [nativeTaskId, result]),
      ).toEqual([["call:batch:1", "Result from b"]]);
    },
  );

  it("projects only the indexed child corrected after batch removal", () => {
    const batches = makeOmpAsyncBatchReconciler();
    const { rawInput } = launch("call");
    const done = batches.reconcile("root", {
      ...update("call", "completed", {
        results: [
          { id: "a", output: "Result from a" },
          { id: "b", output: "Result from b" },
        ],
      }),
      rawInput,
    });
    expect(extract(done.replacement!)?.children?.map(({ status }) => status)).toEqual([
      "completed",
      "completed",
    ]);

    const { replacement } = batches.reconcile(
      "root",
      update("call", "completed", { results: [{ id: "b", index: 1, output: "Corrected b" }] }),
    );
    const correction = extract({ rawInput, ...replacement });
    expect(correction?.updateOnly).toBe(true);
    expect(correction?.children).toMatchObject([
      { nativeTaskId: "call:batch:1", status: "completed", result: "Corrected b" },
    ]);
  });

  it.each([
    { description: "progress alone", results: [] },
    {
      description: "progress with another unindexed result",
      results: [{ id: "unknown", output: "Unattributed correction" }],
    },
  ])("replays only the identified correction after batch removal: $description", ({ results }) => {
    const batches = makeOmpAsyncBatchReconciler();
    batches.reconcile("root", launch("call"));
    const done = batches.reconcile(
      "root",
      update("call", "completed", {
        results: [
          { id: "a", output: "Result from A" },
          { id: "b", output: "Result from B" },
        ],
      }),
    );
    expect(extract(done.replacement!)?.children?.map(({ result }) => result)).toEqual([
      "Result from A",
      "Result from B",
    ]);

    const correction = batches.reconcile(
      "root",
      update("call", "completed", { results: [{ id: "b", output: "Corrected B" }] }),
    );
    expect(extract(correction.replacement!)?.children).toEqual([]);

    const identified = batches.reconcile(
      "root",
      update("call", "completed", { progress: [{ id: "b", index: 1 }], results }),
    );
    const projected = extract(identified.replacement!);
    expect(projected?.updateOnly).toBe(true);
    expect(projected?.children).toMatchObject([
      { nativeTaskId: "call:batch:1", status: "completed", result: "Corrected B" },
    ]);
  });

  it("defers a sparse explicit result until its ID is bound to the correct member", () => {
    const batches = makeOmpAsyncBatchReconciler();
    batches.reconcile("root", launch("call"));
    batches.reconcile(
      "root",
      update("call", "in_progress", { ...running("job"), progress: [{ id: "a" }] }),
    );
    const { replacement } = batches.reconcile(
      "root",
      update("call", "in_progress", {
        results: [{ id: "b", exitCode: 0, output: "Result from b" }],
      }),
    );
    expect(extract(replacement!)?.children?.map(({ result }) => result)).toEqual([null]);
    const [settlement] = batches.reconcile("root", wait(result("a"))).settlements;
    expect(extract(settlement!.params.update)?.children?.[0]).toMatchObject({
      status: "completed",
      result: "Result from a",
    });
    const { replacement: correlated } = batches.reconcile(
      "root",
      update("call", "in_progress", { progress: [{ id: "b", index: 1 }] }),
    );
    expect(extract(correlated!)?.children?.map(({ result }) => result)).toEqual([
      "Result from a",
      "Result from b",
    ]);
  });

  it("attaches a native transcript ID after an alias-only wait without reopening the batch", () => {
    const batches = makeOmpAsyncBatchReconciler();
    batches.reconcile("root", launch("call", 1));
    batches.reconcile("root", update("call", "in_progress", running("job")));
    const [settlement] = batches.reconcile("root", wait(result("job"))).settlements;
    expect(extract(settlement!.params.update)?.children?.[0]).toMatchObject({
      status: "completed",
      result: "Result from job",
    });
    expect(extract(settlement!.params.update)?.children?.[0]?.transcriptAgentIds).toBeUndefined();

    const { replacement } = batches.reconcile(
      "root",
      update("call", "in_progress", {
        ...running("job"),
        progress: [{ id: "native-id", status: "running" }],
      }),
    );
    expect(extract(replacement!)?.children?.[0]).toMatchObject({
      status: "completed",
      result: "Result from job",
      transcriptAgentIds: ["native-id"],
    });
    expect(batches.interrupt()).toEqual([]);
  });

  it("does not interpret update_plan arguments as a subagent batch", () => {
    const batches = makeOmpAsyncBatchReconciler();
    const announced = {
      ...launch("plan", 1),
      name: "update_plan",
      rawInput: { tasks: [{ task: "Check docs" }] },
    };
    expect(extract(announced)).toBeUndefined();
    batches.reconcile("root", announced);
    const progress = update("plan", "in_progress", running("not-a-job"));
    const { replacement } = batches.reconcile("root", progress);
    expect(replacement).toEqual({ ...progress, name: "update_plan" });
    expect(extract(replacement!)).toBeUndefined();
    const done = { ...update("plan", "completed"), rawInput: announced.rawInput };
    expect(extract(batches.reconcile("root", done).replacement ?? done)).toBeUndefined();
    expect(batches.interrupt()).toEqual([]);
  });

  it("keeps stable indices and excludes inline settlements when wait completes a mixed batch", () => {
    const batches = makeOmpAsyncBatchReconciler();
    batches.reconcile("root", launch("call"));
    batches.reconcile(
      "root",
      update("call", "in_progress", {
        ...running("job"),
        progress: [
          { id: "inline", index: 0 },
          { id: "later", index: 1 },
        ],
      }),
    );
    const { replacement } = batches.reconcile(
      "root",
      update("call", "completed", {
        ...running("job"),
        progress: [{ id: "later", index: 1, status: "completed" }],
        results: [{ id: "inline", output: "Inline reply" }],
      }),
    );
    expect(extract(replacement!)?.children?.map((child) => child.status)).toEqual([
      "completed",
      "running",
    ]);
    expect(batches.reconcile("root", wait(result("inline", "merge failed"))).settlements).toEqual(
      [],
    );
    const { settlements } = batches.reconcile("root", wait(result("later", "merge failed")));
    expect(settlements).toHaveLength(1);
    const frame = settlements[0]!.params.update;
    expect(frame).toMatchObject({
      toolCallId: "call",
      status: "completed",
      rawOutput: {
        details: {
          progress: [
            { id: "inline", index: 0 },
            { id: "later", index: 1 },
          ],
          results: [{ id: "inline", index: 0, output: "Inline reply" }],
        },
      },
    });
    expect(settled(frame)).toEqual([
      { id: "later", agent: "worker", status: "failed", result: "Result from later" },
    ]);
    expect(extract(frame)?.children?.map((child) => child.status)).toEqual(["completed", "failed"]);
    expect(batches.reconcile("root", wait(result("later"))).settlements).toEqual([]);
    expect(batches.interrupt()).toEqual([]);
  });

  it("accepts a wait explicitly scoped to a captured non-first job", () => {
    const batches = makeOmpAsyncBatchReconciler();
    for (const frame of OMP_ASYNC_BATCH_FRAMES.slice(0, 5)) batches.reconcile("root", frame);
    expect(batches.reconcile("root", wait(result("SleepB"), "unrelated")).settlements).toEqual([]);
    const [frame] = batches.reconcile("root", wait(result("SleepB"), "SleepB")).settlements;
    expect(extract(frame!.params.update)?.children?.[1]?.status).toBe("completed");
    expect(extract(frame!.params.update)?.children?.[0]?.status).not.toBe("completed");
  });

  it("keeps the job alias for matching without ever using it for transcripts", () => {
    const batches = makeOmpAsyncBatchReconciler();
    batches.reconcile("root", launch("call", 1));
    const { replacement: ack } = batches.reconcile(
      "root",
      update("call", "in_progress", running("job")),
    );
    expect(extract(ack!)?.children?.[0]?.transcriptAgentIds).toBeUndefined();
    const { replacement } = batches.reconcile(
      "root",
      update("call", "in_progress", {
        ...running("job"),
        progress: [{ id: "native-id", status: "running" }],
      }),
    );
    expect(extract(replacement!)?.children?.[0]?.transcriptAgentIds).toEqual(["native-id"]);
    const [frame] = batches.reconcile("root", wait(result("job"))).settlements;
    expect(extract(frame!.params.update)?.children?.[0]).toMatchObject({
      status: "completed",
      result: "Result from job",
      transcriptAgentIds: ["native-id"],
    });
  });

  it("keeps a terminal alias-only child available for a wait in the next run", () => {
    const batches = makeOmpAsyncBatchReconciler();
    batches.reconcile("root", launch("call", 1));
    batches.reconcile("root", update("call", "in_progress", running("job")));
    const { replacement } = batches.reconcile("root", update("call", "completed"));
    const [child] = extract(replacement!)?.children ?? [];
    expect(child).toMatchObject({ status: "interrupted", awaitingReconciliation: true });
    expect(child?.transcriptAgentIds).toBeUndefined();

    const [frame] = batches.reconcile("root", wait(result("job"))).settlements;
    expect(extract(frame!.params.update)?.children?.[0]).toMatchObject({
      nativeTaskId: child?.nativeTaskId,
      status: "completed",
      result: "Result from job",
    });
  });

  it("uses the job ID as a fallback and isolates reused member IDs by session and tool call", () => {
    const batches = makeOmpAsyncBatchReconciler();
    for (const [session, call, job, id] of [
      ["root", "a", "job-a", "shared"],
      ["root", "b", "job-b", "shared"],
      ["root", "fallback", "job-only", undefined],
      ["other", "a", "job-a", "shared"],
    ] as const) {
      batches.reconcile(session, launch(call, 1));
      batches.reconcile(
        session,
        update(call, "completed", { ...running(job), progress: [{ id }] }),
      );
    }
    expect(batches.reconcile("root", wait(result("shared"))).settlements).toEqual([]);
    expect(
      batches.reconcile("root", wait(result("shared"), "job-b")).settlements[0]?.params.update
        .toolCallId,
    ).toBe("b");
    expect(
      batches.reconcile("root", {
        sessionUpdate: "async-result",
        content: result("job-only"),
      }).settlements[0]?.params.update.toolCallId,
    ).toBe("fallback");
    expect(
      batches.interrupt().map(({ params }) => [params.sessionId, params.update.toolCallId]),
    ).toEqual([
      ["root", "a"],
      ["other", "a"],
    ]);
  });

  it.each([
    ["failed (exit 2)", "failed"],
    ["merge failed", "failed"],
    ["error", "failed"],
    ["cancelled", "interrupted"],
    ["stopped", "interrupted"],
  ])("maps a standalone %s result to %s", (native, expected) => {
    const batches = makeOmpAsyncBatchReconciler();
    batches.reconcile("root", launch("origin", 1));
    batches.reconcile("root", update("origin", "completed", running("job")));
    const { settlements } = batches.reconcile("root", wait(result("job", native)));
    expect(settled(settlements[0]!.params.update)[0]?.status).toBe(expected);
  });

  it.each(["failed", "completed"])(
    "releases unresolved members on a %s terminal without results",
    (status) => {
      const batches = makeOmpAsyncBatchReconciler();
      batches.reconcile("root", launch("call"));
      batches.reconcile(
        "root",
        update("call", "in_progress", { ...running("job"), progress: [{ id: "a" }, { id: "b" }] }),
      );
      expect(batches.reconcile("root", update("call", status)).replacement).toMatchObject({
        status,
        rawOutput: {
          details: {
            progress: [
              { id: "a", index: 0 },
              { id: "b", index: 1 },
            ],
          },
        },
      });
      expect(batches.interrupt()).toEqual([]);
    },
  );

  it("keeps a partially settled batch open, then interrupts outstanding calls on teardown", () => {
    const batches = makeOmpAsyncBatchReconciler();
    batches.reconcile("root", launch("call"));
    batches.reconcile(
      "root",
      update("call", "completed", {
        ...running("job"),
        progress: [{ id: "first" }, { id: "last" }],
      }),
    );
    const report = batches.reconcile("root", wait(result("first"))).settlements[0]!.params.update;
    expect(report.status).toBe("in_progress");
    const interrupted = batches.interrupt()[0]!.params.update;
    expect(interrupted.status).toBe("completed");
    expect(settled(interrupted).map(({ id }) => id)).toEqual(["first"]);
    expect(batches.interrupt()).toEqual([]);
  });

  it("does not interpret a named non-wait tool's printed task-result as a settlement", () => {
    const batches = makeOmpAsyncBatchReconciler();
    batches.reconcile("root", launch("call", 1));
    batches.reconcile("root", update("call", "completed", running("job")));
    batches.reconcile("root", { sessionUpdate: "tool_call", toolCallId: "shell", name: "bash" });
    expect(
      batches.reconcile("root", update("shell", "completed", undefined, result("job"))).settlements,
    ).toEqual([]);
    expect(batches.reconcile("root", wait(result("job"))).settlements).toHaveLength(1);
  });

  it.live("hydrates ACP stdout before delivering a standalone result to the adapter", () =>
    Effect.gen(function* () {
      const spawner = withOmpAsyncBatchSpawner(yield* ChildProcessSpawner.ChildProcessSpawner);
      const frames = [
        launch("launch", 1),
        update("launch", "completed", running("job")),
        wait(result("job")),
      ].map((frame) =>
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: "root", update: frame },
        }),
      );
      const child = yield* spawner.spawn(
        ChildProcess.make(process.execPath, [
          "-e",
          "process.stdout.write(process.argv[2])",
          "acp",
          `${frames.join("\n")}\n`,
        ]),
      );
      const lines = yield* child.stdout.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.runCollect,
      );
      expect(lines).toHaveLength(4);
      expect(JSON.parse(lines[2]!)).toMatchObject({
        params: { sessionId: "root", update: { status: "completed", toolCallId: "launch" } },
      });
      expect(lines[3]).toBe(frames[2]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

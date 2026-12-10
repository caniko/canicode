import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  extractOmpPlanApprovalElicitation,
  extractOmpProposedPlanMarkdown,
  extractOmpSubagentUpdate,
  makeOmpSubagentStopper,
  makeOmpSessionMetadataReader,
  makeOmpSubagentTranscriptReader,
  ompPromptFailure,
  registerOmpAcpExtensions,
} from "./acp.ts";
import { ompSubagentStopMarkerName } from "./stopExtension.ts";

describe("omp ACP prompt failure", () => {
  it("uses the provider's specific details instead of the JSON-RPC wrapper message", () => {
    const cause = EffectAcpErrors.AcpRequestError.fromProtocolError(
      { code: -32603, message: "Internal error", data: { details: "Cost cap reached: $10" } },
      { method: "session/prompt" },
    );
    expect(ompPromptFailure(cause)).toMatchObject({
      message: "Cost cap reached: $10",
      code: "-32603",
    });
  });

  it("preserves a specific top-level error message", () => {
    const cause = EffectAcpErrors.AcpRequestError.internalError("Model unavailable", {
      details: "debug context",
    });
    expect(ompPromptFailure(cause).message).toBe("Model unavailable");
  });
});

const approvalSchema = {
  type: "object",
  properties: { value: { type: "string", enum: ["Approve and execute", "Refine plan"] } },
  required: ["value"],
};

describe("omp plan extraction", () => {
  it("reads the plan from local plan writes and later plan edits", () => {
    expect(
      extractOmpProposedPlanMarkdown({
        toolCallId: "1",
        data: { rawInput: { path: "local://x-plan.md", content: "# Plan" } },
      }),
    ).toBe("# Plan");
    expect(
      extractOmpProposedPlanMarkdown({
        toolCallId: "2",
        data: { rawOutput: { details: { resolvedPath: "/tmp/x-plan.md", newText: "# Plan 2" } } },
      }),
    ).toBe("# Plan 2");
    expect(
      extractOmpProposedPlanMarkdown({
        toolCallId: "3",
        data: { rawInput: { path: "src/index.ts", content: "code" } },
      }),
    ).toBeUndefined();
    expect(
      extractOmpProposedPlanMarkdown({
        toolCallId: "4",
        data: { rawOutput: { details: { path: "src/index.ts", newText: "code" } } },
      }),
    ).toBeUndefined();
  });
});

describe("omp plan approval elicitation", () => {
  const request = (message: string, requestedSchema: unknown = approvalSchema) =>
    ({ mode: "form", sessionId: "s", message, requestedSchema }) as never;

  it("matches the approval form and returns the excerpt without the truncation marker", () => {
    expect(
      extractOmpPlanApprovalElicitation(
        request('Approve plan "Demo" and start implementation?\n# Demo\n- one\n…'),
      ),
    ).toEqual({ excerptMarkdown: "# Demo\n- one" });
  });

  it("ignores other forms", () => {
    expect(extractOmpPlanApprovalElicitation(request("Approve this request?"))).toBeUndefined();
    expect(
      extractOmpPlanApprovalElicitation(
        request('Approve plan "Demo" and start implementation?\nx', {
          type: "object",
          properties: { value: { type: "string", enum: ["Yes", "No"] } },
        }),
      ),
    ).toBeUndefined();
  });
});

describe("omp subagent extraction", () => {
  const tool = (rawInput: unknown, rest: Record<string, unknown> = {}, status = "in_progress") =>
    ({ toolCallId: "t1", status, data: { rawInput, ...rest } }) as never;

  it("treats a running single task as a running subagent", () => {
    expect(
      extractOmpSubagentUpdate(
        tool({ task: "do it", solutionSpace: "one fix", name: "Fixer", agent: "task" }),
      ),
    ).toEqual({
      nativeTaskId: "t1",
      childSessionId: null,
      prompt: "do it",
      title: "Fixer",
      model: null,
      status: "running",
      result: null,
      progress: null,
      reasoningEffort: null,
    });
  });

  it("splits a batch into one child per task with per-child results", () => {
    const update = extractOmpSubagentUpdate(
      tool(
        { tasks: [{ task: "x", name: "Alpha" }, { task: "y" }] },
        {
          rawOutput: {
            details: {
              results: [
                { index: 0, id: "a0", agent: "a", output: "one", exitCode: 0 },
                { index: 1, id: "a1", agent: "b", error: "boom", exitCode: 1 },
              ],
            },
          },
        },
        "completed",
      ),
    );
    expect(update).toMatchObject({
      nativeTaskId: "t1",
      status: "failed",
      prompt: "1. x\n2. y",
      title: "2 agents",
    });
    expect(update?.children).toMatchObject([
      {
        nativeTaskId: "t1:batch:0",
        prompt: "x",
        title: "Alpha",
        status: "completed",
        result: "one",
        transcriptAgentIds: ["a0"],
      },
      {
        nativeTaskId: "t1:batch:1",
        prompt: "y",
        title: "b",
        status: "failed",
        result: "boom",
        transcriptAgentIds: ["a1"],
      },
    ]);
  });

  it("keeps child keys stable before and after progress arrives", () => {
    const input = { tasks: [{ task: "x" }, { task: "y" }] };
    const before = extractOmpSubagentUpdate(tool(input));
    const after = extractOmpSubagentUpdate(
      tool(input, {
        rawOutput: {
          details: {
            progress: [
              { index: 1, id: "a1", status: "running", description: "Second" },
              { index: 0, id: "a0", status: "pending", description: "First" },
            ],
          },
        },
      }),
    );
    expect(before?.children?.map((child) => child.nativeTaskId)).toEqual([
      "t1:batch:0",
      "t1:batch:1",
    ]);
    expect(before?.children?.map((child) => child.status)).toEqual(["running", "running"]);
    expect(after?.children?.map((child) => child.nativeTaskId)).toEqual([
      "t1:batch:0",
      "t1:batch:1",
    ]);
    expect(after?.children).toMatchObject([
      { title: "First", status: "pending", transcriptAgentIds: ["a0"] },
      { title: "Second", status: "running", transcriptAgentIds: ["a1"] },
    ]);
  });

  it("does not project an unindexed sparse result until progress identifies its child", () => {
    const input = { tasks: [{ task: "a" }, { task: "b" }] };
    const project = (progress: ReadonlyArray<object>) =>
      extractOmpSubagentUpdate(
        tool(input, {
          meta: { "t3:subagentUpdateOnly": true },
          rawOutput: { details: { progress, results: [{ id: "b", output: "Result from b" }] } },
        }),
      );
    expect(project([])?.children).toEqual([]);
    expect(
      project([{ id: "b", index: 1 }])?.children?.map(({ nativeTaskId, status, result }) => [
        nativeTaskId,
        status,
        result,
      ]),
    ).toEqual([["t1:batch:1", "completed", "Result from b"]]);
  });

  it("does not interrupt an unreported sibling in an indexed terminal correction", () => {
    const correction = extractOmpSubagentUpdate(
      tool(
        { tasks: [{ task: "a" }, { task: "b" }] },
        {
          meta: { "t3:subagentUpdateOnly": true },
          rawOutput: { details: { results: [{ id: "b", index: 1, output: "Corrected b" }] } },
        },
        "completed",
      ),
    );
    expect(correction?.updateOnly).toBe(true);
    expect(correction?.children).toMatchObject([
      { nativeTaskId: "t1:batch:1", status: "completed", result: "Corrected b" },
    ]);
  });

  it("reports each running agent's current tool, model, thinking level and usage", () => {
    const update = extractOmpSubagentUpdate(
      tool(
        { tasks: [{ task: "x" }, { task: "y" }] },
        {
          rawOutput: {
            details: {
              progress: [
                {
                  index: 0,
                  status: "completed",
                  resolvedModel: "anthropic/done",
                  tokens: 1_000,
                  cost: 0.25,
                  contextTokens: 90_000,
                  contextWindow: 200_000,
                },
                {
                  index: 1,
                  status: "running",
                  currentTool: "bash",
                  currentToolArgs: "vp test run",
                  lastIntent: "Running tests",
                  resolvedModel: "anthropic/claude-sonnet-4-5:high",
                  resolvedThinkingLevel: "high",
                  tokens: 500,
                  toolCount: 2,
                },
              ],
            },
          },
        },
      ),
    );
    expect(update?.status).toBe("running");
    expect(update?.children).toMatchObject([
      {
        status: "completed",
        model: "anthropic/done",
        progress: null,
        usage: { tokens: 1_000, costUsd: 0.25, contextTokens: 90_000, contextWindow: 200_000 },
      },
      {
        status: "running",
        model: "anthropic/claude-sonnet-4-5",
        reasoningEffort: "high",
        progress: "bash: vp test run",
        usage: { tokens: 500, toolCount: 2 },
      },
    ]);
  });

  it("applies a failed tool call to unfinished children only", () => {
    const update = extractOmpSubagentUpdate(
      tool(
        { tasks: [{ task: "x" }, { task: "y" }] },
        { rawOutput: { details: { results: [{ index: 0, output: "ok", exitCode: 0 }] } } },
        "failed",
      ),
    );
    expect(update?.children?.map((child) => child.status)).toEqual(["completed", "failed"]);
  });

  it("keeps async batch children live until their own progress settles (captured omp frames)", () => {
    const input = {
      tasks: [
        { task: "a", name: "SleepA" },
        { task: "b", name: "SleepB" },
      ],
    };
    const extract = (status: string, asyncState: string, progress: ReadonlyArray<string>) => {
      const update = extractOmpSubagentUpdate(
        tool(
          input,
          {
            rawOutput: {
              details: {
                results: [],
                progress: progress.map((entry, index) => ({
                  index,
                  id: `Sleep${index}`,
                  status: entry,
                })),
                async: { state: asyncState, jobId: "SleepA", type: "task" },
              },
            },
          },
          status,
        ),
      );
      return { status: update?.status, children: update?.children?.map((child) => child.status) };
    };
    // The task call returns at once: tool `completed`, async `running`, nothing started yet.
    expect(extract("completed", "running", ["pending", "pending"])).toEqual({
      status: "running",
      children: ["pending", "pending"],
    });
    // One agent stopped, its sibling still running: only the stopped child is terminal.
    expect(extract("in_progress", "running", ["aborted", "running"])).toEqual({
      status: "running",
      children: ["cancelled", "running"],
    });
    // The sibling settles; omp reports the whole async job failed because one agent was aborted.
    expect(extract("failed", "failed", ["aborted", "completed"])).toEqual({
      status: "cancelled",
      children: ["cancelled", "completed"],
    });
  });

  it("settles inline results by member ID without clearing their background siblings", () => {
    const input = {
      tasks: [{ task: "inline" }, { task: "background" }, { task: "detached" }],
    };
    const progress = ["inline", "background", "detached"].map((id, index) => ({
      id,
      index,
      status: "running",
    }));
    const frame = (state: string, content: ReadonlyArray<object> = []) =>
      tool(
        input,
        {
          rawOutput: {
            content,
            details: { progress, results: [{ id: "inline", exitCode: 0 }], async: { state } },
          },
        },
        "completed",
      );
    expect(
      extractOmpSubagentUpdate(frame("running"))?.children?.map((child) => child.status),
    ).toEqual(["completed", "running", "running"]);
    const settled = extractOmpSubagentUpdate(
      frame("completed", [
        {
          type: "text",
          text: '<task-result status="failed (exit 2)" agent="worker" id="background"><output>failed</output></task-result>',
        },
      ]),
    );
    expect(
      settled?.children?.map(({ nativeTaskId, status, result }) => [nativeTaskId, status, result]),
    ).toEqual([
      ["t1:batch:0", "completed", null],
      ["t1:batch:1", "failed", "failed"],
      ["t1:batch:2", "interrupted", null],
    ]);
  });

  it("reports single-task usage only when the agent reports it", () => {
    expect(
      extractOmpSubagentUpdate(
        tool(
          { task: "x", solutionSpace: "s" },
          { rawOutput: { details: { progress: [{ status: "running" }] } } },
        ),
      )?.usage,
    ).toBeUndefined();
  });

  it("falls back from current tool to intent to latest output and omits unreported effort", () => {
    const running = (agent: object) =>
      extractOmpSubagentUpdate(
        tool(
          { task: "x", solutionSpace: "s" },
          { rawOutput: { details: { progress: [{ status: "running", ...agent }] } } },
        ),
      );
    expect(running({ lastIntent: "Reading files", recentOutput: ["a"] })?.progress).toBe(
      "Reading files",
    );
    expect(running({ recentOutput: ["newest", "older"] })).toMatchObject({
      progress: "newest",
      reasoningEffort: null,
    });
  });

  it("drops progress once the task finishes", () => {
    const update = extractOmpSubagentUpdate(
      tool(
        { task: "x", solutionSpace: "s" },
        {
          rawOutput: {
            details: {
              progress: [{ status: "running", currentTool: "bash" }],
              results: [{ output: "done", exitCode: 0, resolvedThinkingLevel: "low" }],
            },
          },
        },
        "completed",
      ),
    );
    expect(update).toMatchObject({ progress: null, result: "done", reasoningEffort: "low" });
  });

  it("maps aborted results to cancelled and nonzero exits to failed", () => {
    const output = (result: object) => ({ rawOutput: { details: { results: [result] } } });
    const input = { task: "x", solutionSpace: "s" };
    expect(
      extractOmpSubagentUpdate(tool(input, output({ aborted: true, exitCode: 1 }), "completed"))
        ?.status,
    ).toBe("cancelled");
    expect(
      extractOmpSubagentUpdate(tool(input, output({ exitCode: 1, output: "bad" }), "completed"))
        ?.status,
    ).toBe("failed");
  });

  it("settles async batch children from the progress of the post-return frames", () => {
    const input = {
      tasks: ["a", "b", "c"].map((id) => ({ id, task: `do ${id}`, description: id })),
    };
    const frame = (statuses: ReadonlyArray<string>, asyncState: string, status: string) =>
      tool(
        input,
        {
          rawOutput: {
            details: {
              results: [],
              progress: statuses.map((entry, index) => ({
                id: ["StopMe", "KeepB", "KeepC"][index],
                index,
                status: entry,
              })),
              async: { state: asyncState, jobId: "StopMe" },
            },
          },
        },
        status,
      );
    const statusesOf = (
      update: { readonly children?: ReadonlyArray<{ readonly status: string }> } | undefined,
    ) => update?.children?.map((child) => child.status);
    const returned = extractOmpSubagentUpdate(
      frame(["pending", "pending", "pending"], "running", "completed"),
    );
    expect(statusesOf(returned)).toEqual(["pending", "pending", "pending"]);
    expect(returned?.status).toBe("running");
    const partial = extractOmpSubagentUpdate(
      frame(["aborted", "running", "running"], "running", "in_progress"),
    );
    expect(statusesOf(partial)).toEqual(["cancelled", "running", "running"]);
    const settled = extractOmpSubagentUpdate(
      frame(["aborted", "completed", "completed"], "failed", "failed"),
    );
    expect(statusesOf(settled)).toEqual(["cancelled", "completed", "completed"]);
  });

  it("ignores non-task tool input", () => {
    expect(extractOmpSubagentUpdate(tool({ path: "a.ts" }))).toBeUndefined();
    expect(extractOmpSubagentUpdate(tool({ tasks: [{ nope: 1 }] }))).toBeUndefined();
  });
});

describe("omp subagent transcripts", () => {
  it.effect("reads each child's session incrementally and holds back a partial line", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const agentDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-omp-transcript-" });
      const sessionDir = path.join(agentDir, "sessions", "-repo", "2026-01-01T00-00-00-000Z_s1");
      yield* fileSystem.makeDirectory(sessionDir, { recursive: true });
      const file = path.join(sessionDir, "Scout.jsonl");
      const line = (message: object) =>
        `${JSON.stringify({ type: "message", id: "l1", message })}\n`;
      const assistant = line({
        role: "assistant",
        content: [
          { type: "thinking", thinking: "look first" },
          { type: "toolCall", id: "c1", name: "grep", intent: "Finding x", arguments: { p: "x" } },
        ],
      });
      const result = line({ role: "toolResult", toolCallId: "c1", content: [], isError: false });
      const partial = `{"type":"message","id":"l3","message":{"role":"assistant","content":[{"type":"te`;
      yield* fileSystem.writeFileString(
        file,
        `{"type":"session"}\n${assistant}${result}${partial}`,
      );

      const read = makeOmpSubagentTranscriptReader({ fileSystem, path, agentDir });
      const first = yield* read({ sessionId: "s1", agentId: "Scout", fromByte: 0 });
      expect(first.entries).toEqual([
        { type: "reasoning", nativeId: "Scout:l1:0", text: "look first" },
        {
          type: "tool",
          toolCall: {
            toolCallId: "c1",
            title: "Finding x",
            kind: "grep",
            status: "inProgress",
            data: { rawInput: { p: "x" } },
          },
        },
        {
          type: "tool",
          toolCall: {
            toolCallId: "c1",
            status: "completed",
            data: { rawOutput: { content: [], details: undefined } },
          },
        },
      ]);

      const tail = { sessionId: "s1", agentId: "Scout", fromByte: first.nextByte };
      expect(yield* read({ ...tail, finalize: true })).toEqual({
        entries: [],
        nextByte: first.nextByte,
      });
      yield* fileSystem.writeFileString(file, `xt","text":"done"}]}}`, { flag: "a" });
      expect(yield* read(tail)).toEqual({ entries: [], nextByte: first.nextByte });
      const second = yield* read({ ...tail, finalize: true });
      expect(second.entries).toEqual([{ type: "assistant", nativeId: "Scout:l3:0", text: "done" }]);
      expect(
        yield* read({
          sessionId: "s1",
          agentId: "Scout",
          fromByte: second.nextByte,
          finalize: true,
        }),
      ).toEqual({ entries: [], nextByte: second.nextByte });
      expect(
        (yield* read({ sessionId: "missing", agentId: "Scout", fromByte: 0 })).entries,
      ).toEqual([]);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );
});

describe("omp session metadata", () => {
  it.effect("tracks the newest account per upstream across incremental reads", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const agentDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-omp-metadata-" });
      const projectDir = path.join(agentDir, "sessions", "-repo");
      yield* fileSystem.makeDirectory(projectDir, { recursive: true });
      const file = path.join(projectDir, "2026-01-01T00-00-00-000Z_s1.jsonl");
      const pin = (provider: string, hash: string, second: number) =>
        `${JSON.stringify({
          type: "credential_pin",
          timestamp: `2026-11-01T03:00:0${second}.000Z`,
          provider,
          hash,
        })}\n`;
      const foreign = `${JSON.stringify({
        type: "custom",
        data: { kind: "credential_pin", provider: "anthropic", hash: "bogus" },
      })}\n`;
      yield* fileSystem.writeFileString(
        file,
        `{"type":"session"}\n${pin("anthropic", "a1", 1)}${pin("anthropic", "a2", 2)}${foreign}{"type":"credential_pin","timestamp":"2026-11-01T03:00:03.000Z","provider":"openai-codex","ha`,
      );

      const read = makeOmpSessionMetadataReader({ fileSystem, path, agentDir });
      expect(yield* read("s1")).toEqual({
        accountPins: { anthropic: { hash: "a2", recordedAt: "2026-11-01T03:00:02.000Z" } },
      });

      yield* fileSystem.writeFileString(
        file,
        `sh":"c1"}\n${pin("anthropic", "a3", 4)}${pin("openai-codex", "c2", 5)}`,
        { flag: "a" },
      );
      expect(yield* read("s1")).toEqual({
        accountPins: {
          anthropic: { hash: "a3", recordedAt: "2026-11-01T03:00:04.000Z" },
          "openai-codex": { hash: "c2", recordedAt: "2026-11-01T03:00:05.000Z" },
        },
      });
      expect(yield* read("s1")).toEqual({
        accountPins: {
          anthropic: { hash: "a3", recordedAt: "2026-11-01T03:00:04.000Z" },
          "openai-codex": { hash: "c2", recordedAt: "2026-11-01T03:00:05.000Z" },
        },
      });
      expect(yield* read("missing")).toBeUndefined();
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );
});

describe("omp subagent stop markers", () => {
  const stopScenario = (agentIds: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-omp-stop-" });
      const agentDir = path.join(root, "agent");
      const stopDir = path.join(root, "stop");
      const sessionDir = path.join(agentDir, "sessions", "-repo", "2026-01-01T00-00-00-000Z_s1");
      yield* fileSystem.makeDirectory(sessionDir, { recursive: true });
      yield* fileSystem.makeDirectory(stopDir, { recursive: true });
      yield* makeOmpSubagentStopper({ fileSystem, path, agentDir, stopDir })({
        sessionId: "s1",
        agentIds,
      });
      const markers = yield* fileSystem.readDirectory(stopDir);
      return {
        markers: [...markers].toSorted(),
        expected: agentIds
          .map((agentId) => ompSubagentStopMarkerName(path.join(sessionDir, `${agentId}.jsonl`)))
          .toSorted(),
      };
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped);

  it.effect("writes the marker named after a single task's session file", () =>
    Effect.gen(function* () {
      const { markers, expected } = yield* stopScenario(["0-Scout"]);
      expect(markers).toEqual(expected);
      expect(markers).toHaveLength(1);
    }),
  );

  it.effect("writes one distinct marker per child agent of a batch child", () =>
    Effect.gen(function* () {
      const { markers, expected } = yield* stopScenario(["0-A", "1-B"]);
      expect(markers).toEqual(expected);
      expect(new Set(markers).size).toBe(2);
    }),
  );

  it.effect("fails when the parent's session directory cannot be found", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-omp-stop-" });
      yield* fileSystem.makeDirectory(path.join(root, "agent", "sessions"), { recursive: true });
      const exit = yield* makeOmpSubagentStopper({
        fileSystem,
        path,
        agentDir: path.join(root, "agent"),
        stopDir: path.join(root, "stop"),
      })({ sessionId: "missing", agentIds: ["x"] }).pipe(Effect.exit);
      expect(exit._tag).toBe("Failure");
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );
});

describe("omp automatic compaction", () => {
  it.effect("reports omp's compaction notices as ACP compaction updates", () =>
    Effect.gen(function* () {
      type Handler = (notice: unknown) => Effect.Effect<void, EffectAcpErrors.AcpError>;
      const handlers = new Map<string, Handler>();
      const updates: Array<EffectAcpSchema.SessionNotification> = [];
      yield* registerOmpAcpExtensions({
        runtime: {
          handleExtNotification: (method: string, _schema: unknown, handler: Handler) =>
            Effect.sync(() => void handlers.set(method, handler)),
        },
        applySessionUpdate: (notification: EffectAcpSchema.SessionNotification) =>
          Effect.sync(() => void updates.push(notification)),
        // Registration touches only these two members of the adapter's extension context.
      } as unknown as Parameters<typeof registerOmpAcpExtensions>[0]);
      const notify = (method: string, notice: Record<string, unknown>) =>
        handlers.get(method)!({ sessionId: "s1", ...notice });
      const reported = () =>
        updates.flatMap(({ update }) =>
          update.sessionUpdate === "compaction_update"
            ? [{ id: update.compactionId, status: update.status, error: update.error }]
            : [],
        );

      yield* notify("_omp/compaction/start", { reason: "threshold", action: "context-full" });
      yield* notify("_omp/compaction/end", { aborted: false, willRetry: false, tokensBefore: 9 });
      yield* notify("_omp/compaction/start", { action: "context-full" });
      yield* notify("_omp/compaction/end", { aborted: false, skipped: true });
      yield* notify("_omp/compaction/start", { action: "context-full" });
      yield* notify("_omp/compaction/end", { aborted: false, errorMessage: "Budget exhausted" });
      // An end whose start never arrived still closes under an id of its own.
      yield* notify("_omp/compaction/end", { aborted: true });

      const rows = reported();
      const ids = [rows[0]?.id, rows[2]?.id, rows[4]?.id, rows[6]?.id];
      expect(rows).toEqual([
        { id: ids[0], status: "in_progress", error: undefined },
        { id: ids[0], status: "completed", error: undefined },
        { id: ids[1], status: "in_progress", error: undefined },
        { id: ids[1], status: "cancelled", error: undefined },
        { id: ids[2], status: "in_progress", error: undefined },
        { id: ids[2], status: "failed", error: "Budget exhausted" },
        { id: ids[3], status: "cancelled", error: undefined },
      ]);
      // The adapter dedupes finished compactions by id, so each needs its own.
      expect(new Set(ids).size).toBe(4);
    }),
  );
});

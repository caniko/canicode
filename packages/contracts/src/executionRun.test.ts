import * as Schema from "effect/Schema";
import { expect, expectTypeOf, it } from "vite-plus/test";

import type { PlanId, RunId, ThreadId } from "./baseSchemas.ts";
import type { PlanThreadId } from "./executionPlan.ts";
import {
  ExecutionNodeStatus,
  ExecutionRun,
  type ExecutionRunId,
  ExecutionRunNodeState,
  ExecutionRunStatus,
  HandoffManifest,
} from "./executionRun.ts";
import {
  ExecutionPlansCommissioningResult,
  ExecutionRunsEventsResult,
  ExecutionRunsListInput,
  ExecutionRunsListResult,
  ExecutionRunsRetryNodeInput,
  ExecutionRunsStartInput,
} from "./executionRunRpc.ts";

const createdAt = "2026-01-01T00:00:00Z";
const handoff = {
  threadId: "T1",
  continuationIndex: 1,
  wordCount: 6,
  summary: "Added schemas",
  changedFiles: ["src/contracts.ts"],
  verificationResults: "Tests passed",
  remainingWork: "Review changes",
  createdAt,
};
const node = {
  planThreadId: "T1",
  status: "handoff",
  attempt: 1,
  fixCyclesUsed: 2,
  runtimeThreadId: "worker-1",
  reviewerThreadId: null,
  worktreePath: "/work/worker-1",
  baseRefSha: "a".repeat(40),
  headCommitSha: null,
  peakTokensObserved: 180000,
  handoffs: [handoff],
  diffViolations: [],
  blockingReason: null,
  startedAt: createdAt,
  completedAt: null,
} as const;
const options = {
  projectId: "project-1",
  preparedPlanId: "plan-1",
  baseBranchRef: "main",
  maxConcurrency: 1,
};
const start = {
  ...options,
  requestId: "request-1",
  expectedRolesRevision: 0,
  expectedPolicySnapshot: null,
};
const metadata = {
  ...options,
  id: "run-1",
  environmentId: "environment-1",
  status: "running",
  revision: 3,
  createdAt,
  updatedAt: createdAt,
  completedAt: null,
} as const;
const run = { ...metadata, nodes: { T1: node } };
const summary = { ...metadata, nodeCount: 1 };

function roundTrip<A, I>(schema: Schema.Codec<A, I>, input: I) {
  const decoded = Schema.decodeSync(schema)(input);
  expect(Schema.encodeSync(schema)(decoded)).toEqual(input);
}

const decodeRun = Schema.decodeUnknownSync(ExecutionRun);
const decodeNode = Schema.decodeUnknownSync(ExecutionRunNodeState);
const decodeHandoff = Schema.decodeUnknownSync(HandoffManifest);
const decodeStart = Schema.decodeUnknownSync(ExecutionRunsStartInput);
const decodeListInput = Schema.decodeSync(ExecutionRunsListInput);
const decodeListResult = Schema.decodeSync(ExecutionRunsListResult);

it("round-trips run snapshots and revision deltas with distinct plan and runtime IDs", () => {
  expectTypeOf<ExecutionRunId>().not.toMatchTypeOf<PlanId | RunId | ThreadId>();
  expectTypeOf<string>().not.toMatchTypeOf<ExecutionRunId>();
  expectTypeOf<ExecutionRun["nodes"]>().toEqualTypeOf<
    Readonly<Record<PlanThreadId, ExecutionRunNodeState>>
  >();
  roundTrip(ExecutionRun, run);
  roundTrip(ExecutionRunsEventsResult, { run: summary, changedNodes: run.nodes });
  roundTrip(ExecutionRunsRetryNodeInput, {
    projectId: run.projectId,
    runId: run.id,
    planThreadId: node.planThreadId,
    expectedRevision: run.revision,
  });
});

it("allows partial deltas but rejects more changed nodes than the run contains", () => {
  const decodeEvent = Schema.decodeSync(ExecutionRunsEventsResult);
  const encodeEvent = Schema.encodeSync(ExecutionRunsEventsResult);
  const event = { run: { ...summary, nodeCount: 2 }, changedNodes: run.nodes };
  roundTrip(ExecutionRunsEventsResult, event);
  roundTrip(ExecutionRunsEventsResult, { run: summary, changedNodes: {} });

  const emptyRun = { ...summary, nodeCount: 0 };
  expect(() => decodeEvent({ ...event, run: emptyRun })).toThrow();
  const decoded = decodeEvent(event);
  expect(() => encodeEvent({ ...decoded, run: { ...decoded.run, nodeCount: 0 } })).toThrow();

  const second = { ...node, planThreadId: "T2", handoffs: [] };
  const changedNodes = { ...run.nodes, T2: second };
  roundTrip(ExecutionRunsEventsResult, { ...event, changedNodes });
  expect(() => decodeEvent({ run: summary, changedNodes })).toThrow();
});

it("keeps node lifecycle states distinct from run states", () => {
  const decodeStatus = Schema.decodeUnknownSync(ExecutionRunStatus);
  const decodeNodeStatus = Schema.decodeUnknownSync(ExecutionNodeStatus);
  for (const status of ["running", "paused", "completed", "failed", "cancelled"]) {
    expect(decodeStatus(status)).toBe(status);
  }
  for (const status of [
    "pending",
    "assembling",
    "running",
    "verifying_diff",
    "reviewing",
    "fixing",
    "handoff",
    "passed",
    "failed",
    "blocked",
    "cancelled",
  ]) {
    expect(decodeNodeStatus(status)).toBe(status);
  }
  expect(() => decodeStatus("passed")).toThrow();
  expect(() => decodeNodeStatus("completed")).toThrow();
});

it("rejects misplaced nodes, runtime IDs as keys and handoffs from a different thread", () => {
  expect(() => decodeRun({ ...metadata, nodes: { T2: node } })).toThrow();
  expect(() => decodeRun({ ...metadata, nodes: { "worker-1": node } })).toThrow();
  expect(() => decodeNode({ ...node, planThreadId: "T2" })).toThrow();
});

it("requires the declared word count to match all three prose fields, excluding file paths", () => {
  const encodeHandoff = Schema.encodeSync(HandoffManifest);
  const decoded = decodeHandoff(handoff);
  for (const wordCount of [0, 5, 7]) {
    expect(() => decodeHandoff({ ...handoff, wordCount })).toThrow();
    expect(() => encodeHandoff({ ...decoded, wordCount })).toThrow();
  }
  roundTrip(HandoffManifest, {
    ...handoff,
    wordCount: 0,
    summary: " \t",
    verificationResults: "",
    remainingWork: "\n",
  });
});

it("bounds the declared word count and the combined handoff prose at 250 words", () => {
  const full = { ...handoff, wordCount: 250, summary: "word\n".repeat(246) };
  roundTrip(HandoffManifest, full);
  for (const wordCount of [-1, 0.5, 251]) {
    expect(() => decodeHandoff({ ...handoff, wordCount })).toThrow();
  }
  const oversized = { ...full, remainingWork: "Review\tall changes" };
  expect(() => decodeHandoff(oversized)).toThrow();
  expect(() => decodeHandoff({ ...oversized, wordCount: 251 })).toThrow();
});

it("allows zero through two completed fix cycles", () => {
  for (const fixCyclesUsed of [0, 1, 2]) {
    roundTrip(ExecutionRunNodeState, { ...node, fixCyclesUsed });
  }
  for (const fixCyclesUsed of [-1, 1.5, 3]) {
    expect(() => decodeNode({ ...node, fixCyclesUsed })).toThrow();
  }
});

it("requires a request ID and an explicit, possibly null policy snapshot on start", () => {
  roundTrip(ExecutionRunsStartInput, start);
  expect(() => decodeStart({ ...start, requestId: " " })).toThrow();
  expect(() => decodeStart({ ...start, expectedPolicySnapshot: undefined })).toThrow();
});

it("uses the same 1..16 concurrency bound for starts and persisted runs", () => {
  for (const maxConcurrency of [1, 16]) {
    roundTrip(ExecutionRunsStartInput, { ...start, maxConcurrency });
    roundTrip(ExecutionRun, { ...run, maxConcurrency });
  }
  for (const maxConcurrency of [0, 1.5, 17]) {
    expect(() => decodeStart({ ...start, maxConcurrency })).toThrow();
    expect(() => decodeRun({ ...run, maxConcurrency })).toThrow();
  }
});

it("limits requested and returned pages to 25 runs", () => {
  const input = { projectId: run.projectId, cursor: "page-2", limit: 25 };
  const page = { runs: Array.from({ length: 25 }, () => summary), nextCursor: null };
  roundTrip(ExecutionRunsListInput, input);
  roundTrip(ExecutionRunsListResult, page);
  expect(() => decodeListInput({ ...input, limit: 26 })).toThrow();
  expect(() => decodeListResult({ ...page, runs: [...page.runs, summary] })).toThrow();
});

it("preserves separate read-only and scoped commissioning diagnostics", () => {
  roundTrip(ExecutionPlansCommissioningResult, {
    policyPackId: "workspace",
    enabled: true,
    commissioned: false,
    routingMode: "managed",
    modelSlugMismatches: ["reviewer"],
    readOnlyProfile: { available: false, model: null, efforts: [], reason: "Unknown model" },
    scopedProfile: { available: true, model: "provider/worker", efforts: ["high"], reason: null },
  });
});

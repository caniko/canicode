import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { autopilotOutputSchema, decideCheckpoint } from "./Autopilot.ts";
import { decisions } from "./AutopilotReview.ts";
import { checkOutput } from "./runOutput.ts";

const progress = {
  state: "continue",
  summary: "Two cases verified",
  evidence: ["a passed", "b passed"],
  next: ["Verify c"],
  blocker: null,
} as const;

it("rejects a partial, duplicate or unassigned review instead of misrouting advice", () => {
  for (const indexes of [[0], [1, 1], [0, 2]]) {
    assert.isNull(
      decisions(
        {
          decisions: indexes.map((index) => ({
            index,
            action: "continue",
            reason: "Open",
            next: "Check",
          })),
        },
        2,
      ),
    );
  }
});

it.effect("accepts a bounded worker report, never a worker-supplied policy", () =>
  Effect.gen(function* () {
    const check = (value: unknown) => checkOutput(autopilotOutputSchema, JSON.stringify(value));
    assert.isTrue(Result.isSuccess(yield* check(progress)));
    assert.isTrue(Result.isFailure(yield* check({ ...progress, deadline: "2099" })));
    assert.isTrue(Result.isFailure(yield* check({ ...progress, next: Array(6).fill("go") })));
    assert.isTrue(Result.isFailure(yield* check({ ...progress, summary: "a".repeat(1001) })));
  }),
);

it("stops repeated evidence despite paraphrases and rejects invalid handoffs", () => {
  const stalled = {
    ...progress,
    summary: "All good",
    evidence: ["b passed", " a  passed "],
    next: [" Verify c "],
  };
  for (const checkpoint of [
    stalled,
    null,
    undefined,
    { ...progress, next: [] },
    { ...progress, evidence: [" "] },
    { ...progress, state: "done" },
    { ...progress, blocker: "hold" },
  ]) {
    assert.equal(decideCheckpoint(checkpoint, progress).status, "blocked");
  }
  assert.equal(
    decideCheckpoint({ ...progress, evidence: ["new result"] }, progress).status,
    "ready",
  );
  assert.equal(decideCheckpoint({ ...progress, state: "done", next: [] }, null).status, "done");
  const blocked = decideCheckpoint(
    { ...progress, state: "blocked", next: [], blocker: "Needs a human" },
    null,
  );
  assert.equal(blocked.reason, "Needs a human");
});

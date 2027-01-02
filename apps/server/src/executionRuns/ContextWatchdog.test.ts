import { DEFAULT_BUDGET, HandoffManifest, PlanThreadId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  buildContinuationTaskPrompt,
  evaluateContextPressure,
  parseAndValidateHandoffManifest,
} from "./ContextWatchdog.ts";

const isManifest = Schema.is(HandoffManifest);
const threadId = PlanThreadId.make("T2");
const manifest = HandoffManifest.make({
  threadId,
  continuationIndex: 1,
  wordCount: 6,
  summary: "Updated parser.",
  changedFiles: ["parser.ts"],
  verificationResults: "Tests passed.",
  remainingWork: "Check types.",
  createdAt: "2026-01-01T00:00:00.000Z",
});

describe("evaluateContextPressure", () => {
  it.each([
    [179_999, false, 0, "continue"],
    [180_000, false, 0, "warn_wrap_up"],
    [199_999, false, 0, "warn_wrap_up"],
    [200_000, false, 2, "bailout_handoff"],
    [201_000, false, 0, "bailout_handoff"],
    [100_000, true, 0, "bailout_handoff"],
    [185_000, true, 2, "bailout_handoff"],
    [100_000, false, 3, "continue"],
    [180_000, false, 3, "warn_wrap_up"],
    [200_000, false, 3, "fail_budget_exhausted"],
    [100_000, true, 3, "fail_budget_exhausted"],
    [0, false, 4, "fail_budget_exhausted"],
  ] as const)(
    "%i tokens, compaction warning %s, %i continuations: %s",
    (tokensUsed, compactionWarning, continuationsUsed, action) => {
      const result = evaluateContextPressure({
        tokensUsed,
        compactionWarning,
        continuationsUsed,
        budget: DEFAULT_BUDGET,
      });
      expect(result.action).toBe(action);
    },
  );

  it("uses the compiled thresholds instead of the default token counts", () => {
    const budget = { ...DEFAULT_BUDGET, handoff: 155_000, stop: 165_000 };
    const telemetry = { budget, compactionWarning: false, continuationsUsed: 0 };
    expect(evaluateContextPressure({ ...telemetry, tokensUsed: 155_000 }).action).toBe(
      "warn_wrap_up",
    );
    expect(evaluateContextPressure({ ...telemetry, tokensUsed: 165_000 }).action).toBe(
      "bailout_handoff",
    );
  });
});

describe("parseAndValidateHandoffManifest", () => {
  it("counts all three prose fields, not file paths or just the reported word count", () => {
    const atLimit = {
      ...manifest,
      summary: "done\t".repeat(246),
      wordCount: 250,
    };
    expect(parseAndValidateHandoffManifest(JSON.stringify(atLimit), threadId, 1)).toEqual({
      ok: true,
      manifest: atLimit,
    });
    const overLimit = { ...atLimit, remainingWork: "Check types.\nCommit.", wordCount: 1 };
    expect(parseAndValidateHandoffManifest(JSON.stringify(overLimit), threadId, 1).ok).toBe(false);
    const inflated = { ...manifest, wordCount: 251 };
    expect(parseAndValidateHandoffManifest(JSON.stringify(inflated), threadId, 1).ok).toBe(false);
  });

  it("recovers a deterministic, node-bound manifest on timeout or invalid worker output", () => {
    const result = parseAndValidateHandoffManifest(null, threadId, 2);
    if (result.ok) throw new Error("Expected a fallback");
    const fallback = result.fallbackManifest;
    expect(isManifest(fallback)).toBe(true);
    expect(fallback).toMatchObject({ threadId, continuationIndex: 2, changedFiles: [] });
    expect(fallback.wordCount).toBe(
      [fallback.summary, fallback.verificationResults, fallback.remainingWork]
        .join(" ")
        .split(/\s+/).length,
    );
    for (const raw of [undefined, "", "unfinished {", "{}", JSON.stringify(manifest)]) {
      expect(parseAndValidateHandoffManifest(raw, threadId, 2)).toEqual(result);
    }
    const otherThread = { ...manifest, threadId: "T3", continuationIndex: 2 };
    expect(parseAndValidateHandoffManifest(JSON.stringify(otherThread), threadId, 2)).toEqual(
      result,
    );
  });
});

describe("buildContinuationTaskPrompt", () => {
  const thread = {
    id: threadId,
    prompt: "Fix parser.\nAcceptance: reject invalid syntax.",
    ownedFiles: ["parser.ts", "parser.test.ts"],
    readOnlyRefs: ["grammar.ts"],
    worktreePath: "/worktrees/run-2",
    parentTranscript: "private parent conversation",
    runWhy: "private routing rationale",
  };

  it("includes the original scope, current worktree and handoff without worker history", () => {
    const handoff = { ...manifest, history: "private worker conversation" };
    const prompt = buildContinuationTaskPrompt(thread, handoff, DEFAULT_BUDGET);
    for (const text of [
      thread.prompt,
      thread.worktreePath,
      "parser.test.ts",
      "grammar.ts",
      handoff.summary,
      handoff.verificationResults,
      handoff.remainingWork,
    ]) {
      expect(prompt).toContain(text);
    }
    expect(prompt).not.toContain("private");
  });

  it("does not forward over-budget prose from a directly supplied manifest", () => {
    const handoff = { ...manifest, summary: "unverified ".repeat(251) };
    const prompt = buildContinuationTaskPrompt(thread, handoff, DEFAULT_BUDGET);
    expect(prompt).not.toContain("unverified");
    expect(prompt).toContain(thread.prompt);
  });

  it("reserves room for the handoff and binding despite oversized inputs", () => {
    const huge = "x".repeat(150_000);
    const files = Array<string>(2_000).fill("some/long/path.ts");
    const prompt = buildContinuationTaskPrompt(
      { ...thread, prompt: `Start\n${huge}\nEnd criteria`, ownedFiles: files, readOnlyRefs: files },
      { ...manifest, changedFiles: files, summary: huge, verificationResults: huge, wordCount: 4 },
      DEFAULT_BUDGET,
    );
    expect(prompt.length).toBeLessThan(100_000);
    expect(prompt).toContain("Start");
    expect(prompt).toContain("End criteria");
    expect(prompt).toContain(thread.worktreePath);
    expect(prompt).toContain(manifest.remainingWork);
  });
});

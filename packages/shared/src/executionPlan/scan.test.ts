import { PlanDocument, type SourceSpan } from "@t3tools/contracts";
import { is } from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { hasPlanDocumentMarker, PLAN_LIMITS } from "./grammar.ts";
import { scanPlan } from "./scan.ts";

const table = `| Thread ID | Wave / Depends On | Owned Files (Count) | Est. Peak Context | Run Model | Review Model |
| :--- | --- | ---: | ---: | --- | --- |
| Thread 0 | Wave 0 / None | 1 | 90K | worker high | astra-6.3 xhigh |
| T1 | 1 / T0 | 1 | 90,000 | worker high | astra-6.3 xhigh |
| Subsystem Integration 2 | 2 / Thread 1 | 1 | 90K | worker high | astra-6.3 xhigh |
| Final Thread | 3 / SI2 | 1 | 90K | worker high | astra-6.3 xhigh |`;

const prompt = `Objective:
Read the example, not its headings:
#### Section E
**Final Thread: not a real thread**
Exact Scope & Zero-Discovery Map:
- Files to Edit/Create:
  - \`src/a.ts\` (create)
- Read-Only Reference Files & Symbols (do NOT explore unrelated directories):
  - src/b.ts: load, save
  - \`src/c.ts\`
- Frozen Interfaces / Handoff Contracts:
  - load()
Verification Commands (Scoped & Quiet):
- \`pnpm test --filter a\`
- \`pnpm typecheck\`
Context & Compaction Guardrails:
- Stop at 200K.
End-of-Cycle Review:
Spawn a fresh-context review subagent explicitly configured to run \`astra-6.3 xhigh\` with NO inherited parent conversation history.
Fix valid findings (max 2 fix cycles).`;

function thread(name: string, wave: string, ownership = "Owned Files", fence = "```") {
  return `**${name}: Build**
- **Wave / Depends On:** ${wave}
- **Run Thread With:** \`worker high\` — *Fast edits.*
- **Review Subagent Model:** astra-6.3 xhigh — *Check the boundary.*
- **${ownership}:** \`src/a.ts\`
- **Est. Peak Context:** ~90K tokens

${fence}text
${prompt}
${fence}`;
}

const golden = `# Plan 𝄞
#### Section A: Summary
${table}
#### Section B
${thread("Thread 0", "0 / []")}
#### Section C — Work
${thread("Thread 1", "Wave 1 / [Thread 0]")}
#### Section D
${thread("Subsystem Integration 2", "2 / T1", "Integration Scope", "````")}
#### Section E
${thread("Final Thread", "3 / Subsystem Integration 2", "Integration Surface", "~~~")}`;

const small = `# Small
## Section A
${table.split("\n").slice(0, 2).join("\n")}
| T1 | 0 / None | 1 | 90K | worker high | astra-6.3 xhigh |
| FINAL | 1 / T1 | 1 | 90K | worker high | astra-6.3 xhigh |
###   Section   C
${thread("Thread 1", "0 / None").replace("Wave / Depends On:** 0 /", "Wave:** 0\n- **Depends On:**")}
  ## Section E
${thread("Final Thread", "1 / [T1]")}`;

describe("scanPlan", () => {
  it("keeps Section A informational and scans each native thread and prompt", () => {
    const plan = scanPlan(golden);
    expect(plan.diagnostics).toEqual([]);
    expect(is(PlanDocument)(plan)).toBe(true);
    expect(plan.summary.map((row) => row.id)).toEqual(["T0", "T1", "SI2", "FINAL"]);
    expect(plan.threads.map((t) => [t.id, t.section, t.kind, t.declaredWave, t.dependsOn])).toEqual(
      [
        ["T0", "B", "contract", 0, []],
        ["T1", "C", "micro", 1, ["T0"]],
        ["SI2", "D", "merge", 2, ["T1"]],
        ["FINAL", "E", "gate", 3, ["SI2"]],
      ],
    );
    expect(plan.threads[2]).toMatchObject({
      displayLabel: "Subsystem Integration 2",
      title: "Build",
      runHint: { raw: "worker high", model: "worker", effort: "high" },
      reviewHint: { model: "astra-6.3", effort: "xhigh" },
      runWhy: "Fast edits.",
      reviewWhy: "Check the boundary.",
      ownedFiles: ["src/a.ts"],
      estPeakContext: 90_000,
      prompt,
      filesToEditCreate: ["src/a.ts"],
      readOnlyRefs: ["src/b.ts: load, save", "src/c.ts"],
      verificationCommands: ["pnpm test --filter a", "pnpm typecheck"],
      reviewFresh: true,
      endOfCycleReview: { modelMatches: true, maxFixCycles: 2 },
    });
  });

  it("preserves UTF-16 offsets and one-based lines through BOM, CRLF and non-BMP text", () => {
    const source = "\uFEFF" + golden.replaceAll("\n", "\r\n");
    const plan = scanPlan(source);
    expect(hasPlanDocumentMarker(source)).toBe(true);
    expect(plan.title).toBe("Plan 𝄞");
    function check(range: SourceSpan | undefined, fragment: string) {
      const value = fragment.replaceAll("\n", "\r\n");
      const start = source.indexOf(value);
      expect(range).toEqual({
        start,
        end: start + value.length,
        line: source.slice(0, start).split("\n").length,
      });
    }
    check(plan.sourceMap.header, "# Plan 𝄞");
    check(plan.sourceMap.sectionA, table);
    const map = plan.sourceMap.threads[0];
    const first = thread("Thread 0", "0 / []");
    check(map?.section, first);
    check(map?.header, "**Thread 0: Build**");
    check(map?.metadata, first.split("\n").slice(1, 6).join("\n"));
    check(map?.fields.waveDependsOn, "- **Wave / Depends On:** 0 / []");
    check(map?.fields.runModel, "- **Run Thread With:** `worker high` — *Fast edits.*");
    check(
      map?.fields.verificationCommands,
      "Verification Commands (Scoped & Quiet):\n- `pnpm test --filter a`\n- `pnpm typecheck`",
    );
    check(map?.prompt, prompt);
    expect(plan.threads[0]?.prompt).toBe(prompt.replaceAll("\n", "\r\n"));
  });

  it("accepts C and E alone, separate wave/dependencies and flags stale summaries without rewriting metadata", () => {
    const plan = scanPlan(small);
    expect(plan.diagnostics).toEqual([]);
    expect(plan.threads.map((t) => [t.id, t.dependsOn])).toEqual([
      ["T1", []],
      ["FINAL", ["T1"]],
    ]);
    const drift = scanPlan(small.replace("0 / None | 1 | 90K", "7 / FINAL | 4 | 12K"));
    expect(drift.summary[0]).toMatchObject({
      waveDependsOn: "7 / FINAL",
      ownedFilesCount: 4,
      estPeakContext: 12_000,
    });
    expect(drift.threads).toEqual(plan.threads);
    expect(drift.diagnostics).toMatchObject([
      { code: "summary", severity: "warning", threadId: "T1" },
    ]);
    const repeated = small.replace(/^\| T1 \|.*\n/m, (row) => row.repeat(128));
    const extraRows = scanPlan(repeated);
    expect(extraRows.summary).toHaveLength(129);
    expect(extraRows.threads).toEqual(plan.threads);
    expect(extraRows.diagnostics).toEqual([]);
  });

  it("stops command extraction at the next inline prompt heading", () => {
    const source = small.replace(
      "Context & Compaction Guardrails:\n- Stop",
      "Context & Compaction Guardrails: Stop",
    );
    const plan = scanPlan(source);
    expect(plan.threads[0]?.verificationCommands).toEqual([
      "pnpm test --filter a",
      "pnpm typecheck",
    ]);
    expect(plan.sourceMap.threads[0]?.fields.verificationCommands?.end).toBe(
      source.indexOf("\nContext & Compaction Guardrails:"),
    );
  });

  it("preserves explicit pins, role hints and normalized dependency labels", () => {
    const source = thread("Thread 9", "2 / [Thread 1, Subsystem Integration 2, Final Thread]")
      .replace("worker high", '["ohmypi", "openai-codex/worker", "high"]')
      .replace("astra-6.3 xhigh", "ohmypi:astra-6.3 xhigh")
      .replace("**Owned Files:** `src/a.ts`", "**Owned Files:**\n  - `src/a.ts`\n  - `src/b.ts`");
    const plan = scanPlan(`## Section C\n${source}`);
    expect(plan.threads[0]).toMatchObject({
      dependsOn: ["T1", "SI2", "FINAL"],
      ownedFiles: ["src/a.ts", "src/b.ts"],
      runModel: ["ohmypi", "openai-codex/worker", "high"],
      reviewModel: ["ohmypi", "astra-6.3", "xhigh"],
    });
    expect(scanPlan(small.replace("`worker high`", "@worker_complex")).threads[0]?.runRole).toBe(
      "worker_complex",
    );
  });

  it("detects review context, tier parity and cycle caps independently", () => {
    const source = `## Section C\n${thread("Thread 1", "0 / None")}`;
    const bad = scanPlan(
      source.replace(prompt, prompt.split("Spawn")[0] + "Reuse astra-6.3 high (max 3 fix cycles)."),
    );
    expect(bad.threads[0]).toMatchObject({
      reviewFresh: false,
      endOfCycleReview: { modelMatches: false, maxFixCycles: 3 },
    });
    expect(bad.diagnostics.map((d) => d.code)).toEqual(["fresh", "policy", "policy"]);
    const conflicting = scanPlan(
      source.replace(
        prompt,
        `${prompt.split("Spawn")[0]}Fresh context is optional. Use astra-6.3 high, not astra-6.3 xhigh. Max 2 fix cycles.`,
      ),
    );
    expect(conflicting.threads[0]).toMatchObject({
      reviewFresh: false,
      endOfCycleReview: { modelMatches: false, maxFixCycles: 2 },
    });
    expect(conflicting.diagnostics.map((d) => d.code)).toEqual(["fresh", "policy"]);
    const slash = small.replaceAll("astra-6.3 xhigh", "astra-6.3/xhigh");
    expect(scanPlan(slash.replace("max 2 fix cycles", "Fix cycles: <=2")).diagnostics).toEqual([]);
    expect(scanPlan(source.replace("max 2 fix cycles", "<=2 fix-cycle rule")).diagnostics).toEqual(
      [],
    );
  });

  it("skips nested and unclosed fences even during marker detection", () => {
    const hidden = "````text\n```\n#### Section C\n**Thread 8: Hidden**\n~~~";
    expect(hasPlanDocumentMarker(hidden)).toBe(false);
    expect(hasPlanDocumentMarker("# Section A\n##### Section E")).toBe(false);
    const source = `## Section C\n**Thread 1: Partial**\n${hidden}`;
    const plan = scanPlan(source);
    expect(plan.threads.map((t) => t.id)).toEqual(["T1"]);
    expect(plan.threads[0]?.prompt).toBe(hidden.slice(hidden.indexOf("\n") + 1));
    expect(plan.diagnostics).toContainEqual(
      expect.objectContaining({ code: "incomplete", line: 3, field: "prompt" }),
    );
    const recovered = scanPlan(source + "\n`````\n## Section E\n**Final Thread: End**");
    expect(recovered.threads.map((t) => t.id)).toEqual(["T1", "FINAL"]);
    const malformed = scanPlan(small.replace("```text", "```typescript"));
    expect(malformed.diagnostics).toMatchObject([{ code: "format", field: "prompt" }]);
    const eof = "## Section C\n**Thread 1: X**\n```text";
    expect(scanPlan(eof).sourceMap.threads[0]?.prompt).toEqual({
      start: eof.length,
      end: eof.length,
      line: 3,
    });
  });

  it("keeps both duplicate locations and recovers after invalid IDs and missing fields", () => {
    const plan = scanPlan(
      "## Section C\n**Thread 1: First**\n**Thread 000: Bad**\n**Thread 1: Second**",
    );
    expect(plan.sourceMap.threads.map((t) => t.header.line)).toEqual([2, 4]);
    expect(plan.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "duplicate_id", line: 4 }),
        expect.objectContaining({ code: "format", field: "id", line: 3 }),
        expect.objectContaining({ code: "incomplete", field: "prompt", line: 2 }),
      ]),
    );
    expect(is(PlanDocument)(plan)).toBe(true);
  });

  it("bounds UTF-8 bytes before parsing, plus prompt and list sizes", () => {
    const atLimit = "é".repeat(PLAN_LIMITS.maxBytes / 2);
    expect(scanPlan(atLimit).diagnostics[0]?.code).toBe("incomplete");
    expect(scanPlan(atLimit + "!").diagnostics).toMatchObject([{ code: "limit", field: "source" }]);
    const refs = Array.from({ length: 33 }, (_, i) => `  - file${i}.ts`).join("\n");
    const plan = scanPlan(
      small.replace("  - `src/c.ts`", refs).replace("** `src/a.ts`", "** a,b,c,d,e,f"),
    );
    expect(plan.threads[0]?.readOnlyRefs).toHaveLength(32);
    expect(plan.threads[0]?.ownedFiles).toHaveLength(5);
    expect(plan.diagnostics.filter((d) => d.code === "limit").map((d) => d.field)).toEqual([
      "ownedFiles",
      "readOnlyRefs",
    ]);
    const long = scanPlan(small.replace(prompt, "x".repeat(120_001)));
    expect(long.diagnostics).toMatchObject([{ code: "limit", field: "prompt" }]);
    expect(long.threads[1]?.prompt).toBe(prompt);
  });

  it("bounds threads, edges, roles and diagnostic overflow with blocking errors", () => {
    const many = Array.from({ length: 129 }, (_, i) =>
      thread(`Thread ${i + 1}`, "0 / None").replace("worker high", `@role_${i}`),
    );
    const plan = scanPlan("## Section C\n" + many.join("\n"));
    expect(plan.threads).toHaveLength(128);
    expect(plan.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "limit", field: "roles" }),
        expect.objectContaining({ code: "limit", field: "threads" }),
      ]),
    );
    const edges = scanPlan(small.replace("1 / [T1]", `1 / [${Array(1025).fill("T1").join(",")}]`));
    expect(edges.threads[1]?.dependsOn).toHaveLength(1024);
    expect(edges.diagnostics[0]).toMatchObject({ code: "limit", field: "dependsOn" });
    const overflow = scanPlan("## Section A\n" + "| broken |\n".repeat(300));
    expect(overflow.diagnostics).toHaveLength(256);
    expect(overflow.diagnostics.at(-1)).toMatchObject({
      code: "limit",
      severity: "error",
      field: "diagnostics",
    });
  });
});

import { ModelRoleId, Pin, PlanThreadId, ProviderInstanceId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { applyPlanEdit } from "./patch.ts";
import { scanPlan } from "./scan.ts";

const t0 = PlanThreadId.make("T0");
const t1 = PlanThreadId.make("T1");
const reviewer = ModelRoleId.make("reviewer_standard");
const pin = Pin.make([ProviderInstanceId.make("local"), "vendor/check", "high"]);
const preamble = `\uFEFF# Plan 𝄞
## Section A — Wave Map
<!-- keep this -->
| Thread ID | Wave/Depends On | Owned Files | Est. Peak Context | Run Thread With | Review Subagent Model |
| --- | --- | --- | --- | --- | --- |
| T0 | 0 / None | 1 | 2000 | @worker | @reviewer_standard |
<!-- do not rewrite this example -->
\`\`\`md
| example | unrelated |
**Thread 1: Copy**
- **Run Thread With:** @worker
\`\`\`
| T1 | 9 / T0 | 1 | 3000 | @worker | @reviewer_standard |
`;
const contract = `## Section B — Contract
**Thread 0: Freeze**
- **Wave:** 0
- **Depends On:** None
- **Run Thread With:** @worker
- **Review Subagent Model:** @reviewer_standard
- **Owned Files:** api.ts
- **Est. Peak Context:** 2k
~~~text
Files to Edit/Create: api.ts
Read-Only Reference Files & Symbols: None
Verification Commands: test contract
End-of-Cycle Review: Fresh-context reviewer configured to run @reviewer_standard, max 2 fix cycles.
~~~`;
const micro = `## Section C — Micro threads
  **Thread 1:  Copy  **
* **Wave / Depends On**: 9 / T0
<!-- retained -->
- **Run Thread With:**  \`@worker\` — *implement*\x20\x20
- **Review Subagent Model:** @reviewer_standard — check
- **Owned Files:** impl.ts
- **Est. Peak Context:**  3k\x20\x20
  \`\`\`text
Objective: Leave @worker and @reviewer_standard here.
Files to Edit/Create: impl.ts
Read-Only Reference Files & Symbols: api.ts
Verification Commands: test impl
End-of-Cycle Review: Fresh-context reviewer configured to run @reviewer_standard, max 2 fix cycles.
  \`\`\`  `;
const source = [preamble, contract, micro].join("\n").replaceAll("\n", "\r\n");
const document = scanPlan(source);

it("updates only the selected UTF-16 spans, including the matching prompt file list", () => {
  const result = applyPlanEdit(source, document, {
    kind: "update-thread",
    threadId: t1,
    changes: {
      title: "Build the adapter",
      declaredWave: 1,
      ownedFiles: ["adapter.ts", "test.ts"],
      estPeakContext: 42000,
      runModel: ModelRoleId.make("builder"),
    },
  });
  expect(result).toEqual({
    ok: true,
    source: source
      .replace("  Copy  ", "  Build the adapter  ")
      .replace("**: 9 / T0", "**: 1 / T0")
      .replaceAll("impl.ts", "adapter.ts, test.ts")
      .replace("  3k  ", "  42000  ")
      .replace("`@worker`", "`@builder`"),
  });
});

it("remaps every explicit role and its reviewer instruction without editing prose, examples or Section A", () => {
  const input = source.replace(
    "Fresh-context",
    "Keep @reviewer_standard in the notes. Fresh-context",
  );
  const result = applyPlanEdit(input, scanPlan(input), {
    kind: "remap-role",
    role: reviewer,
    to: pin,
  });
  expect(result).toEqual({
    ok: true,
    source: input
      .replaceAll(
        "Model:** @reviewer_standard",
        `Model:** @reviewer_standard ${JSON.stringify(pin)}`,
      )
      .replaceAll("run @reviewer_standard,", "run vendor/check high,"),
  });
  if (!result.ok) throw new Error(result.reason);
  const plan = scanPlan(result.source);
  expect(plan.diagnostics.filter((issue) => issue.severity === "error")).toEqual([]);
  expect(plan.threads.map((node) => node.reviewModel)).toEqual([pin, pin]);
});

it("rejects ambiguous review directives without rewriting a model mention in prose", () => {
  const input = source.replace(
    "Fresh-context",
    "Keep model: @reviewer_standard in the notes. Fresh-context",
  );
  expect(
    applyPlanEdit(input, scanPlan(input), { kind: "remap-role", role: reviewer, to: pin }),
  ).toEqual({ ok: false, reason: "invalid" });
});

it("remaps a bare reviewer named review without changing the field label", () => {
  const input = source
    .replaceAll("@reviewer_standard", "@review")
    .replaceAll("reviewer configured to run @review", "@review");
  const result = applyPlanEdit(input, scanPlan(input), {
    kind: "remap-role",
    role: ModelRoleId.make("review"),
    to: reviewer,
  });
  expect(result).toEqual({
    ok: true,
    source: input
      .replaceAll("Model:** @review", "Model:** @reviewer_standard")
      .replaceAll("Fresh-context @review,", "Fresh-context @reviewer_standard,"),
  });
});

it("applies inspector fields with an unchanged prompt and rejects contradictory replacements", () => {
  const prompt = document.threads[1]!.prompt;
  expect(
    applyPlanEdit(source, document, {
      kind: "update-thread",
      threadId: t1,
      changes: { prompt, readOnlyRefs: ["new.ts"] },
    }),
  ).toEqual({ ok: true, source: source.replace("Symbols: api.ts", "Symbols: new.ts") });
  expect(
    applyPlanEdit(source, document, {
      kind: "update-thread",
      threadId: t1,
      changes: { prompt: `New task\n${prompt}`, ownedFiles: ["new.ts"] },
    }),
  ).toEqual({ ok: false, reason: "invalid" });
});

it.each([
  [1, t1, "```", "```"],
  [1, t1, "```", "``````"],
  [0, t0, "~~~", "~~~"],
] as const)(
  "widens both delimiters around a nested example in thread %i",
  (index, threadId, marker, nested) => {
    const before = document.threads[index]!.prompt;
    const prompt = `${nested}\r\n## Section B\r\n**Thread 0: Example**\r\n${nested}\r\n${before}`;
    const result = applyPlanEdit(source, document, {
      kind: "update-thread",
      threadId,
      changes: { prompt },
    });
    if (!result.ok) throw new Error(result.reason);
    const wider = nested + marker[0];
    const indent = index === 1 ? "  " : "";
    expect(result.source).toBe(
      source.replace(
        `${marker}text\r\n${before}\r\n${indent}${marker}`,
        `${wider}text\r\n${prompt}\r\n${indent}${wider}`,
      ),
    );
    const plan = scanPlan(result.source);
    expect(plan.diagnostics).toEqual([]);
    expect(plan.threads[index]?.prompt).toBe(prompt);
  },
);

it("widens the actual fence, not indented prose before the prompt", () => {
  const input = source.replace("  ```text", "    ```sample\r\n  ```text");
  const prompt = "inline ``` code\r\n" + document.threads[1]!.prompt;
  expect(
    applyPlanEdit(input, scanPlan(input), {
      kind: "update-thread",
      threadId: t1,
      changes: { prompt },
    }),
  ).toEqual({
    ok: true,
    source: input
      .replace("  ```text", "  ````text\r\ninline ``` code")
      .replace("  ```  ", "  ````  "),
  });
});

it("preserves a six-column Thread ID table with unrelated columns", () => {
  const notes = [
    "| Thread ID | Link | Owner | Status | Notes | Date |",
    "| --- | --- | --- | --- | --- | --- |",
    "| T0 | docs | team | open | keep | Friday |",
  ].join("\r\n");
  const input = source.replace("| T1 |", `${notes}\r\n| T1 |`);
  expect(
    applyPlanEdit(input, scanPlan(input), { kind: "refresh-summary", waves: [[t0], [t1]] }),
  ).toEqual({ ok: true, source: input.replace("9 / T0", "1 / T0") });
});

it("uses computed waves, direct edges and resolved pins without replacing non-table content", () => {
  const input = source.replace(
    "| T1 |",
    "| Thread ID | Link |\r\n| --- | --- |\r\n| T0 | here |\r\n| T1 |",
  );
  const outdated = input.replace("| 1 | 3000 |", "| 4 | 9000 |");
  const result = applyPlanEdit(outdated, scanPlan(outdated), {
    kind: "refresh-summary",
    waves: [[t0], [t1]],
    models: new Map([[t1, { run: pin, review: pin }]]),
  });
  expect(result).toEqual({
    ok: true,
    source: input.replace(
      "| T1 | 9 / T0 | 1 | 3000 | @worker | @reviewer_standard |",
      `| T1 | 1 / T0 | 1 | 3000 | ${JSON.stringify(pin)} | ${JSON.stringify(pin)} |`,
    ),
  });
  expect(applyPlanEdit(source, document, { kind: "refresh-summary", waves: [[t0], [t0]] })).toEqual(
    { ok: false, reason: "invalid" },
  );
});

it("rejects a same-length Wave Map change before refreshing Section A", () => {
  expect(
    applyPlanEdit(source.replace("9 / T0", "7 / T0"), document, {
      kind: "refresh-summary",
      waves: [[t0], [t1]],
    }),
  ).toEqual({ ok: false, reason: "stale" });
});

it("requires a source snapshot before overwriting rows absent from a wire document", () => {
  const { title, budget, roles, threads, sourceMap } = document;
  const wire = { title, budget, roles, threads, sourceMap };
  const edit = { kind: "refresh-summary", waves: [[t0], [t1]] } as const;
  const changed = source.replace("9 / T0", "7 / T0");
  expect(applyPlanEdit(changed, wire, edit)).toEqual({ ok: false, reason: "stale" });
  expect(applyPlanEdit(changed, wire, { ...edit, originalSource: source })).toEqual({
    ok: false,
    reason: "stale",
  });
  expect(applyPlanEdit(source, wire, { ...edit, originalSource: source })).toEqual({
    ok: true,
    source: source.replace("9 / T0", "1 / T0"),
  });
});

it("rejects shifted spans and same-length header, metadata or prompt changes before writing", () => {
  for (const changed of [
    ` ${source}`,
    source.replace("  Copy  ", "  Edit  "),
    source.replace("3k", "7k"),
    source.replace("@worker`", "@writer`"),
    source.replace("test impl", "test code"),
  ]) {
    expect(
      applyPlanEdit(changed, document, {
        kind: "update-thread",
        threadId: t1,
        changes: { estPeakContext: 100 },
      }),
    ).toEqual({ ok: false, reason: "stale" });
  }
});

it("uses the original source for same-length edits invisible in the parsed metadata", () => {
  const changed = source.replace("<!-- retained -->", "<!-- replaced -->");
  expect(
    applyPlanEdit(changed, document, {
      kind: "update-thread",
      originalSource: source,
      threadId: t1,
      changes: { title: "Build" },
    }),
  ).toEqual({ ok: false, reason: "stale" });
});

it("does not write unknown threads or inject new metadata lines", () => {
  expect(
    applyPlanEdit(source, document, {
      kind: "update-thread",
      threadId: PlanThreadId.make("T2"),
      changes: { title: "Missing" },
    }),
  ).toEqual({ ok: false, reason: "missing_thread" });
  expect(
    applyPlanEdit(source, document, {
      kind: "update-thread",
      threadId: t1,
      changes: { title: "Bad\n**Thread 3: New**" },
    }),
  ).toEqual({ ok: false, reason: "invalid" });
});

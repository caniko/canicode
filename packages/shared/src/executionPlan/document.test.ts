import type { RoutingContext } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { parsePlanDocument } from "./document.ts";

const unconfigured: RoutingContext = {
  catalog: [],
  defaults: [],
  rolesRevision: 0,
  policySnapshot: null,
};

function gate(peak: number, rows = "") {
  return `# Export checks
## Section A: Wave Map
${rows}
## Section E: Final Gate
**Final Thread: Verify export**
- **Wave / Depends On:** 0 / None
- **Run Thread With:** @integrator
- **Review Subagent Model:** @reviewer_standard
- **Owned Files:** src/export.test.ts
- **Est. Peak Context:** ${peak}
\`\`\`text
Objective: Check the exported data.
Files to Edit/Create: src/export.test.ts
Read-Only Reference Files & Symbols: src/export.ts
Verification Commands: pnpm test export
End-of-Cycle Review: Fresh-context review with @reviewer_standard, max 2 fix cycles.
\`\`\``;
}

describe("parsePlanDocument", () => {
  it.each([
    [150000, null, null],
    [150001, "warning", "target"],
    [180000, "warning", "handoff"],
    [200000, "error", "stop"],
    [258000, "error", "ceiling"],
    [272000, "error", "ceiling"],
    [272001, "error", "window"],
  ] as const)("reports the strongest budget threshold at %i tokens", (peak, severity, limit) => {
    const source = gate(peak);
    const { diagnostics } = parsePlanDocument(source, unconfigured);
    const issues = diagnostics.filter(({ code }) => code === "budget");
    if (!limit) {
      expect(issues).toEqual([]);
      return;
    }
    expect(issues).toMatchObject([
      {
        threadId: "FINAL",
        field: "estPeakContext",
        severity,
        message: expect.stringContaining(limit),
      },
    ]);
    expect(source.split("\n")[issues[0]!.line - 1]).toContain("Est. Peak Context");
  });

  it("keeps metadata authoritative and reports drift once, before route failures", () => {
    const row = "| Final Thread | 9 / T99 | 2 | 280K | @other | @reviewer_standard |";
    const graph = parsePlanDocument(gate(180000, row), unconfigured);
    expect(graph.analysis.waves).toEqual([["FINAL"]]);
    expect(graph.document.threads[0]).toMatchObject({
      declaredWave: 0,
      dependsOn: [],
      estPeakContext: 180000,
      ownedFiles: ["src/export.test.ts"],
      runRole: "integrator",
    });
    expect(graph.diagnostics).toMatchObject([
      { code: "budget", severity: "warning" },
      { code: "summary", severity: "warning", line: 3, threadId: "FINAL" },
      { code: "role", field: "runModel" },
      { code: "role", field: "reviewModel" },
    ]);
  });

  it("reserves a blocking overflow diagnostic only when the combined count exceeds 256", () => {
    const row = "| Final Thread | 0 / None | 1 | 100K | @integrator | @reviewer_standard |";
    const parse = (count: number) =>
      parsePlanDocument(gate(100000, "| malformed |\n".repeat(count) + row), unconfigured)
        .diagnostics;
    const full = parse(254);
    expect(full).toHaveLength(256);
    expect(full.at(-1)).toMatchObject({ code: "role", field: "reviewModel" });
    for (const overflow of [parse(255), parse(257)]) {
      expect(overflow).toHaveLength(256);
      expect(overflow.filter(({ field }) => field === "diagnostics")).toHaveLength(1);
      expect(overflow.at(-1)).toMatchObject({
        code: "limit",
        field: "diagnostics",
        severity: "error",
      });
    }
  });
});

import {
  DEFAULT_BUDGET,
  ModelRoleId,
  PlanThreadId,
  type ThreadKind,
  type ThreadNode,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { globsOverlap, normalizeRepoPath, validateOwnership } from "./ownership.ts";

describe("normalizeRepoPath", () => {
  it("preserves display case but compares NFC, folded, repository-relative paths", () => {
    expect(normalizeRepoPath(".\\SRC//./Cafe\u0301/Straße.ts")).toEqual({
      ok: true,
      display: "SRC/Café/Straße.ts",
      key: "src/café/strasse.ts",
      isGlob: false,
    });
  });

  it.each([
    "",
    "  ",
    ".",
    "./",
    "src/.",
    "src\\",
    "..",
    "../a",
    "src/../a",
    "src\\..\\a",
    "/etc/passwd",
    "\\root",
    "//host/share",
    "\\\\host\\share",
    "C:\\file",
    "./C:file",
    "~/file",
    "a\0b",
    "a\nb",
    "a\u007fb",
  ])("rejects %j", (raw) => {
    expect(normalizeRepoPath(raw).ok).toBe(false);
  });

  it("limits files by UTF-8 bytes and patterns by Unicode characters", () => {
    const file = "é".repeat(2048);
    const glob = "😀".repeat(255) + "?";
    expect(normalizeRepoPath(file).ok).toBe(true);
    expect(normalizeRepoPath(file + "x").ok).toBe(false);
    expect(normalizeRepoPath(glob)).toMatchObject({ ok: true, isGlob: true });
    expect(normalizeRepoPath(glob + "x").ok).toBe(false);
  });
});

describe("globsOverlap", () => {
  it.each([
    ["src/*.ts", "src/a?.ts", /^src\/a[^/]\.ts$/u],
    ["src/a*", "src/*b", /^src\/a[^/]*b$/u],
    ["src/**/a.ts", "src/a.ts", /^src\/a\.ts$/u],
    ["**/test?.ts", "src/lib/*.ts", /^src\/lib\/test[^/]\.ts$/u],
    ["**", "**", /^[^/]+(?:\/[^/]+)*$/u],
    [".*", "*", /^\.[^/]+$/u],
    ["SRC\\?.ts", "src/😀.ts", /^src\/😀\.ts$/u],
    ["?.ts", "ß.ts", /^ß\.ts$/u],
    ["ss/?", "ß/ß", /^ss\/ß$/u],
    ["ss?", "ßß", /^ssß$/u],
    ["??/?", "J\u030C/ß", /^J\u030C\/ß$/u],
    ["* ", " *", /^ .*\S.* $/u],
    ["cafe*\u0301", "cafe*\u0301", /^cafe.+\u0301$/u],
  ] as const)("finds a concrete witness for %s and %s", (a, b, expected) => {
    const result = globsOverlap(a, b, { remainingStates: 250_000 });
    expect(result.overlaps).toBe(true);
    expect(result.witness).toMatch(expected);
    expect(normalizeRepoPath(result.witness!)).toMatchObject({ ok: true, isGlob: false });
  });

  it("keeps a concrete witness within the byte limit when folding increases its size", () => {
    const file = "Ⱥ".repeat(2048);
    const result = globsOverlap("*", file, { remainingStates: 250_000 });
    expect(result).toEqual({ overlaps: true, witness: file });
  });

  it.each([
    ["src/a.ts", "src/ab.ts"],
    ["src/*.ts", "src/nested/a.ts"],
    ["src/?.ts", "src/ab.ts"],
    ["a/**/bc", "a/abc"],
    ["**/*.ts", "**/*.js"],
    ["a/*/b", "a/b"],
  ])("keeps %s and %s disjoint", (a, b) => {
    expect(globsOverlap(a, b, { remainingStates: 250_000 })).toEqual({ overlaps: false });
  });

  it("distinguishes unsupported syntax and exhausted search from proven disjointness", () => {
    const budget = { remainingStates: 1 };
    for (const pattern of ["[ab].ts", "{a,b}", "!(a)", "foo/***/bar"]) {
      expect(globsOverlap(pattern, "a.ts", budget).unsupported).toBe(true);
    }
    expect(globsOverlap("**/a", "a", budget).budgetExceeded).toBe(true);
    expect(budget.remainingStates).toBe(0);
  });
});

type ThreadSpec = {
  files: string[];
  refs?: string[];
  kind?: ThreadKind;
  after?: number[];
  wave?: number;
};

function validate(...specs: ThreadSpec[]) {
  const threads = specs.map((spec, i): ThreadNode => ({
    id: PlanThreadId.make(`T${i + 1}`),
    kind: spec.kind ?? "micro",
    ownedFiles: spec.files,
    readOnlyRefs: spec.refs ?? [],
    dependsOn: (spec.after ?? []).map((n) => PlanThreadId.make(`T${n}`)),
    declaredWave: spec.wave ?? 0,
    section: "C",
    displayLabel: "Worker",
    title: "Edit files",
    estPeakContext: 1,
    runWhy: "Implement",
    reviewWhy: "Check",
    prompt: "Edit the specified files.",
    runRole: ModelRoleId.make("worker_standard"),
    reviewRole: ModelRoleId.make("reviewer_standard"),
    reviewFresh: true,
  }));
  const span = { start: 0, end: 1, line: 1 };
  const sourceMap = {
    sectionA: span,
    threads: threads.map((_, i) => ({
      header: span,
      section: span,
      metadata: span,
      prompt: span,
      fields: { ownedFiles: { ...span, line: 10 + i }, readOnlyRefs: { ...span, line: 20 + i } },
    })),
  };
  const waves = Array.from(Map.groupBy(threads, (t) => t.declaredWave ?? 0))
    .sort(([a], [b]) => a - b)
    .map(([, wave]) => wave.map((t) => t.id));
  return validateOwnership(
    { title: "Plan", budget: DEFAULT_BUDGET, roles: [], threads, sourceMap },
    {
      edges: threads.flatMap((t) => t.dependsOn.map((from) => ({ from, to: t.id }))),
      waves,
      initialFrontier: waves[0]!,
      criticalPath: [],
      maxParallelism: Math.max(...waves.map((wave) => wave.length)),
    },
  );
}

describe("validateOwnership", () => {
  it.each(["micro", "contract", "merge", "gate"] as const)("enforces %s file counts", (kind) => {
    const five = ["a", "b", "c", "d", "e"];
    const empty = validate({ kind, files: [] });
    expect(empty).toMatchObject([{ code: "ownership", severity: "error" }]);
    expect(validate({ kind, files: five })).toEqual([]);
    expect(validate({ kind, files: [...five, "f"] })).toMatchObject([{ code: "ownership" }]);
  });

  it("locates invalid writes, duplicates, obstructions and read/write collisions", () => {
    const diagnostics = validate({
      files: ["../escape", "src/é", "SRC\\e\u0301", "src/é/b.ts", "config"],
      refs: ["./CONFIG"],
    });
    expect(diagnostics).toMatchObject([
      { code: "ownership", field: "ownedFiles", line: 10 },
      { code: "ownership", field: "ownedFiles", line: 10 },
      { code: "ownership", field: "ownedFiles", line: 10 },
      { code: "ownership", field: "readOnlyRefs", line: 20 },
    ]);
  });

  it("rejects a read-only file used as a directory even without owned files", () => {
    expect(validate({ kind: "gate", files: [], refs: ["src/a/b.ts", "SRC/a"] })).toMatchObject([
      { code: "ownership", severity: "error", field: "ownedFiles", line: 10 },
      { code: "ownership", severity: "error", field: "readOnlyRefs", line: 20 },
    ]);
  });

  it("allows ordered reuse in either source order, shared reads and sibling file names", () => {
    expect(
      validate(
        { files: ["src/a.ts"], after: [2], wave: 2 },
        { files: ["middle"], after: [3], wave: 1 },
        { files: ["SRC/a.ts"], refs: ["info"] },
        { files: ["src/ab.ts"], refs: ["info"] },
        { files: ["src/a.ts"], after: [1], wave: 3 },
      ),
    ).toEqual([]);
  });

  it("checks incomparable writers across waves, including file/directory conflicts", () => {
    const diagnostics = validate(
      { files: ["src/a", "src/café.ts"] },
      { files: ["other"] },
      { files: ["SRC/a/b.ts", "src/cafe\u0301.ts"], after: [2], wave: 1 },
    );
    expect(diagnostics).toHaveLength(2);
    for (const diagnostic of diagnostics) {
      expect(diagnostic).toMatchObject({
        code: "conflict",
        severity: "error",
        threadId: "T3",
        relatedIds: ["T1"],
        line: 12,
      });
    }
  });

  it("blocks patterns for Prepare while reporting concrete Preview conflicts", () => {
    const diagnostics = validate(
      { files: ["src/**/a?.ts", "[abc].ts"] },
      { files: ["src/lib/ab.ts"] },
    );
    expect(diagnostics).toMatchObject([
      { code: "glob", severity: "error" },
      { code: "glob", severity: "error" },
      { code: "conflict", message: expect.stringContaining("src/lib/ab.ts") },
    ]);
  });

  it("reports a segment obstruction even when the glob and file cannot match exactly", () => {
    expect(validate({ files: ["src/*"] }, { files: ["src/a/b.ts"] })).toMatchObject([
      { code: "glob" },
      { code: "conflict", message: expect.stringContaining("at src/a.") },
    ]);
  });

  it("stops at 250,000 states across the document but still checks concrete files", () => {
    const specs = [..."abcde"].map((suffix) => ({ files: ["?*".repeat(120) + suffix] }));
    const diagnostics = validate(...specs, { files: ["shared"] }, { files: ["shared"] });
    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        code: "glob",
        severity: "error",
        message: expect.stringContaining("250,000"),
      }),
    );
    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        code: "conflict",
        threadId: "T7",
        relatedIds: ["T6"],
      }),
    );
  });
});

import { BUILTIN_MODEL_ROLES, DEFAULT_BUDGET, Pin, ProviderInstanceId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { generatePlanningPrompt, type PlanningPromptConfig } from "./prompt.ts";
import { scanPlan } from "./scan.ts";

const instanceId = ProviderInstanceId.make("local");
const config = {
  roles: BUILTIN_MODEL_ROLES,
  budget: { ...DEFAULT_BUDGET, target: 120001, handoff: 160002, stop: 190003 },
  reviewPolicy: {
    freshContext: true,
    inputs: ["acceptance", "ownedDiff", "testOutput"],
    maxPasses: 1,
    maxFixCycles: 2,
  },
  handoffMaxWords: 250,
  goal: 'quoted "{{repoContext}}" $&\r\n## Section A',
  repoContext: "${goal}\n```text\n{{catalog}}",
  catalog: [
    { instanceId, model: "z/run", efforts: ["medium"], reviewEfforts: [], apiKey: "private-value" },
    { instanceId, model: "a/check", efforts: [], reviewEfforts: ["high"] },
  ],
  policy: [
    { role: BUILTIN_MODEL_ROLES[3], pin: Pin.make([instanceId, "a/check", "high"]) },
    { role: BUILTIN_MODEL_ROLES[0], pin: Pin.make([instanceId, "z/run", "medium"]) },
    { role: BUILTIN_MODEL_ROLES[2], pin: Pin.make([instanceId, "not-advertised", "low"]) },
    { role: BUILTIN_MODEL_ROLES[1], pin: Pin.make([instanceId, "z/run", "unlisted"]) },
  ],
} as const;

it("serializes only advertised routing data deterministically without expanding input text", () => {
  const prompt = generatePlanningPrompt(config);
  expect(prompt).toBe(
    generatePlanningPrompt({
      ...config,
      catalog: [...config.catalog].reverse(),
      roles: [...config.roles].reverse(),
      policy: [...config.policy].reverse(),
    }),
  );
  expect(prompt).toContain(`goal: ${JSON.stringify(config.goal)}\n`);
  expect(prompt).toContain(`repoContext: ${JSON.stringify(config.repoContext)}\n`);
  expect(prompt).toContain(
    'catalog: {"run":[["local","z/run","medium"]],"review":[["local","a/check","high"]]}',
  );
  expect(prompt).toContain(`policy: ${JSON.stringify([config.policy[1], config.policy[0]])}`);
  expect(prompt).not.toMatch(/\r|private-value|not-advertised|unlisted/);
  for (const [label, value] of Object.entries(config.budget)) {
    expect(prompt).toContain(`${label} ${value}`);
  }
});

it("round-trips the actual five-section example with matching summary, pins and review instructions", () => {
  const prompt = generatePlanningPrompt(config);
  const example = prompt.split("\nExample:\n")[1];
  expect(example).toBeDefined();
  const plan = scanPlan(example!);
  expect(plan.diagnostics).toEqual([]);
  expect(plan.summary.map((row) => row.id)).toEqual(["T0", "T1", "SI1", "FINAL"]);
  expect(plan.threads.map((thread) => thread.section)).toEqual(["B", "C", "D", "E"]);
  expect(plan.threads[0]?.runModel).toEqual(config.policy[1].pin);
  expect(plan.threads.slice(1).map((thread) => thread.runHint?.role)).toEqual([
    "worker_standard",
    "integrator",
    "integrator",
  ]);
  for (const thread of plan.threads) {
    expect(thread.reviewModel).toEqual(config.policy[0].pin);
    expect(thread.filesToEditCreate).toEqual(thread.ownedFiles);
    expect(thread.endOfCycleReview).toMatchObject({ modelMatches: true, maxFixCycles: 2 });
  }
});

it("uses complete supplied triples without a role assignment or inferred effort", () => {
  const pin = Pin.make([instanceId, "vendor/solver-2.1", "xhigh"]);
  const prompt = generatePlanningPrompt({ ...config, catalog: [pin], policy: [] });
  const plan = scanPlan(prompt);
  expect(plan.diagnostics).toEqual([]);
  expect(plan.summary.map((row) => row.id)).toEqual(["T0", "T1", "SI1", "FINAL"]);
  for (const thread of plan.threads) {
    expect(thread.runModel).toEqual(pin);
    expect(thread.reviewModel).toEqual(pin);
  }
});

it("keeps a blocked review effort separate from eligible pins, even for a hidden model", () => {
  const role = BUILTIN_MODEL_ROLES[3];
  const catalog = [{ instanceId, model: "a/check", efforts: ["high"] }];
  const eligible = { ...config, catalog, policy: [] };
  const blocked = generatePlanningPrompt({
    ...eligible,
    policy: [{ role, pin: Pin.make([instanceId, "a/check", "xhigh"]) }],
  });
  const hidden = generatePlanningPrompt({
    ...eligible,
    unavailableRoles: [{ role, effort: "xhigh" }],
  });
  expect(blocked).not.toEqual(generatePlanningPrompt(eligible));
  expect(hidden).toEqual(blocked);
  expect(blocked).toContain('blockedReviewers: [{"role":"reviewer_standard","effort":"xhigh"}]');
  expect(blocked).toContain('"review":[["local","a/check","high"]]');
  expect(blocked).toContain("policy: []");
  expect(scanPlan(blocked).threads.map((thread) => thread.reviewHint?.role)).toEqual(
    Array(4).fill(role),
  );
});

it("keeps a model-only catalog and its policy without inventing allowed efforts", () => {
  const prompt = generatePlanningPrompt({
    ...config,
    catalog: [{ instanceId, model: "a/check" }],
  });
  expect(prompt).toContain('"models":[{"instanceId":"local","model":"a/check"}]');
  expect(prompt).toContain(`policy: ${JSON.stringify([config.policy[0]])}`);
  expect(prompt).not.toContain("z/run");
  expect(scanPlan(prompt).threads.every((thread) => !thread.reviewModel)).toBe(true);
});

it("never invents a model or lets a catalog value break out of a fence", () => {
  for (const catalog of [
    [],
    [{ instanceId, model: "a/check" }],
    [{ instanceId, model: "unsafe|name\n```", efforts: ["high"] }],
  ]) {
    const inputs: PlanningPromptConfig = { ...config, catalog };
    const plan = scanPlan(generatePlanningPrompt(inputs));
    expect(plan.diagnostics).toEqual([]);
    expect(plan.threads.map((thread) => thread.reviewHint?.role)).toEqual(
      Array(4).fill("reviewer_standard"),
    );
  }
});

it("keeps reading unrestricted and guardrails opt-in", () => {
  const prompt = generatePlanningPrompt(config);
  expect(prompt).toContain("Reading is unrestricted");
  expect(prompt).toContain("Guardrails are opt-in");
  expect(prompt).toContain(
    "Read-Only Reference Files & Symbols (starting points; read any other relevant file without asking)",
  );
  expect(prompt).not.toContain("Context & Compaction Guardrails");
});

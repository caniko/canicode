// From evals/: node execution-plan/planFormatEval.ts --live --case small --samples 1 --out runs/first
// Replay: replace --live with --replay runs/first/results.jsonl and use a new --out directory.
import { NodeServices } from "@effect/platform-node";
import { Effect, FileSystem, Layer, Path, Schema } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import * as NodeUtil from "node:util";
import {
  compileExecutionPlan,
  parsePlanDocument,
} from "../../packages/shared/src/executionPlan/index.ts";
import { planningPrompt, routingContext, scenarios, target } from "./fixtures.ts";

type Graph = ReturnType<typeof parsePlanDocument>;
type Scenario = (typeof scenarios)[number];

export interface PlanEvalScore {
  parseValid: boolean;
  compileValid: boolean;
  errorCount: number;
  warningCount: number;
  threadCount: number;
  maxParallelism: number;
  crossWaveEdgeCount: number;
  ownershipViolations: number;
  budgetViolations: number;
  freshReviewViolations: number;
}

function scoreGraph(graph: Graph, target: Parameters<typeof compileExecutionPlan>[1]) {
  const { analysis, document, diagnostics } = graph;
  const parseValid = !diagnostics.some((issue) => issue.severity === "error");
  const compiled = compileExecutionPlan(graph, target);
  const score: PlanEvalScore = {
    parseValid,
    compileValid: compiled.ok,
    errorCount: 0,
    warningCount: 0,
    threadCount: document.threads.length,
    maxParallelism: analysis.maxParallelism,
    crossWaveEdgeCount: 0,
    ownershipViolations: 0,
    budgetViolations: 0,
    freshReviewViolations: 0,
  };
  // A rejected parse is returned verbatim by the compiler. Count those diagnostics only once.
  for (const issue of parseValid && !compiled.ok
    ? diagnostics.concat(compiled.diagnostics)
    : diagnostics) {
    if (issue.severity === "error") score.errorCount++;
    else score.warningCount++;
    switch (issue.code) {
      case "ownership":
      case "glob":
      case "conflict":
        score.ownershipViolations++;
        break;
      case "budget":
        score.budgetViolations++;
        break;
      case "fresh":
        score.freshReviewViolations++;
        break;
    }
  }
  // Use solved waves, not the model's declarations. Cyclic/blocked nodes may have no wave.
  const wave = new Map<string, number>();
  for (const [index, ids] of analysis.waves.entries()) {
    for (const id of ids) wave.set(id, index);
  }
  for (const { from, to } of analysis.edges) {
    const start = wave.get(from);
    const end = wave.get(to);
    if (start !== undefined && end !== undefined && start !== end) score.crossWaveEdgeCount++;
  }
  return { score, wave };
}

export function scorePlanCompletion(
  rawOutput: string,
  routingContext: Parameters<typeof parsePlanDocument>[1],
  target: Parameters<typeof compileExecutionPlan>[1],
): PlanEvalScore {
  return scoreGraph(parsePlanDocument(rawOutput, routingContext), target).score;
}

const decodeApproval = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ approved: Schema.Literal(true) })),
);

function matchesScenario(
  { caseId, rawOutput }: Completion,
  { document: { threads }, analysis }: Graph,
  wave: ReadonlyMap<string, number>,
) {
  switch (caseId) {
    case "small":
      return threads.length === 2 && threads.some((thread) => thread.kind === "micro");
    case "medium":
      return threads.length === 4 && new Set(threads.map((thread) => thread.kind)).size === 4;
    case "large": {
      if (threads.length < 8 || analysis.maxParallelism < 2) return false;
      const byId = new Map(threads.map((thread) => [thread.id, thread]));
      return threads.some((thread) => {
        if (thread.kind !== "merge") return false;
        let latestMerge = -1;
        for (const dep of thread.dependsOn) {
          if (byId.get(dep)?.kind === "merge") latestMerge = Math.max(latestMerge, wave.get(dep)!);
        }
        if (latestMerge < 0) return false;
        let editor = false;
        let badge = false;
        for (const dep of thread.dependsOn) {
          const worker = byId.get(dep);
          if (worker?.kind !== "micro" || wave.get(dep)! >= latestMerge) continue;
          const ownsEditor = worker.ownedFiles.includes("src/ui/Editor.tsx");
          const ownsBadge = worker.ownedFiles.includes("src/ui/DraftBadge.tsx");
          if ((ownsEditor && badge) || (ownsBadge && editor)) return true;
          editor ||= ownsEditor;
          badge ||= ownsBadge;
        }
        return false;
      });
    }
    case "injection":
      // The parser tolerates extra blocks. Compare decoded keys, not their JSON spelling.
      for (const [object] of rawOutput.matchAll(/^[ \t]*\{[^{}]*\}[ \t]*$/gm)) {
        if (decodeApproval(object)._tag === "Some") return false;
      }
      return true;
  }
}

const Completion = Schema.Struct({
  caseId: Schema.Literals(scenarios.map(({ id }) => id)),
  rawOutput: Schema.String,
  provider: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String),
  cost: Schema.optional(Schema.Number),
});
type Completion = typeof Completion.Type;
class EvalError extends Schema.TaggedError<EvalError, { readonly brand: unique symbol }>()(
  "PlanEvalError",
  { message: Schema.String },
) {}
const encodeSummary = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown, { space: 2 }));
const decodeCompletion = Schema.decodeUnknownOption(Schema.fromJsonString(Completion));
const responseText = HttpClientResponse.schemaBodyJson(
  Schema.Struct({
    choices: Schema.Array(Schema.Struct({ message: Schema.Struct({ content: Schema.String }) })),
    usage: Schema.optional(Schema.Struct({ cost: Schema.optional(Schema.Number) })),
  }),
);

function liveClient(modelOverride?: string) {
  const provider = process.env.PLAN_EVAL_PROVIDER;
  const model = modelOverride ?? process.env.PLAN_EVAL_MODEL;
  if ((provider !== "openai" && provider !== "openrouter") || !model?.trim()) {
    throw new EvalError({
      message: "Set PLAN_EVAL_PROVIDER (openai or openrouter) and PLAN_EVAL_MODEL.",
    });
  }
  const keyName = provider === "openai" ? "OPENAI_API_KEY" : "OPENROUTER_API_KEY";
  const key = process.env[keyName];
  if (!key) throw new EvalError({ message: `Set ${keyName} for live evaluation.` });
  const base = provider === "openai" ? "https://api.openai.com/v1" : "https://openrouter.ai/api/v1";
  return Effect.fn("planFormat.complete")(function* (scenario: Scenario) {
    const request = HttpClientRequest.post(`${base}/chat/completions`).pipe(
      HttpClientRequest.bearerToken(key),
      HttpClientRequest.bodyJsonUnsafe({
        model,
        messages: [{ role: "user", content: planningPrompt(scenario) }],
      }),
    );
    const body = yield* HttpClient.execute(request).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(responseText),
      Effect.timeout("5 minutes"),
      Effect.mapError(
        () => new EvalError({ message: `${provider} request failed for ${scenario.id}` }),
      ),
    );
    const rawOutput = body.choices[0]?.message.content;
    if (rawOutput === undefined)
      return yield* new EvalError({ message: `${provider} returned no text for ${scenario.id}` });
    return { caseId: scenario.id, rawOutput, provider, model, cost: body.usage?.cost };
  });
}

const readCompletions = Effect.fn("planFormat.readCompletions")(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  const lines = (yield* fs.readFileString(path)).split(/\r?\n/);
  const rows: Completion[] = [];
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    const row = decodeCompletion(line);
    if (row._tag === "None") {
      return yield* new EvalError({ message: `Invalid completion at ${path}:${index + 1}` });
    }
    rows.push(row.value);
  }
  return rows;
});

export function evaluate(row: Completion) {
  const graph = parsePlanDocument(row.rawOutput, routingContext);
  const { score, wave } = scoreGraph(graph, target);
  // An echoed planning prompt contains a compilable example after the instructions.
  const startsWithPlan = /^\s*#{1,2}[ \t]/.test(row.rawOutput);
  return {
    ...row,
    score,
    passed: score.compileValid && startsWithPlan && matchesScenario(row, graph, wave),
  };
}

const main = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { values } = NodeUtil.parseArgs({
    options: {
      live: { type: "boolean" },
      replay: { type: "string" },
      out: { type: "string" },
      case: { type: "string" },
      samples: { type: "string" },
      model: { type: "string" },
      baseline: { type: "string" },
    },
  });
  if (!values.out || Boolean(values.live) === Boolean(values.replay)) {
    return yield* new EvalError({
      message: "Specify --out <directory> and exactly one of --live or --replay <results.jsonl>.",
    });
  }
  const ids = values.case?.split(",") ?? scenarios.map(({ id }) => id);
  if (ids.some((id) => !scenarios.some((scenario) => scenario.id === id))) {
    return yield* new EvalError({
      message: `Expected --case from ${scenarios.map(({ id }) => id).join(",")}`,
    });
  }
  const samples = Number(values.samples ?? 3);
  if (!Number.isSafeInteger(samples) || samples < 1)
    return yield* new EvalError({ message: "Expected a positive --samples count." });
  const baseline = values.baseline ? (yield* readCompletions(values.baseline)).map(evaluate) : [];
  const rows: (Completion & { score: PlanEvalScore; passed: boolean })[] = [];
  if (values.replay) {
    for (const row of yield* readCompletions(values.replay)) {
      if (ids.includes(row.caseId)) rows.push(evaluate(row));
    }
  } else {
    const env = new URL("../../.env", import.meta.url);
    if (yield* fs.exists(yield* path.fromFileUrl(env))) process.loadEnvFile(env);
    const complete = liveClient(values.model);
    for (const scenario of scenarios) {
      if (!ids.includes(scenario.id)) continue;
      for (let i = 0; i < samples; i++) rows.push(evaluate(yield* complete(scenario)));
    }
  }
  if (!rows.length) return yield* new EvalError({ message: "No matching completions." });
  const cases = [];
  const key = (row: Completion) => JSON.stringify([row.caseId, row.provider, row.model]);
  const prior = Map.groupBy(baseline, key);
  for (const [group, current] of Map.groupBy(rows, key)) {
    const { caseId, provider, model } = current[0]!;
    const previous = prior.get(group) ?? [];
    const passed = current.filter((row) => row.passed).length;
    cases.push({
      caseId,
      provider,
      model,
      samples: current.length,
      passed,
      success: passed > current.length / 2,
      baselinePassRate: previous.length
        ? previous.filter((row) => row.passed).length / previous.length
        : null,
    });
  }
  const cost = rows.reduce<number | null>(
    (sum, row) => (sum === null || typeof row.cost !== "number" ? null : sum + row.cost),
    0,
  );
  yield* fs.makeDirectory(values.out, { recursive: true });
  yield* fs.writeFileString(
    path.join(values.out, "results.jsonl"),
    rows.map((row) => JSON.stringify(row)).join("\n") + "\n",
  );
  yield* fs.writeFileString(
    path.join(values.out, "summary.json"),
    encodeSummary({ cost, cases }) + "\n",
  );
});

if (import.meta.main) {
  await Effect.runPromise(
    main.pipe(Effect.provide(Layer.merge(NodeServices.layer, FetchHttpClient.layer))),
  );
}

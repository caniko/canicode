import {
  type CatalogModel,
  type CompiledThread,
  type ModelHint,
  type ModelRoleAssignment,
  ModelRoleId,
  type ModelSelection,
  type ParseDiagnostic,
  type PlanDocument,
  type PlanThreadId,
  type ProviderOptionSelection,
  type RoutingContext,
  type ThreadNode,
} from "@t3tools/contracts";

import { createModelSelection } from "../model.ts";

type Side = "run" | "review";

export interface BuiltInRoleDefinition {
  readonly id: ModelRoleId;
  readonly side: Side;
  readonly preferredEffort: "high" | "xhigh";
}

const architect = ModelRoleId.make("contract_architect");
const standard = ModelRoleId.make("worker_standard");
const complex = ModelRoleId.make("worker_complex");
const integrator = ModelRoleId.make("integrator");
const reviewer = ModelRoleId.make("reviewer_standard");
const adversarial = ModelRoleId.make("reviewer_adversarial");

export const BUILT_IN_ROLES: readonly BuiltInRoleDefinition[] = [
  { id: architect, side: "run", preferredEffort: "xhigh" },
  { id: standard, side: "run", preferredEffort: "high" },
  { id: complex, side: "run", preferredEffort: "xhigh" },
  { id: integrator, side: "run", preferredEffort: "xhigh" },
  { id: reviewer, side: "review", preferredEffort: "high" },
  { id: adversarial, side: "review", preferredEffort: "xhigh" },
];

const definitions = new Map(BUILT_IN_ROLES.map((role) => [role.id, role]));

// The parser needs inference before it can construct a ThreadNode with both required IDs.
type RoleInput = Pick<ThreadNode, "kind" | "runHint" | "reviewHint"> &
  Partial<Pick<ThreadNode, "runRole" | "reviewRole">>;

export function inferRoleFromThread(thread: ThreadNode, side: Side): ModelRoleId;
export function inferRoleFromThread(thread: RoleInput, side: Side): ModelRoleId;
export function inferRoleFromThread(thread: RoleInput, side: Side): ModelRoleId {
  const hint = thread[`${side}Hint`];
  const explicit = thread[`${side}Role`] ?? hint?.role;
  if (explicit) return explicit;
  const extra = hintEffort(hint) === "xhigh";
  if (side === "review") return extra ? adversarial : reviewer;
  if (thread.kind === "contract") return architect;
  if (thread.kind === "micro") return extra ? complex : standard;
  return integrator;
}

type Route = Pick<CompiledThread, "run" | "review" | "runWhy" | "reviewWhy">;
export type Routes = ReadonlyMap<PlanThreadId, Route>;

function reasoningOption(model: CatalogModel) {
  let conventional;
  for (const option of model.optionDescriptors) {
    if (option.type !== "select" || option.role === "mode") continue;
    if (model.optionId !== undefined) {
      if (option.id === model.optionId) return option;
      continue;
    }
    if (option.role === "reasoning") return option;
    if (option.id === "thinking" || option.id === "effort" || option.id === "reasoningEffort") {
      conventional = option;
    }
  }
  return conventional;
}

function selectionWithEffort(
  model: CatalogModel,
  optionId: string,
  effort: string,
  project: ModelSelection | undefined,
) {
  const options: ProviderOptionSelection[] = [];
  if (project?.options?.length || model.defaultOptions?.length) {
    for (const descriptor of model.optionDescriptors) {
      if (descriptor.id === optionId) continue;
      const entry =
        project?.options?.find(({ id }) => id === descriptor.id) ??
        model.defaultOptions?.find(({ id }) => id === descriptor.id);
      if (!entry) continue;
      const supported =
        descriptor.type === "boolean"
          ? typeof entry.value === "boolean"
          : descriptor.options.some(({ id }) => id === entry.value);
      if (supported) options.push(entry);
    }
  }
  options.push({ id: optionId, value: effort });
  return createModelSelection(model.instanceId, model.model, options);
}

function tier(text: string) {
  return /(?<![\w-])(?:off|auto|minimal|low|medium|high|xhigh|max(?!\s+\d))(?![\w-])/i
    .exec(text)?.[0]
    .toLowerCase();
}

function hintEffort(hint: ModelHint | undefined) {
  return hint?.effort ?? (hint && tier(hint.raw));
}

function promptReviewTier(prompt: string) {
  const heading = /^[ \t>*_`-]*(?:(#{1,6})[ \t*_`-]*)?End-of-Cycle Review\b/im.exec(prompt);
  if (!heading) return undefined;
  const body = prompt.slice(heading.index + heading[0].length);
  const depth = heading[1]?.length ?? 1;
  const end = body.search(new RegExp(`^[ \\t]*#{1,${depth}}[ \\t]`, "m"));
  const section = end < 0 ? body : body.slice(0, end);
  // A contrast with a worker's model is not a request to use it for review.
  const instructions = section.replace(
    /\b(?:do not|don['’]t|never)\s+(?:use|inherit|run)\b.*?(?:\.(?=\s|$)|[;,\n]|$)/gim,
    "",
  );
  for (const [spec] of instructions.matchAll(/`[^`\n]+`/g)) {
    if (!/\s/.test(spec)) continue;
    const effort = tier(spec);
    if (effort) return effort;
  }
  return tier(instructions);
}

export function resolveRoutes(
  document: PlanDocument,
  context: RoutingContext,
): { routes: Routes; diagnostics: readonly ParseDiagnostic[] } {
  const routes = new Map<PlanThreadId, Route>();
  const diagnostics: ParseDiagnostic[] = [];
  const customSides = new Map<ModelRoleId, Side>();
  const overrides = new Map(document.roles.map(({ role, pin }) => [role, pin]));
  const defaults = new Map(context.defaults.map(({ role, pin }) => [role, pin]));

  for (const [index, thread] of document.threads.entries()) {
    const source = document.sourceMap.threads[index]!;
    function error(code: "role" | "effort" | "fresh", field: string, message: string, fix: string) {
      const span = field === "prompt" ? source.prompt : (source.fields[field] ?? source.metadata);
      diagnostics.push({
        code,
        severity: "error",
        line: span.line,
        column: 1,
        threadId: thread.id,
        field,
        message,
        fix,
      });
      return undefined;
    }

    function resolveSide(
      side: Side,
      requested: string | undefined,
    ): ModelRoleAssignment | undefined {
      const role = inferRoleFromThread(thread, side);
      const definition = definitions.get(role);
      const assignedSide = definition?.side ?? customSides.get(role);
      if (assignedSide && assignedSide !== side) {
        return error(
          "role",
          `${side}Role`,
          `${role} is a ${assignedSide} role, not a ${side} role.`,
          `Use a separate role ID for ${side}.`,
        );
      }
      if (!assignedSide) customSides.set(role, side);

      const field = `${side}Model` as const;
      const explicit = thread[field];
      const override = overrides.get(role);
      const pin = explicit ?? override ?? defaults.get(role);
      const missing = !pin && context.unavailableRoles?.find((saved) => saved.role === role);
      if (missing) {
        return error(
          "role",
          field,
          `The saved model for ${role} at ${missing.effort} is unavailable.`,
          "Remap this role explicitly.",
        );
      }
      const project = pin ? undefined : context.projectDefault;
      const instanceId = pin ? pin[0] : project?.instanceId;
      const slug = pin ? pin[1] : project?.model;
      const preferred = definition?.preferredEffort;
      const effort = pin?.[2] ?? requested ?? preferred;
      const model = context.catalog.find((m) => m.instanceId === instanceId && m.model === slug);
      if (!model) {
        return error(
          "role",
          field,
          slug
            ? `${instanceId} does not advertise ${slug}.`
            : `No model is configured for ${role}.`,
          `Pin ${role} to an available provider instance and exact model ID.`,
        );
      }
      if (!explicit && requested && requested !== effort) {
        return error(
          "effort",
          field,
          `${role} is configured for ${effort}, but the thread requests ${requested}.`,
          `Pin ${role} to a model and effort matching the thread's ${side} tier.`,
        );
      }
      const option = reasoningOption(model);
      const allowed = side === "review" ? model.reviewEfforts : model.efforts;
      if (
        !effort ||
        (context.policyRequired && effort === "auto") ||
        (allowed !== undefined && !allowed.includes(effort)) ||
        !option?.options.some((choice) => choice.id === effort)
      ) {
        return error(
          "effort",
          field,
          `${model.model} cannot use ${effort ?? "an unspecified effort"} for ${role}.`,
          "Choose a policy-allowed reasoning choice ID advertised by this model.",
        );
      }
      return {
        role,
        source: explicit ? "thread" : override ? "plan" : "workspace",
        selection: selectionWithEffort(model, option.id, effort, project),
        effort,
        freshContext: true,
      };
    }

    const before = diagnostics.length;
    if (thread.reviewFresh !== true) {
      error("fresh", "reviewFresh", "Review requires a fresh context.", "Set reviewFresh to true.");
    }
    const reviewEffort = hintEffort(thread.reviewHint);
    const header = reviewEffort ?? thread.reviewModel?.[2];
    const requested = header && promptReviewTier(thread.prompt);
    if (requested && requested !== header) {
      error(
        "role",
        "prompt",
        `End-of-Cycle Review requests ${requested}, but Review Subagent Model specifies ${header}.`,
        "Use the same review tier in the header and prompt.",
      );
    }
    const run = resolveSide("run", hintEffort(thread.runHint));
    const review = resolveSide("review", reviewEffort);
    if (run && review && diagnostics.length === before) {
      routes.set(thread.id, { run, review, runWhy: thread.runWhy, reviewWhy: thread.reviewWhy });
    }
  }
  return { routes, diagnostics };
}

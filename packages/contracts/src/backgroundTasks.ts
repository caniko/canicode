import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";

export const BackgroundTaskWork = Schema.Struct({
  kind: Schema.Literal("workspace-environment"),
  operation: Schema.Literals(["approve", "reload", "export"]),
  cwd: TrimmedNonEmptyString,
  canonicalCwd: TrimmedNonEmptyString,
  providerRoot: Schema.optional(TrimmedNonEmptyString),
  approvalApplied: Schema.optional(Schema.Boolean),
  problem: Schema.optional(
    Schema.Literals(["changed", "allow-failed", "resolution-failed", "busy"]),
  ),
});
export type BackgroundTaskWork = typeof BackgroundTaskWork.Type;

export const BackgroundTaskSnapshot = Schema.Struct({
  taskId: TrimmedNonEmptyString,
  status: Schema.Literals(["running", "cancelling", "succeeded", "failed", "cancelled"]),
  startedAtMs: Schema.Int,
  finishedAtMs: Schema.optional(Schema.Int),
  work: BackgroundTaskWork,
});
export type BackgroundTaskSnapshot = typeof BackgroundTaskSnapshot.Type;

import * as Schema from "effect/Schema";
import { ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const WorkspaceEnvironmentStatusKind = Schema.Literals([
  "absent",
  "not-allowed",
  "denied",
  "ready",
  "error",
]);
export type WorkspaceEnvironmentStatusKind = typeof WorkspaceEnvironmentStatusKind.Type;

export const WorkspaceEnvironmentSource = Schema.Literals(["approved-local", "borrowed-provider"]);
export type WorkspaceEnvironmentSource = typeof WorkspaceEnvironmentSource.Type;

const RcRevision = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const ReviewText = Schema.String.check(Schema.isMaxLength(8_192));

export const WorkspaceEnvironmentReview = Schema.Struct({
  rcPath: TrimmedNonEmptyString,
  rcRevision: RcRevision,
  rcPreview: ReviewText,
  truncated: Schema.Boolean,
  providerRcPath: Schema.optional(TrimmedNonEmptyString),
  matchesProvider: Schema.optional(Schema.Boolean),
  diffPreview: Schema.optional(ReviewText),
  diffTruncated: Schema.optional(Schema.Boolean),
});
export type WorkspaceEnvironmentReview = typeof WorkspaceEnvironmentReview.Type;

export const WorkspaceEnvironmentSnapshot = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  canonicalCwd: TrimmedNonEmptyString,
  providerRoot: Schema.optional(TrimmedNonEmptyString),
  status: WorkspaceEnvironmentStatusKind,
  source: Schema.optional(WorkspaceEnvironmentSource),
  generation: Schema.optional(Schema.String),
  rcPath: Schema.optional(TrimmedNonEmptyString),
  reason: Schema.optional(Schema.String),
  cancelled: Schema.optional(Schema.Literal(true)),
  resolvedAtMs: Schema.optional(Schema.Int),
  canApprove: Schema.Boolean,
  review: Schema.optional(WorkspaceEnvironmentReview),
});
export type WorkspaceEnvironmentSnapshot = typeof WorkspaceEnvironmentSnapshot.Type;

export const WorkspaceEnvironmentReloadInput = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  providerRoot: Schema.optional(TrimmedNonEmptyString),
  threadId: Schema.optional(ThreadId),
});
export type WorkspaceEnvironmentReloadInput = typeof WorkspaceEnvironmentReloadInput.Type;

export const WorkspaceEnvironmentGetStatusInput = WorkspaceEnvironmentReloadInput.mapFields(
  (fields) => ({ ...fields, includeReview: Schema.optional(Schema.Boolean) }),
);
export type WorkspaceEnvironmentGetStatusInput = typeof WorkspaceEnvironmentGetStatusInput.Type;

export const WorkspaceEnvironmentApproveInput = WorkspaceEnvironmentReloadInput.mapFields(
  (fields) => ({
    ...fields,
    expectedRcPath: TrimmedNonEmptyString,
    expectedRcRevision: RcRevision,
  }),
);
export type WorkspaceEnvironmentApproveInput = typeof WorkspaceEnvironmentApproveInput.Type;

export class WorkspaceEnvironmentReviewError extends Schema.TaggedError<
  WorkspaceEnvironmentReviewError,
  { readonly brand: unique symbol }
>()("WorkspaceEnvironmentReviewError", {}) {
  override get message() {
    return "Could not read the workspace .envrc for review.";
  }
}

export class WorkspaceEnvironmentApprovalError extends Schema.TaggedError<
  WorkspaceEnvironmentApprovalError,
  { readonly brand: unique symbol }
>()("WorkspaceEnvironmentApprovalError", { reason: Schema.Literals(["changed", "allow-failed"]) }) {
  override get message() {
    return this.reason === "changed"
      ? "The workspace .envrc path or content changed since review. Review it again before approving."
      : "Direnv could not approve the workspace .envrc.";
  }
}

export const isWorkspaceEnvironmentApprovalError = Schema.is(WorkspaceEnvironmentApprovalError);

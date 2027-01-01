import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  COMPOSER_CONTEXT_MAX_RECORDS,
  type OrchestrationMessageContext,
  type ReviewCommentContextRecord,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { upgradeLegacyContextMessage } from "@t3tools/shared/composerContextLegacy";
import {
  formatComposerContextReference,
  reidentifyComposerContext,
} from "@t3tools/shared/composerContextReferences";
import {
  formatReviewCommentContext,
  type ReviewCommentTarget,
} from "@t3tools/shared/reviewCommentFormat";
import { Atom } from "effect/reactivity";

import { randomUUID } from "../platform/native.ts";
import { appAtomRegistry } from "./registry.ts";

/** A review comment waiting in the thread's draft: its chip and the record the chip names. */
export interface PendingReviewComment {
  readonly reference: string;
  readonly record: ReviewCommentContextRecord;
}

const pendingFamily = Atom.family((key: string) =>
  Atom.make<ReadonlyArray<PendingReviewComment>>([]).pipe(
    Atom.keepAlive,
    Atom.withLabel(`nitro:review-comments:${key}`),
  ),
);

export const pendingReviewCommentsRevisionAtom = Atom.make(0).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:pending-review-comments-revision"),
);

const pendingRefsByThreadKey = new Map<string, ScopedThreadRef>();

function setPendingComments(
  ref: ScopedThreadRef,
  next: ReadonlyArray<PendingReviewComment>,
  notifySync: boolean,
): void {
  const atom = pendingReviewCommentsAtom(ref);
  appAtomRegistry.set(atom, next);
  const key = scopedThreadKey(ref);
  if (next.length === 0) {
    pendingRefsByThreadKey.delete(key);
  } else {
    pendingRefsByThreadKey.set(key, ref);
  }
  if (notifySync) {
    appAtomRegistry.set(
      pendingReviewCommentsRevisionAtom,
      appAtomRegistry.get(pendingReviewCommentsRevisionAtom) + 1,
    );
  }
}

export function readPendingReviewCommentRefs(): ReadonlyArray<readonly [string, ScopedThreadRef]> {
  return Array.from(pendingRefsByThreadKey.entries());
}

export function setRemoteReviewComments(
  ref: ScopedThreadRef,
  comments: ReadonlyArray<PendingReviewComment>,
): void {
  setPendingComments(ref, comments, false);
}

/** The review comments the thread's next message carries, as apps/mobile adds them to its draft. */
export function pendingReviewCommentsAtom(ref: ScopedThreadRef) {
  return pendingFamily(JSON.stringify([ref.environmentId, ref.threadId]));
}
/** Adds a comment on `target`; false when the draft already holds as many records as a message can. */
export function addReviewComment(
  ref: ScopedThreadRef,
  target: ReviewCommentTarget,
  comment: string,
): boolean {
  const atom = pendingReviewCommentsAtom(ref);
  const current = appAtomRegistry.get(atom);
  if (current.length >= COMPOSER_CONTEXT_MAX_RECORDS) return false;
  const upgraded = upgradeLegacyContextMessage(formatReviewCommentContext(target, comment));
  const { text, context } = reidentifyComposerContext(upgraded.text, upgraded.records, randomUUID);
  const record = context.records[0];
  if (record?.kind !== "review-comment") return false;
  setPendingComments(
    ref,
    [...current, { reference: text.trim(), record: record as ReviewCommentContextRecord }],
    true,
  );
  return true;
}

/** Adds a pull request's context chip once; false when the draft already holds as many as it can. */
export function addPullRequestContext(
  ref: ScopedThreadRef,
  record: ReviewCommentContextRecord,
): boolean {
  const atom = pendingReviewCommentsAtom(ref);
  const current = appAtomRegistry.get(atom);
  const attached = current.some(
    ({ record: existing }) =>
      existing.pullRequest?.url === record.pullRequest?.url &&
      existing.filePath === record.filePath,
  );
  if (attached) return true;
  if (current.length >= COMPOSER_CONTEXT_MAX_RECORDS) return false;
  setPendingComments(
    ref,
    [...current, { reference: formatComposerContextReference(record), record }],
    true,
  );
  return true;
}

export function removeReviewComment(ref: ScopedThreadRef, contextId: string): void {
  const atom = pendingReviewCommentsAtom(ref);
  setPendingComments(
    ref,
    appAtomRegistry.get(atom).filter((comment) => comment.record.contextId !== contextId),
    true,
  );
}

/**
 * Takes the pending comments for a send: the text with their chips after it, and their records.
 * `restore` puts them back when the send fails.
 */
export function takeReviewComments(ref: ScopedThreadRef, text: string) {
  const atom = pendingReviewCommentsAtom(ref);
  const comments = appAtomRegistry.get(atom);
  if (comments.length === 0) return { text, context: undefined, restore: () => {} };
  setPendingComments(ref, [], false);
  const context: OrchestrationMessageContext = {
    version: 1,
    records: comments.map((comment) => comment.record),
  };
  return {
    text: [text, ...comments.map((comment) => comment.reference)]
      .filter((part) => part.length > 0)
      .join("\n\n"),
    context,
    restore: () => setPendingComments(ref, [...comments, ...appAtomRegistry.get(atom)], true),
  };
}

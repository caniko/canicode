import type { EnvironmentId, OrchestrationV2ThreadTranscript, ThreadId } from "@t3tools/contracts";
import {
  formatCleanedThreadTranscript,
  type FormatCleanedThreadTranscriptOptions,
} from "@t3tools/shared/threadTranscript";
import * as Schema from "effect/Schema";
import type { AtomRegistry } from "effect/reactivity";

import { runAtomCommand, squashAtomCommandFailure, type AtomCommand } from "./runtime.ts";

export {
  formatCleanedThreadTranscript,
  type FormatCleanedThreadTranscriptOptions,
  type FormattedThreadTranscript,
  type ThreadTranscriptCopyFormat,
} from "@t3tools/shared/threadTranscript";

export type ThreadTranscriptCopyErrorKind = "too_large" | "not_found" | "empty" | "unknown";

class EmptyThreadTranscriptError extends Schema.TaggedError<
  EmptyThreadTranscriptError,
  { readonly brand: unique symbol }
>()("EmptyThreadTranscriptError", { message: Schema.String }) {}

const isEmptyThreadTranscriptError = Schema.is(EmptyThreadTranscriptError);

export function classifyThreadTranscriptCopyError(error: unknown): ThreadTranscriptCopyErrorKind {
  if (isEmptyThreadTranscriptError(error)) return "empty";
  if (typeof error === "object" && error !== null && "reason" in error) {
    if (error.reason === "thread_transcript_too_large") return "too_large";
    if (error.reason === "thread_not_found") return "not_found";
  }
  return "unknown";
}

export function createThreadTranscriptCopy(
  registry: AtomRegistry.AtomRegistry,
  orchestrationEnvironment: {
    readonly threadTranscript: AtomCommand<
      { readonly environmentId: EnvironmentId; readonly input: { readonly threadId: ThreadId } },
      OrchestrationV2ThreadTranscript,
      unknown
    >;
  },
) {
  async function fetchThreadTranscript(environmentId: EnvironmentId, threadId: ThreadId) {
    const result = await runAtomCommand(
      registry,
      orchestrationEnvironment.threadTranscript,
      { environmentId, input: { threadId } },
      { reportFailure: false },
    );
    if (result._tag === "Failure") throw squashAtomCommandFailure(result);
    return result.value;
  }

  async function fetchCleanedThreadTranscript({
    environmentId,
    threadId,
    ...options
  }: FormatCleanedThreadTranscriptOptions & {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
  }) {
    const transcript = await fetchThreadTranscript(environmentId, threadId);
    const formatted = formatCleanedThreadTranscript(transcript, options);
    if (formatted.includedItemCount === 0) {
      throw new EmptyThreadTranscriptError({ message: "The cleaned thread transcript is empty." });
    }
    return formatted;
  }

  return { fetchThreadTranscript, fetchCleanedThreadTranscript };
}

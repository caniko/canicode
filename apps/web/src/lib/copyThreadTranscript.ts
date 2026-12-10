import {
  classifyThreadTranscriptCopyError,
  createThreadTranscriptCopy,
  formatCleanedThreadTranscript,
  type FormatCleanedThreadTranscriptOptions,
  type FormattedThreadTranscript,
} from "@t3tools/client-runtime/state/thread-transcript";
import type { EnvironmentId, OrchestrationV2ThreadTranscript, ThreadId } from "@t3tools/contracts";
import { msg } from "gt-react";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { writeTextToClipboard } from "../hooks/useCopyToClipboard";
import { m } from "../i18n/messages";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { orchestrationEnvironment } from "../state/orchestration";

const { fetchThreadTranscript, fetchCleanedThreadTranscript } = createThreadTranscriptCopy(
  appAtomRegistry,
  orchestrationEnvironment,
);

export { fetchThreadTranscript };

const emptyTranscript = Symbol("empty transcript");

function transcriptText({ text, includedItemCount }: FormattedThreadTranscript): string {
  if (includedItemCount === 0) throw emptyTranscript;
  return text;
}

async function writePendingText(text: Promise<string>): Promise<boolean> {
  const clipboard = navigator.clipboard;
  if (typeof ClipboardItem === "undefined" || typeof clipboard?.write !== "function") {
    return text.then((value) => writeTextToClipboard(value));
  }

  // Start the write inside the click, before the transcript arrives, for Safari's activation check.
  const blob = text.then((value) => new Blob([value], { type: "text/plain" }));
  const write = async () => clipboard.write([new ClipboardItem({ "text/plain": blob })]);
  const [prepared, written] = await Promise.allSettled([blob, write()]);
  if (prepared.status === "rejected") throw prepared.reason;
  if (written.status === "rejected") throw written.reason;
  return true;
}

export async function copyThreadTranscript(
  input: FormatCleanedThreadTranscriptOptions & {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly prefetched?:
      | OrchestrationV2ThreadTranscript
      | Promise<OrchestrationV2ThreadTranscript>
      | undefined;
  },
): Promise<boolean> {
  const { prefetched, ...options } = input;
  try {
    const copied = await (prefetched === undefined
      ? writePendingText(fetchCleanedThreadTranscript(options).then(transcriptText))
      : prefetched instanceof Promise
        ? writePendingText(
            prefetched.then((transcript) =>
              transcriptText(formatCleanedThreadTranscript(transcript, options)),
            ),
          )
        : writeTextToClipboard(transcriptText(formatCleanedThreadTranscript(prefetched, options))));
    if (!copied) throw emptyTranscript;
  } catch (error) {
    const kind = error === emptyTranscript ? "empty" : classifyThreadTranscriptCopyError(error);
    toastManager.add(
      stackedThreadToast(
        kind === "empty"
          ? { type: "info", title: m(msg("Nothing to copy in this thread yet.")) }
          : {
              type: "error",
              title: m(msg("Couldn't copy the thread transcript")),
              ...(kind === "too_large"
                ? { description: m(msg("This thread transcript exceeds the export size limit.")) }
                : kind === "not_found"
                  ? { description: m(msg("This thread could not be found.")) }
                  : {}),
            },
      ),
    );
    return false;
  }

  toastManager.add(
    stackedThreadToast({
      type: "success",
      title:
        input.format === "ai"
          ? m(msg("Copied AI-friendly thread"))
          : m(msg("Copied human-friendly thread")),
    }),
  );
  return true;
}

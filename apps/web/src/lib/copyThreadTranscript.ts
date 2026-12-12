import {
  classifyThreadTranscriptCopyError,
  createThreadTranscriptCopy,
} from "@t3tools/client-runtime/state/thread-transcript";
import { msg } from "gt-react";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { writeTextToClipboard } from "../hooks/useCopyToClipboard";
import { m } from "../i18n/messages";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { orchestrationEnvironment } from "../state/orchestration";

const { fetchCleanedThreadTranscript } = createThreadTranscriptCopy(
  appAtomRegistry,
  orchestrationEnvironment,
);

async function writePendingText(text: Promise<string>): Promise<void> {
  const clipboard = navigator.clipboard;
  if (typeof ClipboardItem === "undefined" || typeof clipboard?.write !== "function") {
    await writeTextToClipboard(await text);
    return;
  }

  // Start the write inside the click, before the transcript arrives, for Safari's activation check.
  const blob = text.then((value) => new Blob([value], { type: "text/plain" }));
  const write = async () => clipboard.write([new ClipboardItem({ "text/plain": blob })]);
  const [prepared, written] = await Promise.allSettled([blob, write()]);
  if (prepared.status === "rejected") throw prepared.reason;
  if (written.status === "rejected") throw written.reason;
}

export async function copyThreadTranscript(
  input: Parameters<typeof fetchCleanedThreadTranscript>[0],
): Promise<boolean> {
  try {
    await writePendingText(fetchCleanedThreadTranscript(input).then(({ text }) => text));
  } catch (error) {
    const kind = classifyThreadTranscriptCopyError(error);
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

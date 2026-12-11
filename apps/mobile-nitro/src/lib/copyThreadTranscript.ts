import {
  classifyThreadTranscriptCopyError,
  createThreadTranscriptCopy,
} from "@t3tools/client-runtime/state/thread-transcript";
import { msg } from "gt-i18n";

import { m } from "../i18n/messages.ts";
import { t3Platform } from "../platform/native.ts";
import { orchestrationEnvironment } from "../state/orchestration.ts";
import { appAtomRegistry } from "../state/registry.ts";
import { alert } from "../ui/uikit.ts";

const { fetchCleanedThreadTranscript } = createThreadTranscriptCopy(
  appAtomRegistry,
  orchestrationEnvironment,
);

const fetchErrorMessages = {
  too_large: msg("This thread is too large to copy."),
  not_found: msg("This thread no longer exists on the server."),
  empty: msg("This thread has no content to copy."),
  unknown: msg("Could not load the thread transcript. Try again."),
};

export async function copyThreadTranscript(
  input: Parameters<typeof fetchCleanedThreadTranscript>[0],
) {
  let text;
  try {
    ({ text } = await fetchCleanedThreadTranscript(input));
  } catch (error) {
    alert(
      m(msg("Could not copy thread")),
      m(fetchErrorMessages[classifyThreadTranscriptCopyError(error)]),
    );
    return false;
  }
  try {
    t3Platform().copyText(text);
    return true;
  } catch {
    alert(m(msg("Could not copy thread")), m(msg("Could not write to the clipboard. Try again.")));
    return false;
  }
}

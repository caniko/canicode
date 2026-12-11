import {
  classifyThreadTranscriptCopyError,
  createThreadTranscriptCopy,
} from "@t3tools/client-runtime/state/thread-transcript";
import { msg } from "gt-react-native";
import { AccessibilityInfo } from "react-native";

import * as Dialog from "../components/ui/Dialog";
import { m } from "../i18n/messages";
import { appAtomRegistry } from "../state/atom-registry";
import { orchestrationEnvironment } from "../state/orchestration";
import { tryCopyTextWithHaptic } from "./copyTextWithHaptic";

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
    Dialog.alert(
      m(msg("Could not copy thread")),
      m(fetchErrorMessages[classifyThreadTranscriptCopyError(error)]),
    );
    return false;
  }
  if (!(await tryCopyTextWithHaptic(text, { target: "thread transcript" }))) {
    Dialog.alert(
      m(msg("Could not copy thread")),
      m(msg("Could not write to the clipboard. Try again.")),
    );
    return false;
  }
  AccessibilityInfo.announceForAccessibility(m(msg("Copied")));
  return true;
}

import { installBankedResetPrompts } from "@t3tools/client-runtime/state/operator-requests";
import { msg } from "gt-react-native";
import { AppState } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { connectionAtomRuntime } from "../../connection/runtime";
import { m } from "../../i18n/messages";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentPresentations } from "../../state/presentation";

export function installResetPrompts() {
  return installBankedResetPrompts(connectionAtomRuntime, {
    registry: appAtomRegistry,
    presentations: environmentPresentations.presentationsAtom,
    currentState: () => AppState.currentState ?? null,
    onStateChange: (listener) => {
      const subscription = AppState.addEventListener("change", listener);
      return () => subscription.remove();
    },
    ask: ({ title, message, approve, decline }) => {
      const { promise, resolve } = Promise.withResolvers<"use-one" | "not-now" | null>();
      Dialog.alert(
        title,
        message,
        [
          { text: decline, style: "cancel", onPress: () => resolve("not-now") },
          { text: approve, onPress: () => resolve("use-one") },
        ],
        { cancelable: false, onDismiss: () => resolve(null) },
      );
      return promise;
    },
    onFailure: () => Dialog.alert(m(msg("Could not submit the reset decision."))),
  });
}

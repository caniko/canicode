import { installBankedResetPrompts } from "@t3tools/client-runtime/state/operator-requests";
import { msg } from "gt-i18n";

import { connectionAtomRuntime } from "../../connection/runtime.ts";
import { m } from "../../i18n/messages.ts";
import { currentAppState, onAppStateChange } from "../../platform/deviceSignals.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { alert, showAlert } from "../../ui/uikit.ts";

export function installResetPrompts() {
  return installBankedResetPrompts(connectionAtomRuntime, {
    registry: appAtomRegistry,
    presentations: environmentPresentations.presentationsAtom,
    currentState: currentAppState,
    onStateChange: onAppStateChange,
    ask: async ({ title, message, approve, decline }) => {
      const choice = await showAlert(title, message, [
        { title: decline, style: "cancel" },
        { title: approve, style: "default" },
      ]);
      return choice === 1 ? "use-one" : choice === 0 ? "not-now" : null;
    },
    onFailure: () => alert(m(msg("Could not submit the reset decision.")), ""),
  });
}

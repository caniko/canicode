import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { TerminalGridSize } from "@t3tools/client-runtime/state/terminal";
import type { ScopedThreadRef, TerminalSummary } from "@t3tools/contracts";
import { msg } from "gt-react";

import { m } from "../../i18n/messages";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { terminalEnvironment } from "../../state/terminal";
import {
  knownTerminalSessionsAtom,
  restartingTerminalSessionsAtom,
} from "../../state/terminalSessions";
import { toastManager } from "../ui/toast";

export async function restartWorkspaceShell(
  threadRef: ScopedThreadRef,
  summary: TerminalSummary,
  grid: TerminalGridSize | null,
) {
  const { environmentId, threadId } = threadRef;
  const { terminalId, pid } = summary;
  const restartTerminalCommand = terminalEnvironment.restart;
  if (!appAtomRegistry.get(restartTerminalCommand.permissionAtom(environmentId))) return;
  const restarting = restartingTerminalSessionsAtom(environmentId, threadId);
  if (appAtomRegistry.get(restarting).some((session) => session.target.terminalId === terminalId))
    return;
  const current = appAtomRegistry
    .get(knownTerminalSessionsAtom(environmentId, threadId))
    ?.find((session) => session.target.terminalId === terminalId);
  if (!current?.state.workspaceEnvironment?.stale || current.state.summary?.pid !== summary.pid)
    return;

  appAtomRegistry.update(restarting, (sessions) => [...sessions, current]);
  const result = await runAtomCommand(appAtomRegistry, restartTerminalCommand, {
    environmentId,
    input: { threadId, terminalId, expectedPid: pid ?? undefined, ...grid },
  });
  appAtomRegistry.update(restarting, (sessions) =>
    sessions.filter((session) => session !== current),
  );
  if (result._tag !== "Success" || result.value.status === "error") {
    toastManager.add({ type: "error", title: m(msg("Could not restart the shell.")) });
  }
}

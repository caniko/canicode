import { useAtomValue } from "@effect/atom-react";
import { createAutopilotAtoms } from "@t3tools/client-runtime/state/autopilot";
import {
  isAutopilotOwner,
  type EnvironmentId,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentServerConfigsAtom } from "./server";

export const autopilot = createAutopilotAtoms(connectionAtomRuntime, environmentServerConfigsAtom);

export function useAutopilotOwnership(environmentId: EnvironmentId, threadId: ThreadId | null) {
  return useAtomValue(autopilot.state(environmentId), (state) => {
    if (!threadId || !state) return "free";
    if (state.snapshot === undefined) return "checking";
    return state.snapshot &&
      state.snapshot.status !== "finished" &&
      state.snapshot.members.some(
        (member) => member.threadId === threadId && isAutopilotOwner(member),
      )
      ? "owned"
      : "free";
  });
}

export interface AutopilotRequest {
  readonly environmentId: EnvironmentId;
  readonly threads: readonly ScopedThreadRef[];
}
export const autopilotDialog = Atom.make<AutopilotRequest | null>(null).pipe(Atom.keepAlive);

export function openAutopilot(
  environmentId: EnvironmentId,
  threads: readonly ScopedThreadRef[] = [],
) {
  appAtomRegistry.set(autopilotDialog, { environmentId, threads });
}

export function supportsAutopilot(environmentId: EnvironmentId) {
  return appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.autopilot === true;
}

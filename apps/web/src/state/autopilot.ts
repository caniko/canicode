import { createAutopilotAtoms } from "@t3tools/client-runtime/state/autopilot";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentServerConfigsAtom } from "./server";

export const autopilot = createAutopilotAtoms(connectionAtomRuntime, environmentServerConfigsAtom);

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

import { createAutopilotAtoms } from "@t3tools/client-runtime/state/autopilot";
import { connectionAtomRuntime } from "../connection/runtime.ts";
import { environmentServerConfigsAtom } from "./threadList.ts";

export const autopilot = createAutopilotAtoms(connectionAtomRuntime, environmentServerConfigsAtom);

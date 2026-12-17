import { createAutopilotAtoms } from "@t3tools/client-runtime/state/autopilot";
import { connectionAtomRuntime } from "../connection/runtime";
import { environmentServerConfigsAtom } from "./server";

export const autopilot = createAutopilotAtoms(connectionAtomRuntime, environmentServerConfigsAtom);

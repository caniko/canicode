import { createBackgroundTaskAtoms } from "@t3tools/client-runtime/state/backgroundTasks";
import { connectionAtomRuntime } from "../connection/runtime";
import { environmentServerConfigsAtom } from "./server";

export const backgroundTasks = createBackgroundTaskAtoms(
  connectionAtomRuntime,
  environmentServerConfigsAtom,
);

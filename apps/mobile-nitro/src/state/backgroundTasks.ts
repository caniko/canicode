import { createBackgroundTaskAtoms } from "@t3tools/client-runtime/state/backgroundTasks";
import { connectionAtomRuntime } from "../connection/runtime.ts";
import { environmentServerConfigsAtom } from "./threadList.ts";

export const backgroundTasks = createBackgroundTaskAtoms(
  connectionAtomRuntime,
  environmentServerConfigsAtom,
);

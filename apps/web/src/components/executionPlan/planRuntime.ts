import {
  checkExecutionPlanBindingsCommand,
  deletePreparedExecutionPlanCommand,
  executionPlanContextQueryAtomFamily,
  preparedExecutionPlanQueryAtomFamily,
  preparedExecutionPlansQueryAtomFamily,
  prepareExecutionPlanCommand,
  setExecutionPlanRoleDefaultsCommand,
} from "@t3tools/client-runtime/state/execution-plans";
import { connectionAtomRuntime } from "~/connection/runtime";

export const contextQuery = executionPlanContextQueryAtomFamily(connectionAtomRuntime);
export const snapshotsQuery = preparedExecutionPlansQueryAtomFamily(connectionAtomRuntime);
export const snapshotQuery = preparedExecutionPlanQueryAtomFamily(connectionAtomRuntime);
export const check = checkExecutionPlanBindingsCommand(connectionAtomRuntime);
export const prepare = prepareExecutionPlanCommand(connectionAtomRuntime);
export const remove = deletePreparedExecutionPlanCommand(connectionAtomRuntime);
export const setDefaults = setExecutionPlanRoleDefaultsCommand(connectionAtomRuntime);

import {
  ImportedRunEvidence,
  OrchestratorMcpFailure,
  RunEvidenceImportInput,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import * as RunEvidenceStore from "../../../evidence/RunEvidenceStore.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagement.ThreadManagementService,
  RunEvidenceStore.RunEvidenceStore,
];

const ImportTool = Tool.make("evidence_import", {
  description:
    "Import an existing Fragpipe, Regicide visual, or Veyr run into this thread. Does not launch a runner. Requires full access.",
  parameters: RunEvidenceImportInput,
  success: ImportedRunEvidence,
  failure: OrchestratorMcpFailure,
  dependencies,
})
  .annotate(Tool.Title, "Import run evidence")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const ListTool = Tool.make("evidence_list", {
  description:
    "List this thread’s imported runs and refresh their artifact links. Pass nextBefore as before for older imports.",
  parameters: Schema.Struct({ before: Schema.optionalKey(Schema.String) }),
  success: Schema.Struct({
    runs: Schema.Array(ImportedRunEvidence),
    nextBefore: Schema.optionalKey(Schema.String),
  }),
  failure: OrchestratorMcpFailure,
  dependencies,
})
  .annotate(Tool.Title, "List run evidence")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const EvidenceToolkit = Toolkit.make(ImportTool, ListTool);

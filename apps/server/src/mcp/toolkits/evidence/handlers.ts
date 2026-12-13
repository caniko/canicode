import { OrchestratorMcpFailure, type RunEvidenceImportInput } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as RunEvidenceStore from "../../../evidence/RunEvidenceStore.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { assertFullAccessNamingLink, assertNotLinked } from "../../linkOrigin.ts";
import { assertLiveCaller, readCaller } from "../../threadAccess.ts";
import { EvidenceToolkit } from "./tools.ts";

const callingThread = McpInvocationContext.McpInvocationContext.pipe(
  Effect.flatMap((scope) => McpInvocationContext.requireThreadScope(scope, "Run evidence")),
  Effect.map((scope) => scope.thread.threadId),
);

const handlers = {
  evidence_import: McpToolAccess.actsAsCaller(
    Effect.fn("EvidenceTools.import")(function* (input: RunEvidenceImportInput) {
      const threadId = yield* callingThread;
      const caller = yield* readCaller();
      const message =
        "Run evidence import requires full access to read producer files from the server filesystem.";
      if (caller.scope.runtimeModeCeiling && caller.scope.runtimeModeCeiling !== "full-access") {
        return yield* new OrchestratorMcpFailure({ code: "capability_denied", message });
      }
      yield* assertNotLinked(caller, "import run evidence from the server filesystem");
      yield* assertFullAccessNamingLink(caller, message, "import run evidence");
      const store = yield* RunEvidenceStore.RunEvidenceStore;
      return yield* store.importRun(threadId, input).pipe(
        Effect.mapError(
          (error) =>
            new OrchestratorMcpFailure({
              code:
                error._tag === "RunEvidenceImportError" ? "invalid_request" : "orchestration_error",
              message: error.message,
            }),
        ),
      );
    }),
  ),
  evidence_list: McpToolAccess.readsAsCaller(
    Effect.fn("EvidenceTools.list")(function* (input: { readonly before?: string }) {
      const threadId = yield* callingThread;
      yield* readCaller().pipe(Effect.tap(assertLiveCaller));
      const store = yield* RunEvidenceStore.RunEvidenceStore;
      return yield* store
        .list(threadId, input.before)
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
          ),
        );
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof EvidenceToolkit.tools>;

export const layer = McpToolAccess.toLayer(EvidenceToolkit, handlers);

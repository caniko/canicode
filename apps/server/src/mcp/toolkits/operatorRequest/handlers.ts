import {
  OrchestratorMcpFailure,
  type OperatorRequestError,
  type OperatorRequestRecord,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import {
  LOCAL_OPERATOR_OWNER,
  OperatorRequests,
  OPERATOR_CLI_ISSUER,
} from "../../../operatorRequests/OperatorRequests.ts";
import { assertSameLink } from "../../linkOrigin.ts";
import * as Access from "../../McpToolAccess.ts";
import { readCaller, unavailable, type Caller } from "../../threadAccess.ts";
import {
  OperatorRequestToolkit,
  type OperatorRequestCancelParameters,
  type OperatorRequestCreateParameters,
  type OperatorRequestListParameters,
  type OperatorRequestResolveParameters,
  type OperatorRequestStatusParameters,
} from "./tools.ts";

const missing = () =>
  new OrchestratorMcpFailure({
    code: "invalid_request",
    message: "Operator request was not found.",
  });

const requestFailure = (error: OperatorRequestError) =>
  error.reason === "storage_failed"
    ? unavailable()
    : new OrchestratorMcpFailure({ code: "invalid_request", message: error.message });

type ThreadAction = "read" | "write";

const visible = Effect.fn("mcp.operatorRequest.visible")(function* (
  caller: Caller,
  threadId: ThreadId | undefined,
  action: ThreadAction,
) {
  if (threadId === undefined) {
    return caller.scope.thread === undefined && caller.scope.client?.linked !== true;
  }
  if (caller.scope.thread !== undefined && caller.scope.thread.threadId !== threadId) return false;
  if (
    caller.scope.thread === undefined &&
    caller.scope.client?.localOperator !== true &&
    caller.scope.client?.linked !== true
  )
    return false;
  const thread =
    caller.caller?.id === threadId
      ? caller.caller
      : yield* caller.threads.getThreadShell(threadId).pipe(Effect.mapError(unavailable));
  return (
    thread !== null &&
    thread.deletedAt === null &&
    (caller.scope.client?.linked !== true ||
      thread.linkOrigin?.sessionId === caller.scope.client.sessionId) &&
    (action === "read" || (yield* assertSameLink(caller, thread).pipe(Effect.isSuccess)))
  );
});

const requestScope = (caller: Caller, action: ThreadAction) => ({
  issuerNamespace:
    caller.scope.thread !== undefined
      ? `agent:${caller.scope.thread.threadId}`
      : caller.scope.client?.localOperator === true
        ? OPERATOR_CLI_ISSUER
        : `oauth:${caller.scope.client?.sessionId ?? ""}`,
  issuerGrantId: caller.scope.thread?.providerSessionId,
  ownerPrincipal:
    caller.scope.thread !== undefined || caller.scope.client?.linked === true
      ? null
      : caller.scope.client?.localOperator === true
        ? LOCAL_OPERATOR_OWNER
        : (caller.scope.client?.sessionId ?? null),
  allowThread: (threadId: ThreadId) => visible(caller, threadId, action),
});

export const layer = Access.toLayer(
  OperatorRequestToolkit,
  Effect.gen(function* () {
    const requests = yield* OperatorRequests;
    const withPrivateReceipt = Effect.fn("mcp.operatorRequest.withPrivateReceipt")(function* (
      record: OperatorRequestRecord,
      caller: Caller,
    ) {
      if (
        caller.scope.toolPolicy === "operator-request-create" ||
        caller.scope.client?.linked === true ||
        record.receipt === undefined
      )
        return record;
      const origin = caller.scope.thread;
      if (origin !== undefined) {
        if (
          origin.threadId !== record.threadId ||
          origin.operatorRequestRunId === undefined ||
          origin.operatorRequestRunId !== record.runId ||
          origin.providerSessionId !== record.issuerGrantId
        )
          return record;
      } else if (record.threadId !== undefined && caller.scope.client?.localOperator !== true) {
        return record;
      }
      const privateReceipt = yield* requests
        .readPrivateReceipt(record)
        .pipe(Effect.mapError(requestFailure));
      return privateReceipt === undefined ? record : { ...record, privateReceipt };
    });
    const lookup = Effect.fn("mcp.operatorRequest.lookup")(function* (
      input: typeof OperatorRequestStatusParameters.Type,
      caller: Caller,
      action: ThreadAction,
    ) {
      const threadId = input.threadId ?? caller.scope.thread?.threadId;
      if (threadId !== undefined && !(yield* visible(caller, threadId, action))) {
        return yield* missing();
      }
      return yield* requests
        .status({ ...input, threadId }, requestScope(caller, action))
        .pipe(Effect.mapError(requestFailure));
    });
    return {
      t3_operator_request: Access.createsOperatorRequest(
        (input: typeof OperatorRequestCreateParameters.Type, caller) =>
          Effect.gen(function* () {
            const { summary, prompt, ...request } = input;
            const threadId = request.threadId ?? caller.scope.thread?.threadId;
            const runId = caller.scope.thread?.operatorRequestRunId;
            if (
              caller.scope.thread !== undefined &&
              (threadId !== caller.scope.thread.threadId ||
                runId === undefined ||
                runId !== caller.caller?.activeRunId)
            ) {
              return yield* new OrchestratorMcpFailure({
                code: "parent_not_active",
                message: "Agents can create operator requests only in their own active thread run.",
              });
            }
            if (!(yield* visible(caller, threadId, "write"))) {
              return yield* new OrchestratorMcpFailure({
                code: "capability_denied",
                message: "This credential cannot create operator requests for that target.",
              });
            }
            return yield* requests
              .create(
                {
                  ...request,
                  ...(threadId === undefined ? {} : { threadId }),
                  ...(runId == null ? {} : { runId }),
                  reason: prompt ? `${summary}\n\n${prompt}` : summary,
                },
                requestScope(caller, "write"),
              )
              .pipe(
                Effect.mapError(requestFailure),
                Effect.flatMap((record) => withPrivateReceipt(record, caller)),
              );
          }),
      ),
      t3_operator_request_status: Access.reads(
        (input: typeof OperatorRequestStatusParameters.Type) =>
          readCaller().pipe(
            Effect.flatMap((caller) =>
              lookup(input, caller, "read").pipe(
                Effect.flatMap((record) => withPrivateReceipt(record, caller)),
              ),
            ),
          ),
      ),
      t3_operator_request_list: Access.reads((input: typeof OperatorRequestListParameters.Type) =>
        Effect.gen(function* () {
          const caller = yield* readCaller();
          const threadId = input.threadId ?? caller.scope.thread?.threadId;
          if (threadId !== undefined && !(yield* visible(caller, threadId, "read"))) {
            return yield* missing();
          }
          return yield* requests
            .listPending(
              {
                threadId,
                kind: input.kind,
                includeTerminal: input.pending !== true,
              },
              requestScope(caller, "read"),
            )
            .pipe(Effect.mapError(requestFailure));
        }),
      ),
      t3_operator_request_resolve: Access.decidesOperatorRequest(
        "resolve",
        (input: typeof OperatorRequestResolveParameters.Type, caller) =>
          requests
            .resolve(
              { ...input, threadId: input.threadId ?? caller.scope.thread?.threadId },
              requestScope(caller, "write"),
            )
            .pipe(Effect.mapError(requestFailure)),
      ),
      t3_operator_request_cancel: Access.decidesOperatorRequest(
        "cancel",
        (input: typeof OperatorRequestCancelParameters.Type, caller) =>
          requests
            .cancel(
              { ...input, threadId: input.threadId ?? caller.scope.thread?.threadId },
              { ...requestScope(caller, "write"), withdrawOwn: caller.scope.thread !== undefined },
            )
            .pipe(Effect.mapError(requestFailure)),
      ),
    };
  }),
);

import type {
  ExecutionPlansCheckResult,
  ExecutionPlanStaleResolutionError,
  ModelRoleAssignment,
  ParseDiagnostic,
} from "@t3tools/contracts";
import { T, Var } from "gt-react";

import { Alert, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogAction,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";

interface PrepareConfirmDialogProps {
  readonly open: boolean;
  readonly graph: ExecutionPlansCheckResult | null;
  readonly warnings: readonly ParseDiagnostic[];
  readonly staleError: Pick<ExecutionPlanStaleResolutionError, "reason" | "detail"> | null;
  readonly submitting: boolean;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}

function Binding({ assignment }: { assignment: ModelRoleAssignment }) {
  const { role, selection, effort } = assignment;
  return (
    <dd className="min-w-0">
      <div className="font-mono text-xs">{role}</div>
      <div>
        <code>{selection.instanceId}</code> · <code>{selection.model}</code>
      </div>
      <div className="flex flex-wrap gap-x-3 text-muted-foreground text-xs">
        <span>
          <T>
            Effort: <Var>{effort}</Var>
          </T>
        </span>
        {selection.options?.map(({ id, value }) => (
          <code key={id}>
            {id}={JSON.stringify(value)}
          </code>
        ))}
      </div>
    </dd>
  );
}

export function PrepareConfirmDialog({
  open,
  graph: check,
  warnings,
  staleError,
  submitting,
  onConfirm,
  onCancel,
}: PrepareConfirmDialogProps) {
  const document = check?.graph?.document;
  const threads = document?.threads ?? [];
  const bindings = new Map(check?.bindings.map((binding) => [binding.threadId, binding]));
  const blocked = check?.diagnostics.some(({ severity }) => severity === "error");
  const resolved =
    threads.length > 0 &&
    threads.length === check?.bindings.length &&
    bindings.size === threads.length &&
    threads.every(({ id, runRole, reviewRole }) => {
      const binding = bindings.get(id);
      return binding?.run.role === runRole && binding.review.role === reviewRole;
    });

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !submitting) onCancel();
      }}
    >
      <DialogPopup showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>
            <T>Prepare plan?</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Preparing saves a frozen snapshot on the server. It does not launch threads or modify
              Git.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel key={staleError?.reason}>
          {staleError && (
            <Alert variant="error">
              <AlertTitle>
                {staleError.reason === "rolesRevision" ? (
                  <T>Model roles changed</T>
                ) : staleError.reason === "policySnapshot" ? (
                  <T>Project policy changed</T>
                ) : (
                  <T>Model bindings changed</T>
                )}
              </AlertTitle>
              <AlertDescription>
                <p className="wrap-anywhere text-foreground">{staleError.detail}</p>
                <p className="text-foreground">
                  <T>Cancel and check the plan again before preparing it.</T>
                </p>
              </AlertDescription>
            </Alert>
          )}
          {(blocked || !resolved) && !staleError && (
            <Alert variant="error">
              <AlertTitle>
                {blocked ? (
                  <T>Fix the plan errors and check again before preparing.</T>
                ) : (
                  <T>Check the plan to resolve all model bindings.</T>
                )}
              </AlertTitle>
            </Alert>
          )}
          {warnings.length > 0 && (
            <Alert variant="warning">
              <AlertTitle>
                <T>Warnings</T>
              </AlertTitle>
              <AlertDescription>
                <ul className="space-y-2 wrap-anywhere text-foreground">
                  {warnings.map(({ code, threadId, line, column, message, fix }) => (
                    <li key={`${threadId}:${line}:${column}:${code}:${message}`}>
                      <p>
                        {threadId && <strong>{threadId} · </strong>}
                        <T>
                          Line <Var>{line}</Var>, column <Var>{column}</Var>
                        </T>
                      </p>
                      <p>{message}</p>
                      {fix && <p>{fix}</p>}
                    </li>
                  ))}
                </ul>
              </AlertDescription>
            </Alert>
          )}
          <div className="space-y-2 wrap-anywhere text-sm">
            <h3 className="font-semibold">{document?.title}</h3>
            <ul className="divide-y">
              {threads.map(({ id, title }) => {
                const binding = bindings.get(id);
                return (
                  <li key={id} className="space-y-2 py-3">
                    <h4 className="font-medium">
                      {id} · {title}
                    </h4>
                    {binding && (
                      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2">
                        <dt>
                          <T>Run</T>
                        </dt>
                        <Binding assignment={binding.run} />
                        <dt>
                          <T>Review</T>
                        </dt>
                        <Binding assignment={binding.review} />
                      </dl>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" disabled={submitting} onClick={onCancel}>
            <T>Cancel</T>
          </Button>
          <DialogAction
            disabled={submitting || !!staleError || blocked || !resolved}
            onClick={() => onConfirm()}
          >
            {submitting ? <T>Preparing…</T> : <T>Prepare plan</T>}
          </DialogAction>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

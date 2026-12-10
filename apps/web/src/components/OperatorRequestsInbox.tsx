import { Link } from "@tanstack/react-router";
import { type OperatorRequestKind } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { usePendingOperatorRequests } from "~/state/operatorRequests";
import { buildThreadRouteParams } from "~/threadRoutes";
import {
  OperatorRequestCard,
  operatorRequestKindLabels,
  OperatorRequestTime,
} from "./chat/OperatorRequestCard";
import { Button } from "./ui/button";
import { SidebarInset } from "./ui/sidebar";

const kinds = ["vagrant", "agenix", "ops", "custom"] as const;

export function OperatorRequestsInbox() {
  const gt = useGT();
  const m = useMessages();
  const { entries, isPending, hasError, refresh } = usePendingOperatorRequests();
  const [kind, setKind] = useState<OperatorRequestKind | "all">("all");
  const counts = { all: entries.length, vagrant: 0, agenix: 0, ops: 0, custom: 0 };
  for (const { request } of entries) counts[request.kind]++;
  const visible = kind === "all" ? entries : entries.filter(({ request }) => request.kind === kind);

  return (
    <SidebarInset className="h-dvh min-w-0 overflow-hidden">
      <div className="mt-(--workspace-topbar-height) flex min-h-0 flex-1">
        <div className="scrollbar-gutter-both min-w-0 flex-1 overflow-y-auto">
          <div className="mx-auto w-full max-w-3xl space-y-4 px-4 pt-4 pb-6 sm:px-6">
            <header className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h1 className="text-lg font-semibold">{gt`Operator requests`}</h1>
                <p className="text-sm text-muted-foreground">{gt`${{ count: counts.all }} pending`}</p>
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={isPending}
                onClick={refresh}
              >{gt`Refresh`}</Button>
            </header>
            <div
              role="group"
              aria-label={gt`Filter by request kind`}
              className="flex flex-wrap gap-1.5"
            >
              {(["all", ...kinds] as const).map((value) => (
                <Button
                  key={value}
                  type="button"
                  size="sm"
                  variant={kind === value ? "secondary" : "ghost"}
                  aria-pressed={kind === value}
                  onClick={() => setKind(value)}
                >
                  {value === "all" ? gt`All` : m(operatorRequestKindLabels[value])} {counts[value]}
                </Button>
              ))}
            </div>
            {hasError && (
              <p
                role="status"
                className="text-sm text-destructive-foreground"
              >{gt`Could not load requests from every environment.`}</p>
            )}
            {visible.length === 0 && (!hasError || isPending) && (
              <p role="status" className="text-sm text-muted-foreground">
                {isPending
                  ? gt`Loading operator requests…`
                  : kind === "all"
                    ? gt`No pending operator requests.`
                    : gt`No pending ${{ kind: m(operatorRequestKindLabels[kind]) }} requests.`}
              </p>
            )}
            <ul className="space-y-3">
              {visible.map(({ request, environmentId }) => (
                <li key={JSON.stringify([environmentId, request.requestId])}>
                  <OperatorRequestCard
                    environmentId={environmentId}
                    request={request}
                    allowCancel
                    context={
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                        <OperatorRequestTime value={request.createdAt} />
                        {request.threadId && (
                          <Link
                            to="/$environmentId/$threadId"
                            params={buildThreadRouteParams({
                              environmentId,
                              threadId: request.threadId,
                            })}
                            className="font-medium text-foreground underline underline-offset-2"
                          >{gt`Open thread`}</Link>
                        )}
                      </div>
                    }
                  />
                </li>
              ))}
            </ul>
          </div>
        </div>
      </div>
    </SidebarInset>
  );
}

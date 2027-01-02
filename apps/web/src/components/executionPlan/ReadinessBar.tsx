import type { ExecutionPlanGraph, ParseDiagnostic } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useId, useState } from "react";

import { Badge } from "../ui/badge";
import { Button } from "../ui/button";

export interface ReadinessState {
  parsePending: boolean;
  checkPending: boolean;
  stale: boolean;
  inspectorDirty: boolean;
  capabilityAvailable: boolean;
  connected: boolean;
  canOperate: boolean;
  diagnostics: readonly ParseDiagnostic[];
}

export interface ReadinessBarProps {
  graph: ExecutionPlanGraph | null;
  readiness: ReadinessState;
  onJumpToDiagnostic: (diagnostic: ParseDiagnostic) => void;
  onRefreshSummary: () => void;
  onPrepare: () => void;
}

export function ReadinessBar({
  graph,
  readiness,
  onJumpToDiagnostic,
  onRefreshSummary,
  onPrepare,
}: ReadinessBarProps) {
  const gt = useGT();
  const reasonId = useId();
  const [expanded, setExpanded] = useState<ParseDiagnostic["severity"] | null>(null);
  const { diagnostics } = readiness;
  const errors = diagnostics.filter((item) => item.severity === "error");
  const warnings = diagnostics.filter((item) => item.severity === "warning");
  const pending = readiness.parsePending || readiness.checkPending;
  let blocked: string | null = null;
  if (pending) blocked = gt`Checking plan…`;
  else if (!graph || readiness.stale) blocked = gt`Waiting for an up-to-date graph.`;
  else if (errors.length) blocked = gt`Resolve errors before preparing.`;
  else if (readiness.inspectorDirty) blocked = gt`Apply or discard inspector edits.`;
  else if (!readiness.connected) blocked = gt`Reconnect to prepare this plan.`;
  else if (!readiness.capabilityAvailable) blocked = gt`This environment cannot prepare plans.`;
  else if (!readiness.canOperate) blocked = gt`You need permission to operate this plan.`;

  function diagnosticCount(items: ParseDiagnostic[], label: string) {
    const first = items[0];
    if (!first) return <Badge variant="secondary">{label}</Badge>;
    const open = expanded === first.severity;
    return (
      <Badge
        variant={first.severity === "error" ? "error" : "warning"}
        size="control"
        render={<button type="button" aria-expanded={items.length > 1 ? open : undefined} />}
        onClick={() => {
          if (items.length === 1) {
            setExpanded(null);
            onJumpToDiagnostic(first);
          } else {
            setExpanded(open ? null : first.severity);
          }
        }}
      >
        {label}
      </Badge>
    );
  }

  const visible = expanded === "error" ? errors : warnings;
  return (
    <section
      aria-label={gt`Plan readiness`}
      className="space-y-2 border-b pb-2 text-xs tabular-nums"
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        {graph && (
          <>
            <span>{gt`Threads: ${{ count: graph.document.threads.length }}`}</span>
            <span>{gt`Waves: ${{ count: graph.analysis.waves.length }}`}</span>
            <span>{gt`Critical path: ${{ depth: graph.analysis.criticalPath.length }}`}</span>
            <span>{gt`Max parallelism: ${{ count: graph.analysis.maxParallelism }}`}</span>
          </>
        )}
        {diagnosticCount(errors, gt`Errors: ${{ count: errors.length }}`)}
        {diagnosticCount(warnings, gt`Warnings: ${{ count: warnings.length }}`)}
        <div className="ms-auto flex flex-wrap items-center gap-2">
          {diagnostics.some((item) => item.code === "summary") && (
            <Button
              variant="outline"
              size="sm"
              disabled={!graph || pending || readiness.stale || readiness.inspectorDirty}
              onClick={() => onRefreshSummary()}
            >
              {gt`Refresh Wave Map`}
            </Button>
          )}
          <Button
            size="sm"
            disabled={blocked !== null}
            aria-describedby={blocked ? reasonId : undefined}
            onClick={() => onPrepare()}
          >
            {gt`Prepare plan`}
          </Button>
        </div>
      </div>
      {blocked && (
        <p id={reasonId} className="text-end text-muted-foreground">
          {blocked}
        </p>
      )}
      {expanded && visible.length > 1 && (
        <ul className="max-h-48 space-y-1 overflow-y-auto">
          {visible.map((item) => (
            <li
              key={`${item.line}:${item.column}:${item.code}:${item.threadId}:${item.field}:${item.message}`}
            >
              <Button
                size="sm-multiline"
                variant="ghost"
                onClick={() => {
                  setExpanded(null);
                  onJumpToDiagnostic(item);
                }}
              >
                <span className="text-start wrap-anywhere">
                  {gt`Line ${{ line: item.line }}`} {item.threadId} · {item.message}
                </span>
              </Button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

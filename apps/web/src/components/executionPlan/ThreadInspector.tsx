import type {
  CatalogModel,
  ExecutionPlanGraph,
  ModelRoleAssignment,
  Pin,
  PlanThreadId,
  ThreadNode,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { LockKeyholeIcon, XIcon } from "lucide-react";
import { useEffect, useEffectEvent, useState } from "react";

import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Sheet, SheetDescription, SheetHeader, SheetPopup, SheetTitle } from "../ui/sheet";
import { Textarea } from "../ui/textarea";
import type { PlanEdit, PlanPreview, ThreadPatch } from "./types";

export interface ThreadInspectorProps {
  thread: ThreadNode;
  graph: ExecutionPlanGraph & Partial<Pick<PlanPreview, "assignments" | "diagnostics">>;
  catalog: readonly CatalogModel[];
  draftRevision: number;
  open: boolean;
  onApplyPatch: (edit: Extract<PlanEdit, { type: "thread" }>) => void;
  onDirtyChange: (dirty: boolean) => void;
  onClose: () => void;
}

interface Draft {
  base: ThreadNode;
  revision: number;
  title: string;
  dependsOn: readonly PlanThreadId[];
  ownedFiles: string;
  readOnlyRefs: string;
  estPeakContext: string;
  prompt: string;
  runModel: Pin | null;
  reviewModel: Pin | null;
}

function startDraft(thread: ThreadNode, revision: number): Draft {
  return {
    base: thread,
    revision,
    title: thread.title,
    dependsOn: thread.dependsOn,
    ownedFiles: thread.ownedFiles.join("\n"),
    readOnlyRefs: thread.readOnlyRefs.join("\n"),
    estPeakContext: String(thread.estPeakContext),
    prompt: thread.prompt,
    runModel: thread.runModel ?? null,
    reviewModel: thread.reviewModel ?? null,
  };
}

function lines(value: string) {
  return value
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

function equal(a: readonly string[], b: readonly string[]) {
  return a.length === b.length && a.every((value, i) => value === b[i]);
}

function changes(draft: Draft) {
  const { base } = draft;
  const patch: { -readonly [K in keyof ThreadPatch]: ThreadPatch[K] } = {};
  if (draft.title !== base.title) patch.title = draft.title;
  if (!equal(draft.dependsOn, base.dependsOn)) patch.dependsOn = draft.dependsOn;
  for (const key of ["ownedFiles", "readOnlyRefs"] as const) {
    if (draft[key] === base[key].join("\n")) continue;
    const paths = lines(draft[key]);
    if (!equal(paths, base[key])) patch[key] = paths;
  }
  const peak = /^\d+$/.test(draft.estPeakContext) ? Number(draft.estPeakContext) : NaN;
  if (peak !== base.estPeakContext) patch.estPeakContext = peak;
  if (draft.prompt !== base.prompt) patch.prompt = draft.prompt;
  for (const key of ["runModel", "reviewModel"] as const) {
    if (!equal(draft[key] ?? [], base[key] ?? [])) patch[key] = draft[key];
  }
  return patch;
}

function reachable(
  start: readonly PlanThreadId[],
  links: ReadonlyMap<PlanThreadId, readonly PlanThreadId[]>,
) {
  const ids = new Set(start);
  for (const id of ids) {
    for (const next of links.get(id) ?? []) ids.add(next);
  }
  return ids;
}

function relations(
  threads: readonly ThreadNode[],
  id: PlanThreadId,
  dependencies: Draft["dependsOn"],
) {
  const upstream = new Map<PlanThreadId, readonly PlanThreadId[]>();
  const downstream = new Map<PlanThreadId, PlanThreadId[]>();
  for (const thread of threads) {
    upstream.set(thread.id, thread.dependsOn);
    for (const dependency of thread.dependsOn) {
      const children = downstream.get(dependency) ?? [];
      children.push(thread.id);
      downstream.set(dependency, children);
    }
  }
  const before = reachable(dependencies, upstream);
  const after = reachable([id], downstream);
  const peers = threads.filter((other) => !before.has(other.id) && !after.has(other.id));

  // Cutting an edge can also separate a former ancestor from a downstream owner.
  const conflicts: { file: string; from: PlanThreadId; to: PlanThreadId }[] = [];
  const removed = upstream.get(id)?.filter((dep) => !before.has(dep));
  if (removed?.length && after.size > 1) {
    const former = reachable(removed, upstream);
    const owners = new Map<string, PlanThreadId[]>();
    for (const peer of peers) {
      if (!former.has(peer.id)) continue;
      for (const file of peer.ownedFiles) {
        const ids = owners.get(file) ?? [];
        ids.push(peer.id);
        owners.set(file, ids);
      }
    }
    upstream.set(id, dependencies);
    for (const node of threads) {
      if (node.id === id || !after.has(node.id)) continue;
      let ancestors: Set<PlanThreadId> | undefined;
      for (const file of node.ownedFiles) {
        for (const from of owners.get(file) ?? []) {
          ancestors ??= reachable(node.dependsOn, upstream);
          if (!ancestors.has(from)) conflicts.push({ file, from, to: node.id });
        }
      }
    }
  }
  return { after, peers, children: downstream.get(id) ?? [], conflicts };
}

function ModelField({
  label,
  role,
  why,
  pin,
  inherited,
  assignment,
  catalog,
  onChange,
}: {
  label: string;
  role: string;
  why: string;
  pin: Pin | null;
  inherited: Pin | undefined;
  assignment: ModelRoleAssignment | null | undefined;
  catalog: readonly CatalogModel[];
  onChange: (pin: Pin | null) => void;
}) {
  const gt = useGT();
  const fallback: Pin | undefined =
    inherited ??
    (assignment && assignment.source !== "thread"
      ? [assignment.selection.instanceId, assignment.selection.model, assignment.effort]
      : undefined);
  const inheritLabel = gt`Inherit ${{ role }}`;
  const index = catalog.findIndex(
    (model) => model.instanceId === pin?.[0] && model.model === pin[1],
  );
  const selected = catalog[index];
  const efforts = selected?.optionDescriptors.find((option) => option.role === "reasoning");
  return (
    <div className="grid min-w-0 gap-2">
      <h3 className="font-medium">{label}</h3>
      <Select
        value={pin ? index : null}
        onValueChange={(value) => {
          const model = value === null ? undefined : catalog[value];
          if (!model) return onChange(null);
          const reasoning = model.optionDescriptors.find((option) => option.role === "reasoning");
          const options = reasoning?.type === "select" ? reasoning.options : [];
          const defaultId = model.defaultOptions?.find(
            (option) => option.id === reasoning?.id,
          )?.value;
          const effort =
            options.find((option) => option.id === defaultId) ??
            options.find((option) => option.isDefault) ??
            options[0];
          onChange([model.instanceId, model.model, effort?.id ?? ""]);
        }}
      >
        <SelectTrigger aria-label={label}>
          <span className="wrap-anywhere">{pin ? `${pin[0]} / ${pin[1]}` : inheritLabel}</span>
        </SelectTrigger>
        <SelectPopup alignItemWithTrigger={false}>
          <SelectItem value={null}>{inheritLabel}</SelectItem>
          {catalog.map((model, i) => (
            <SelectItem key={`${model.instanceId}/${model.model}`} value={i}>
              <span className="wrap-anywhere">
                {model.instanceId} / {model.model}
              </span>
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
      {pin &&
        (efforts?.type === "select" && efforts.options.length ? (
          <Select
            value={pin[2]}
            onValueChange={(value) => value && onChange([pin[0], pin[1], value])}
          >
            <SelectTrigger aria-label={gt`${{ label }} effort`}>
              <SelectValue>{pin[2]}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {efforts.options.map((option) => (
                <SelectItem value={option.id} key={option.id}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        ) : (
          <Input
            aria-label={gt`${{ label }} effort`}
            placeholder={gt`Effort ID`}
            value={pin[2]}
            aria-invalid={!pin[2].trim() || undefined}
            onChange={(event) => onChange([pin[0], pin[1], event.target.value.trim()])}
          />
        ))}
      {pin?.[2] === "" && (
        <p
          role="alert"
          className="text-xs text-destructive-foreground"
        >{gt`Enter the provider's effort ID.`}</p>
      )}
      {!pin && fallback && (
        <p className="font-mono text-xs wrap-anywhere">
          {fallback[0]} / {fallback[1]} · {fallback[2]}
        </p>
      )}
      {!pin && !fallback && (
        <p className="text-muted-foreground text-xs">{gt`No resolved model for ${{ role }}.`}</p>
      )}
      <p className="whitespace-pre-wrap text-muted-foreground text-xs wrap-anywhere">{why}</p>
    </div>
  );
}

export function ThreadInspector(props: ThreadInspectorProps) {
  return (
    <Sheet
      open={props.open}
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      <InspectorFields key={props.thread.id} {...props} />
    </Sheet>
  );
}

function InspectorFields({
  thread,
  graph,
  catalog,
  draftRevision,
  open,
  onApplyPatch,
  onDirtyChange,
  onClose,
}: ThreadInspectorProps) {
  const gt = useGT();
  const [edits, setDraft] = useState<Draft | null>(null);
  const draft = edits ?? startDraft(thread, draftRevision);
  const patch = changes(draft);
  const dirty = Object.keys(patch).length > 0;
  const stale = draft.revision !== draftRevision;
  if (edits && (!open || (!dirty && stale))) setDraft(null);

  const reportDirty = useEffectEvent(onDirtyChange);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Prepare must stay blocked for the lifetime of unapplied edits.
  useEffect(() => {
    if (!dirty) return;
    reportDirty(true);
    return () => reportDirty(false);
  }, [dirty]);

  // Sheet retains the last popup during its exit transition. Release dirty state outside it.
  if (!open) return <SheetPopup />;

  const { threads, roles, budget } = graph.document;
  const { id } = thread;
  const { after, peers, children, conflicts } = relations(threads, id, draft.dependsOn);
  const wave = graph.analysis.waves.findIndex((group) => group.includes(id));
  const files = patch.ownedFiles ?? draft.base.ownedFiles;
  const fileErrors: string[] = [];
  if (files.length < 1 || files.length > 5) fileErrors.push(gt`Enter 1–5 owned files.`);
  const uniqueFiles = new Set(files);
  if (uniqueFiles.size !== files.length) fileErrors.push(gt`Remove duplicate paths.`);
  for (const file of uniqueFiles) {
    if (/[*?[\]{}]/.test(file))
      fileErrors.push(gt`Use an exact path instead of a glob: ${{ file }}`);
  }
  for (const owner of peers) {
    for (const file of owner.ownedFiles) {
      if (uniqueFiles.has(file)) {
        fileErrors.push(gt`${{ file }} conflicts with ${{ owner: owner.id }}.`);
      }
    }
  }
  for (const { file, from, to } of conflicts) {
    fileErrors.push(gt`${{ from }} and ${{ to }} can now edit ${{ file }} in parallel.`);
  }
  const diagnostics = graph.diagnostics?.filter(
    (item) =>
      (item.threadId === id || item.relatedIds?.includes(id)) &&
      !patch.ownedFiles &&
      (item.code === "glob" ||
        item.code === "ownership" ||
        (item.code === "conflict" && !patch.dependsOn)),
  );
  const invalidFiles =
    fileErrors.length > 0 || diagnostics?.some((item) => item.severity === "error");
  const invalidDependency = draft.dependsOn.some(
    (dep) => after.has(dep) || !threads.some((other) => other.id === dep),
  );
  const peak = patch.estPeakContext ?? draft.base.estPeakContext;
  const invalidPeak = !Number.isSafeInteger(peak);
  const invalid =
    !draft.title.trim() ||
    !draft.prompt.trim() ||
    invalidDependency ||
    invalidPeak ||
    invalidFiles ||
    draft.runModel?.[2] === "" ||
    draft.reviewModel?.[2] === "";
  const assignments = graph.assignments?.[id];

  return (
    <SheetPopup>
      <SheetHeader>
        <SheetTitle>{gt`Thread ${{ id }}`}</SheetTitle>
        <SheetDescription>
          {thread.kind} · {wave < 0 ? gt`Unscheduled` : gt`Wave ${{ number: wave + 1 }}`}
        </SheetDescription>
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <Badge variant={thread.reviewFresh ? "secondary" : "error"}>
            <LockKeyholeIcon aria-hidden />{" "}
            {thread.reviewFresh ? gt`Fresh context locked` : gt`Fresh context required`}
          </Badge>
          {thread.reviewFresh ? gt`Isolated reviewer` : gt`Set reviewFresh to true in the source.`}
        </div>
      </SheetHeader>
      {stale && (
        <div role="alert" className="flex items-center gap-3 border-y bg-muted px-6 py-3 text-sm">
          <span>{gt`The source changed. Reload to discard these edits and use the latest version.`}</span>
          <Button size="sm" variant="outline" onClick={() => setDraft(null)}>{gt`Reload`}</Button>
        </div>
      )}
      <div className="grid min-h-0 flex-1 grid-cols-1 content-start gap-5 overflow-y-auto px-6 pb-6 text-sm wrap-anywhere">
        <label className="grid gap-1.5">
          {gt`Title`}
          <Input
            value={draft.title}
            required
            aria-invalid={!draft.title.trim() || undefined}
            onChange={(event) => setDraft({ ...draft, title: event.target.value })}
          />
          {!draft.title.trim() && (
            <span className="text-xs text-destructive-foreground">{gt`Enter a title.`}</span>
          )}
        </label>
        <div className="grid gap-2">
          <h3>{gt`Depends on`}</h3>
          <div className="flex flex-wrap gap-1.5">
            {draft.dependsOn.map((dep) => (
              <Button
                key={dep}
                variant="outline"
                size="sm"
                aria-label={gt`Remove ${{ dep }}`}
                onClick={() =>
                  setDraft({ ...draft, dependsOn: draft.dependsOn.filter((item) => item !== dep) })
                }
              >
                {dep} <XIcon aria-hidden />
              </Button>
            ))}
            <Select<PlanThreadId>
              value={null}
              onValueChange={(dep) => {
                if (dep) setDraft({ ...draft, dependsOn: [...draft.dependsOn, dep] });
              }}
            >
              <SelectTrigger size="sm" aria-label={gt`Add dependency`}>
                <SelectValue placeholder={gt`Add dependency`} />
              </SelectTrigger>
              <SelectPopup alignItemWithTrigger={false}>
                {threads
                  .filter((other) => other.id !== id && !draft.dependsOn.includes(other.id))
                  .map((other) => (
                    <SelectItem key={other.id} value={other.id} disabled={after.has(other.id)}>
                      <span className="wrap-anywhere">
                        {other.id} · {other.title}
                      </span>
                    </SelectItem>
                  ))}
              </SelectPopup>
            </Select>
          </div>
          {invalidDependency && (
            <p
              role="alert"
              className="text-destructive-foreground"
            >{gt`Remove missing or circular dependencies.`}</p>
          )}
          <p className="text-muted-foreground text-xs">
            {gt`Downstream`}: {children.join(", ") || gt`None`}
          </p>
        </div>
        <div className="grid gap-1.5">
          <div className="flex items-center justify-between">
            <span>
              {gt`Owned files`} <span className="text-xs text-muted-foreground">(1–5)</span>
            </span>
            <Badge variant={invalidFiles ? "error" : "secondary"}>{files.length} / 5</Badge>
          </div>
          <Textarea
            rows={2}
            aria-label={gt`Owned files`}
            placeholder={gt`One path per line`}
            value={draft.ownedFiles}
            aria-invalid={invalidFiles || undefined}
            onChange={(event) => setDraft({ ...draft, ownedFiles: event.target.value })}
          />
          <div aria-live="polite" className="text-xs">
            {fileErrors.map((error) => (
              <p key={error} className="text-destructive-foreground">
                {error}
              </p>
            ))}
            {diagnostics?.map((item) => (
              <p
                key={`${item.line}:${item.column}:${item.message}`}
                className={
                  item.severity === "error"
                    ? "text-destructive-foreground"
                    : "text-muted-foreground"
                }
              >
                {item.message} {item.fix}
              </p>
            ))}
          </div>
        </div>
        <label className="grid gap-1.5">
          {gt`Read-only references`}
          <Textarea
            rows={2}
            placeholder={gt`One reference per line`}
            value={draft.readOnlyRefs}
            onChange={(event) => setDraft({ ...draft, readOnlyRefs: event.target.value })}
          />
        </label>
        <div className="grid gap-1.5">
          <label className="grid gap-1.5">
            {gt`Estimated peak context`}
            <Input
              font="mono"
              inputMode="numeric"
              value={draft.estPeakContext}
              aria-invalid={invalidPeak || undefined}
              onChange={(event) => setDraft({ ...draft, estPeakContext: event.target.value })}
            />
          </label>
          <p aria-live="polite" className="text-xs text-muted-foreground">
            {invalidPeak
              ? gt`Enter a nonnegative whole number of tokens.`
              : peak > budget.ceiling
                ? gt`Above ceiling (${{ ceiling: budget.ceiling }} tokens).`
                : peak > budget.target
                  ? gt`Above target (${{ target: budget.target }} tokens).`
                  : gt`Target: ${{ target: budget.target }} tokens`}
          </p>
        </div>
        <label className="grid gap-1.5">
          {gt`Prompt`}
          <Textarea
            rows={5}
            value={draft.prompt}
            required
            aria-invalid={!draft.prompt.trim() || undefined}
            onChange={(event) => setDraft({ ...draft, prompt: event.target.value })}
          />
          {!draft.prompt.trim() && (
            <span className="text-xs text-destructive-foreground">{gt`Enter a prompt.`}</span>
          )}
        </label>
        <div className="grid gap-4 border-t pt-4">
          <ModelField
            label={gt`Run model`}
            role={thread.runRole}
            why={thread.runWhy}
            pin={draft.runModel}
            inherited={roles.find((role) => role.role === thread.runRole)?.pin}
            assignment={assignments?.run}
            catalog={catalog}
            onChange={(runModel) => setDraft({ ...draft, runModel })}
          />
          <ModelField
            label={gt`Review model`}
            role={thread.reviewRole}
            why={thread.reviewWhy}
            pin={draft.reviewModel}
            inherited={roles.find((role) => role.role === thread.reviewRole)?.pin}
            assignment={assignments?.review}
            catalog={catalog}
            onChange={(reviewModel) => setDraft({ ...draft, reviewModel })}
          />
        </div>
      </div>
      <div className="flex justify-end gap-2 border-t px-6 py-4">
        <Button variant="ghost" onClick={onClose}>
          {dirty ? gt`Discard` : gt`Cancel`}
        </Button>
        <Button
          disabled={!dirty || stale || invalid}
          onClick={() => {
            onApplyPatch({ type: "thread", id, patch, baseRevision: draft.revision });
            onClose();
          }}
        >{gt`Apply changes`}</Button>
      </div>
    </SheetPopup>
  );
}

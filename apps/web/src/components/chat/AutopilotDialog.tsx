import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import { autopilotUnavailable } from "@t3tools/contracts";
import { useNowMinute } from "../../hooks/useNowMinute";
import type {
  AutopilotStart,
  AutopilotSuggestion,
  AutopilotSnapshot,
  AutopilotMember,
  AutopilotControl,
  ThreadId,
  EnvironmentId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import { T, useGT } from "gt-react";
import { useRef, useState } from "react";
import { randomUUID } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { autopilot, autopilotDialog, type AutopilotRequest } from "../../state/autopilot";
import { useProjects, useVisibleThreadShells } from "../../state/entities";
import { useConnectedEnvironmentIds } from "../../state/environments";
import { environmentThreadShells } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Checkbox } from "../ui/checkbox";
import { ListChecksIcon, PlusIcon, ScanTextIcon } from "lucide-react";
import { useLoopModeStore } from "./loopModeStore";

const shellsAtom = Atom.family((request: AutopilotRequest) =>
  Atom.make((get) =>
    request.threads.map((ref) => get(environmentThreadShells.quietThreadShellAtom(ref))),
  ),
);

type Problem = { readonly threadId?: ThreadId | undefined; readonly message: string };
interface Enrollment {
  readonly threadId: ThreadId;
  readonly thread: Pick<
    EnvironmentThreadShell,
    "title" | "projectId" | "latestRun" | "runtimeMode" | "modelSelection" | "providerInstanceId"
  > | null;
  readonly project: string;
  readonly loop: boolean;
}

export function AutopilotForm({
  initial,
  expectedShiftId,
  previous,
  disabled,
  problem,
  onStart,
  onAdd,
  onBack,
}: {
  initial: readonly Enrollment[];
  expectedShiftId: string | null;
  previous: AutopilotSnapshot | null;
  disabled: boolean;
  problem: Problem | null;
  onStart: (input: AutopilotStart) => void;
  onAdd?: ((input: Extract<AutopilotControl, { action: "add" }>) => void) | undefined;
  onBack?: (() => void) | undefined;
}) {
  const gt = useGT();
  const adding = !!onAdd;
  // A concurrent shift change must never convert an add into a new launch or vice versa.
  const [target] = useState({ adding, expectedShiftId });
  const [excluded, setExcluded] = useState(new Set<ThreadId>());
  const [unlimited, setUnlimited] = useState(previous?.deadline === null);
  const [minutes, setMinutes] = useState(() =>
    previous?.deadline
      ? (Date.parse(previous.deadline) - Date.parse(previous.startedAt)) / 60000
      : 360,
  );
  const [slots, setSlots] = useState(previous?.concurrency ?? 2);
  const [ack, setAck] = useState<string | null>(null);
  const submitted = useRef<AutopilotStart | null>(null);
  const selection = initial.filter(({ threadId }) => !excluded.has(threadId));
  const full = selection.some(({ thread }) => thread?.runtimeMode === "full-access");
  const key = JSON.stringify(
    selection.map(({ threadId, thread }) => [
      threadId,
      thread?.projectId,
      thread?.runtimeMode,
      thread?.latestRun?.runId,
    ]),
  );
  if (ack !== null && ack !== key) setAck(null);
  const changed = target.adding !== adding || target.expectedShiftId !== expectedShiftId;
  const ready =
    selection.length > 0 &&
    selection.every(({ thread }) => thread) &&
    !changed &&
    (unlimited || (Number.isSafeInteger(minutes) && minutes >= 1)) &&
    Number.isInteger(slots) &&
    slots >= 1 &&
    slots <= 4 &&
    (!full || ack === key);
  function submit() {
    if (!ready || disabled) return;
    const membership = {
      acknowledgeFullAccess: full && ack === key,
      members: selection.map(({ threadId, thread }) => ({
        threadId,
        projectId: thread!.projectId,
        expectedRunId: thread!.latestRun?.runId ?? null,
        runtimeMode: thread!.runtimeMode,
      })),
    };
    if (onAdd && expectedShiftId) {
      onAdd({ action: "add", shiftId: expectedShiftId, ...membership });
      return;
    }
    const input: AutopilotStart = {
      ...membership,
      scope: "thread",
      expectedShiftId,
      shiftId: submitted.current?.shiftId ?? randomUUID(),
      durationMinutes: unlimited ? null : minutes,
      concurrency: slots,
    };
    if (submitted.current && JSON.stringify(submitted.current) !== JSON.stringify(input)) {
      submitted.current = { ...input, shiftId: randomUUID() };
    } else submitted.current = input;
    onStart(submitted.current);
  }
  return (
    <>
      <DialogPanel>
        {changed && (
          <p role="alert" className="text-sm text-destructive">
            <T>The shift changed. Reopen setup to confirm the new settings.</T>
          </p>
        )}
        {adding ? null : (
          <>
            <div className="grid grid-cols-2 gap-3 text-sm">
              <label className="min-w-0 space-y-1">
                <T>Minutes</T>
                <Input
                  type="number"
                  min={1}
                  value={unlimited ? "" : minutes || ""}
                  disabled={disabled || unlimited}
                  onChange={(event) => setMinutes(Number(event.target.value))}
                />
              </label>
              <label className="min-w-0 space-y-1">
                <T>Parallel turns</T>
                <Input
                  type="number"
                  min={1}
                  max={4}
                  value={slots || ""}
                  disabled={disabled}
                  onChange={(event) => setSlots(Number(event.target.value))}
                />
              </label>
            </div>
            <p className="text-xs text-muted-foreground">
              <T>Parallel turns limits how many threads work at once, not how many you can add.</T>
            </p>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={unlimited}
                disabled={disabled}
                onChange={(event) => {
                  setUnlimited(event.target.checked);
                  setAck(null);
                }}
              />
              <T>No time limit</T>
            </label>
            <p className="text-xs text-muted-foreground">
              {unlimited
                ? gt`Workers can keep using your quota until they finish, get blocked or you stop them.`
                : gt`The deadline stops new turns. Running turns may finish later.`}
            </p>
          </>
        )}
        {selection.map(({ threadId, thread, project, loop }) => (
          <div key={threadId} className="space-y-2 border-t pt-3 text-sm wrap-anywhere">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <p className="font-medium">{thread?.title ?? gt`Thread unavailable`}</p>
                {thread && (
                  <p className="text-xs text-muted-foreground">
                    {project} · {thread.providerInstanceId} / {thread.modelSelection.model} ·{" "}
                    {thread.runtimeMode}
                  </p>
                )}
              </div>
              {selection.length > 1 && (
                <Button
                  variant="ghost"
                  size="xs"
                  disabled={disabled}
                  onClick={() => {
                    setExcluded(new Set(excluded).add(threadId));
                    setAck(null);
                  }}
                >
                  <T>Remove</T>
                </Button>
              )}
            </div>
            {loop && (
              <p role="alert">
                <T>Autopilot will turn off this loop.</T>
              </p>
            )}
            {problem?.threadId === threadId && (
              <p className="text-destructive" role="alert">
                {problem.message}
              </p>
            )}
          </div>
        ))}
        {full && (
          <label className="flex items-start gap-2 rounded-lg border p-3 text-sm">
            <input
              type="checkbox"
              className="mt-1"
              checked={ack === key}
              disabled={disabled}
              onChange={(event) => setAck(event.target.checked ? key : null)}
            />
            <T>I understand these threads keep full access while unattended.</T>
          </label>
        )}
      </DialogPanel>
      <DialogFooter>
        {onBack && (
          <Button variant="outline" onClick={onBack}>
            <T>Back</T>
          </Button>
        )}
        <Button disabled={disabled || !ready} onClick={submit}>
          {adding ? gt`Add to Autopilot` : gt`Start Autopilot`}
        </Button>
      </DialogFooter>
    </>
  );
}

function MemberReport({
  member,
  environmentId,
}: {
  member: AutopilotMember;
  environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const ref = scopeThreadRef(environmentId, member.threadId);
  const thread = useAtomValue(environmentThreadShells.quietThreadShellAtom(ref));
  const { checkpoint, status, reason, turns } = member;
  const label = {
    ready: turns ? gt`Ready` : gt`Not started`,
    running: gt`Running`,
    waiting: gt`Waiting for input`,
    stopped: turns ? gt`Stopped` : gt`Not started`,
    blocked: gt`Blocked`,
    done: gt`Reported done`,
  }[status];
  return (
    <li className="space-y-1 py-3 text-sm wrap-anywhere">
      {thread ? (
        <Link
          to="/$environmentId/$threadId"
          params={buildThreadRouteParams(ref)}
          className="font-medium underline underline-offset-2"
          onClick={closeDialog}
        >
          {thread.title}
        </Link>
      ) : (
        <T>Thread unavailable</T>
      )}
      <p className="text-xs text-muted-foreground">
        {label} · {gt`Turns: ${{ turns }}`}
      </p>
      {reason && <p className="font-medium">{reason}</p>}
      {checkpoint && (
        <>
          <p>{checkpoint.summary}</p>
          {checkpoint.evidence.length > 0 && (
            <details>
              <summary className="cursor-pointer">
                <T>Reported evidence</T>
              </summary>
              <ul className="list-disc pl-5">
                {[...new Set(checkpoint.evidence)].map((text) => (
                  <li key={text}>{text}</li>
                ))}
              </ul>
            </details>
          )}
          {checkpoint.next.length > 0 && (
            <>
              <p className="font-medium">
                <T>Remaining work</T>
              </p>
              <ol className="list-decimal pl-5">
                {[...new Set(checkpoint.next)].map((text) => (
                  <li key={text}>{text}</li>
                ))}
              </ol>
            </>
          )}
        </>
      )}
    </li>
  );
}

function closeDialog() {
  appAtomRegistry.set(autopilotDialog, null);
}

export function SettlementReview({
  rows,
  environmentId,
  reviewing,
  failed,
  canDraft,
  onDraft,
  enrolled,
}: {
  rows: readonly AutopilotSuggestion[];
  environmentId: EnvironmentId;
  reviewing: boolean;
  failed: boolean;
  canDraft: boolean;
  onDraft: (rows: AutopilotSuggestion[]) => void;
  enrolled?: ReadonlySet<ThreadId>;
}) {
  const gt = useGT();
  const labels = {
    settle: gt`Settle`,
    continue: gt`Continue`,
    wait: gt`Wait`,
    review: gt`Review manually`,
  };
  const candidates = canDraft
    ? rows.filter((row) => row.action === "continue" && !enrolled?.has(row.threadId))
    : [];
  return (
    <section className="space-y-3 border-t px-6 py-4">
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
        <h2 className="font-medium">
          <T>Settlement suggestions</T>
        </h2>
        <p role="status" className="text-xs tabular-nums text-muted-foreground">
          {rows.length
            ? gt`${{ count: rows.length }} of ${{ total: rows[0]!.total }} reviewed`
            : reviewing
              ? gt`Reviewing unsettled threads…`
              : !failed && gt`No unsettled threads.`}
        </p>
        {candidates.length > 0 && (
          <Button size="sm" variant="outline" onClick={() => onDraft(candidates)}>
            {gt`Configure shift (${{ count: candidates.length }})`}
          </Button>
        )}
      </div>
      {reviewing && rows.length > 0 && (
        <progress
          aria-label={gt`Settlement suggestions`}
          className="block h-1 w-full appearance-none overflow-hidden rounded-full bg-muted [&::-moz-progress-bar]:bg-primary [&::-webkit-progress-bar]:bg-muted [&::-webkit-progress-value]:bg-primary"
          value={rows.length}
          max={rows[0]!.total}
        />
      )}
      {failed && (
        <p role="alert" className="text-sm text-destructive">
          <T>Review interrupted. Reconnect and try again.</T>
        </p>
      )}
      <ul className="divide-y">
        {rows.map((row) => (
          <li key={row.threadId} className="space-y-1.5 py-3 text-sm wrap-anywhere">
            <div className="flex items-start gap-2">
              <Link
                to="/$environmentId/$threadId"
                params={buildThreadRouteParams(scopeThreadRef(environmentId, row.threadId))}
                className="min-w-0 flex-1 font-medium underline underline-offset-2"
              >
                {row.title || gt`Untitled thread`}
              </Link>
              <span className="rounded-md bg-muted px-2 py-0.5 text-xs font-medium">
                {enrolled?.has(row.threadId) ? gt`Autopilot` : labels[row.action]}
              </span>
            </div>
            <p className="text-muted-foreground">{row.reason}</p>
            <p>{row.next}</p>
          </li>
        ))}
      </ul>
    </section>
  );
}

const priority = { blocked: 0, waiting: 0, done: 1, ready: 2, running: 2, stopped: 2 };

function WorkerPicker({
  environmentId,
  enrolled,
  onPick,
  onBack,
}: {
  environmentId: EnvironmentId;
  enrolled: ReadonlySet<ThreadId>;
  onPick: (threads: ScopedThreadRef[]) => void;
  onBack: () => void;
}) {
  const gt = useGT();
  const now = useNowMinute();
  const projects = useProjects();
  const titles = new Map(
    projects
      .filter((project) => project.environmentId === environmentId)
      .map((project) => [project.id, project.title]),
  );
  const [query, setQuery] = useState("");
  const [selection, setSelection] = useState(new Set<ThreadId>());
  const eligible = useVisibleThreadShells().filter(
    (thread) =>
      thread.environmentId === environmentId &&
      !enrolled.has(thread.id) &&
      !thread.remoteWorking &&
      !autopilotUnavailable(thread.source, effectiveSnoozed(thread, { now })),
  );
  const search = query.trim().toLocaleLowerCase();
  const visible = search
    ? eligible.filter((thread) =>
        [thread.title, titles.get(thread.projectId)].some((text) =>
          text?.toLocaleLowerCase().includes(search),
        ),
      )
    : eligible;
  const selected = eligible.filter((thread) => selection.has(thread.id));
  return (
    <section className="space-y-3 border-t px-6 py-4">
      <Input
        type="search"
        aria-label={gt`Search threads`}
        placeholder={gt`Search threads`}
        value={query}
        onChange={(event) => setQuery(event.target.value)}
      />
      <div className="max-h-[45dvh] divide-y overflow-y-auto">
        {visible.length === 0 && (
          <p className="py-4 text-sm text-muted-foreground">
            <T>No eligible threads found.</T>
          </p>
        )}
        {visible.map((thread) => (
          <label
            key={thread.id}
            className="flex min-h-11 cursor-pointer items-center gap-3 rounded-md px-2 py-2 text-sm hover:bg-muted/50 has-[[data-checked]]:bg-primary/5"
          >
            <Checkbox
              checked={selection.has(thread.id)}
              onCheckedChange={(checked) => {
                const next = new Set(selection);
                if (checked) next.add(thread.id);
                else next.delete(thread.id);
                setSelection(next);
              }}
            />
            <span className="min-w-0 flex-1 wrap-anywhere">
              {thread.title || gt`Untitled thread`}
              <span className="block text-xs text-muted-foreground">
                {titles.get(thread.projectId) ?? gt`No project`} · {thread.runtimeMode}
              </span>
            </span>
          </label>
        ))}
      </div>
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="ghost" onClick={onBack}>
          <T>Back</T>
        </Button>
        <Button
          disabled={!selected.length}
          onClick={() => onPick(selected.map(({ id }) => scopeThreadRef(environmentId, id)))}
        >
          {gt`Configure shift (${{ count: selected.length }})`}
        </Button>
      </div>
    </section>
  );
}

export function AutopilotThread({
  threadRef,
  title,
}: {
  threadRef: ScopedThreadRef;
  title: string;
}) {
  return (
    <AutopilotView
      key={scopedThreadKey(threadRef)}
      request={{ environmentId: threadRef.environmentId, threads: [] }}
      threadRef={threadRef}
      title={title}
    />
  );
}

function AutopilotView({
  request,
  threadRef,
  title,
}: {
  request: AutopilotRequest;
  threadRef?: ScopedThreadRef;
  title?: string;
}) {
  const gt = useGT();
  const { environmentId } = request;
  const server = useAtomValue(autopilot.state(environmentId));
  const connected = useConnectedEnvironmentIds().includes(environmentId);
  const start = useAtomCommand(autopilot.start, { reportFailure: false });
  const control = useAtomCommand(autopilot.control, { reportFailure: false });
  const review = useAtomCommand(autopilot.review, { reportFailure: false });
  const results = useAtomValue(autopilot.reviewState(environmentId));
  const reviewing = results?.status === "running";
  const [reviewPending, setReviewPending] = useState(false);
  const [picking, setPicking] = useState(false);
  const [suggestions, setSuggestions] = useState<ReadonlyMap<ThreadId, AutopilotSuggestion> | null>(
    null,
  );
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [repeat, setRepeat] = useState<AutopilotSnapshot | null>(null);
  const snapshot = server?.snapshot;
  const [selection, setSelection] = useState(request);
  const shells = useAtomValue(shellsAtom(selection));
  const projects = useProjects();
  const loops = useLoopModeStore((state) => state.loops);
  const offline = !connected || snapshot === undefined;
  const disabled = pending || offline || !server?.canOperate;
  const active = snapshot && snapshot.status !== "finished" ? snapshot : null;
  const enrolled = new Set(active?.members.map((member) => member.threadId));
  const canEnroll = !disabled && (!active || (server?.canAdd && active.status !== "draining"));
  const editing =
    snapshot !== undefined &&
    selection.threads.length > 0 &&
    (!active ||
      (server?.canAdd &&
        active.status !== "draining" &&
        selection.threads.some((ref) => !enrolled.has(ref.threadId))));
  const titles = new Map(
    projects
      .filter((item) => item.environmentId === environmentId)
      .map((item) => [item.id, item.title]),
  );
  const initial = selection.threads.map((ref, i) => {
    const suggestion = suggestions?.get(ref.threadId);
    const shell = shells[i];
    const thread =
      shell &&
      shell.threadKind !== "autopilot" &&
      !enrolled.has(shell.id) &&
      (!suggestion ||
        (suggestion.projectId === shell.projectId &&
          suggestion.runtimeMode === shell.runtimeMode &&
          suggestion.expectedRunId === (shell.latestRun?.runId ?? null)))
        ? shell
        : null;
    return {
      thread,
      threadId: ref.threadId,
      project: (thread && titles.get(thread.projectId)) ?? gt`No project`,
      loop: !!loops[scopedThreadKey(ref)],
    };
  });
  async function toggleReview() {
    if (!threadRef || offline || !server?.canReview || reviewPending) return;
    setReviewPending(true);
    setProblem(null);
    const result = await review({
      environmentId,
      input: reviewing
        ? { action: "cancel", reviewId: results.reviewId }
        : { action: "start", threadId: threadRef.threadId },
    });
    setReviewPending(false);
    if (result._tag === "Failure") {
      const error = Option.getOrNull(Cause.findErrorOption(result.cause));
      setProblem({
        message:
          error?._tag === "AutopilotError"
            ? error.message
            : gt`Review interrupted. Reconnect and try again.`,
      });
    }
  }
  function configure(threads: ScopedThreadRef[], rows?: AutopilotSuggestion[]) {
    setSuggestions(rows ? new Map(rows.map((row) => [row.threadId, row])) : null);
    setSelection({ environmentId, threads });
    setPicking(false);
    setRepeat(null);
    setProblem(null);
  }
  async function send(input: AutopilotStart | AutopilotControl) {
    if (disabled) return;
    setPending(true);
    setProblem(null);
    const result =
      "action" in input
        ? await control({ environmentId, input })
        : await start({ environmentId, input });
    setPending(false);
    if (result._tag === "Failure") {
      const error = Option.getOrNull(Cause.findErrorOption(result.cause));
      setProblem(
        error?._tag === "AutopilotError"
          ? error
          : { message: gt`Could not update Autopilot. Check the connection and try again.` },
      );
    } else if ("members" in input) {
      for (const { threadId } of input.members) {
        useLoopModeStore
          .getState()
          .disarm(scopedThreadKey(scopeThreadRef(environmentId, threadId)));
      }
      setSelection({ environmentId, threads: [] });
      setSuggestions(null);
    }
  }
  const running =
    snapshot?.members.filter((member) => member.status === "running" || member.status === "waiting")
      .length ?? 0;
  const deadline = snapshot?.deadline
    ? new Date(snapshot.deadline).toLocaleString(undefined, { timeZoneName: "short" })
    : null;
  const overrun =
    snapshot?.finishedAt && snapshot.deadline
      ? Math.ceil((Date.parse(snapshot.finishedAt) - Date.parse(snapshot.deadline)) / 60000)
      : 0;
  const Title = threadRef ? "h1" : DialogTitle;
  const Description = threadRef ? "p" : DialogDescription;
  const content = (
    <>
      <DialogHeader>
        <Title className="text-lg font-semibold wrap-anywhere">
          {editing
            ? active
              ? gt`Add to Autopilot`
              : gt`Start Autopilot`
            : (title ?? gt`Autopilot`)}
        </Title>
        <Description className="text-sm text-muted-foreground wrap-anywhere">
          {server?.label} ·{" "}
          {editing && !active
            ? gt`Workers follow the Autopilot system prompt and the latest authorized request in each thread.`
            : snapshot
              ? deadline === null
                ? gt`No time limit`
                : gt`Deadline: ${{ deadline }}`
              : gt`Choose threads to start now. Review is optional.`}
        </Description>
        {editing && active && (
          <p className="text-sm text-muted-foreground">
            {active.status === "paused" ? gt`Paused` : gt`Running`} ·{" "}
            {gt`${{ running }} of ${{ slots: active.concurrency }} slots occupied`}
          </p>
        )}
        {threadRef && !editing && !picking && (
          <div className="flex flex-wrap gap-2 pt-2">
            <Button disabled={!canEnroll} onClick={() => setPicking(true)}>
              {active ? <PlusIcon aria-hidden /> : <ListChecksIcon aria-hidden />}
              {active ? gt`Add threads` : gt`Choose threads`}
            </Button>
            {server?.canReview && (
              <Button
                variant="outline"
                disabled={offline || reviewPending || results === undefined}
                onClick={() => void toggleReview()}
              >
                {!reviewing && <ScanTextIcon aria-hidden />}
                {reviewing ? gt`Cancel review` : gt`Review all unsettled threads`}
              </Button>
            )}
          </div>
        )}
        {threadRef && !editing && server?.canReview && (!picking || reviewing) && (
          <p className="text-xs leading-relaxed text-muted-foreground">
            {reviewing && picking && results.rows.length > 0 && (
              <span
                className="mr-2 font-medium tabular-nums text-foreground"
                role="status"
              >{gt`${{ count: results.rows.length }} of ${{ total: results.rows[0]!.total }} reviewed`}</span>
            )}
            {reviewing
              ? gt`Review continues in the background. Suggestions never add workers.`
              : gt`Review uses recent messages and model quota. Nothing starts or settles automatically.`}
          </p>
        )}
        {offline && (
          <p role="status">
            <T>Reconnecting to Autopilot…</T>
          </p>
        )}
        {!offline && !server?.canOperate && (
          <p>
            <T>Read only</T>
          </p>
        )}
        {problem && !problem.threadId && (
          <p role="alert" className="text-destructive">
            {problem.message}
          </p>
        )}
      </DialogHeader>
      {picking && !editing && (
        <WorkerPicker
          environmentId={environmentId}
          enrolled={enrolled}
          onPick={configure}
          onBack={() => setPicking(false)}
        />
      )}
      {editing ? (
        <AutopilotForm
          initial={initial}
          previous={repeat}
          onAdd={active ? send : undefined}
          expectedShiftId={snapshot?.shiftId ?? null}
          problem={problem}
          disabled={!canEnroll}
          onStart={send}
          onBack={
            (threadRef || repeat) && !pending
              ? () => {
                  setSuggestions(null);
                  setRepeat(null);
                  setProblem(null);
                  setSelection({ environmentId, threads: [] });
                }
              : undefined
          }
        />
      ) : (
        !picking &&
        snapshot && (
          <>
            <DialogPanel>
              <p className="text-sm font-medium tabular-nums" role="status">
                {snapshot.status === "draining"
                  ? snapshot.closedBy === "deadline"
                    ? gt`Finishing after deadline`
                    : gt`Finishing current turns`
                  : snapshot.status === "paused"
                    ? gt`Paused`
                    : snapshot.status === "finished"
                      ? gt`Finished`
                      : gt`Running`}
                {" · "}
                {gt`${{ running }} of ${{ slots: snapshot.concurrency }} slots occupied`}
                {overrun > 0 && gt` · Finished ${{ overrun }} min after deadline`}
              </p>
              <ul className="divide-y">
                {snapshot.members
                  .toSorted((a, b) => priority[a.status] - priority[b.status])
                  .map((member) => (
                    <MemberReport
                      key={member.threadId}
                      member={member}
                      environmentId={environmentId}
                    />
                  ))}
              </ul>
            </DialogPanel>
            <DialogFooter>
              {snapshot.status === "finished" ? (
                <Button
                  disabled={disabled || !snapshot.members.some((m) => m.status !== "stopped")}
                  onClick={() => {
                    configure(
                      snapshot.members
                        .filter((m) => m.status !== "stopped")
                        .map((m) => scopeThreadRef(environmentId, m.threadId)),
                    );
                    setRepeat(snapshot);
                  }}
                >
                  <T>Repeat shift</T>
                </Button>
              ) : snapshot.status === "draining" ? (
                !threadRef && (
                  <Button onClick={closeDialog}>
                    <T>Close</T>
                  </Button>
                )
              ) : (
                <>
                  <Button
                    variant="outline"
                    disabled={disabled}
                    onClick={() => void send({ shiftId: snapshot.shiftId, action: "stop" })}
                  >
                    <T>Stop after current turns</T>
                  </Button>
                  <Button
                    disabled={disabled}
                    onClick={() =>
                      void send({
                        shiftId: snapshot.shiftId,
                        action: snapshot.status === "paused" ? "resume" : "pause",
                      })
                    }
                  >
                    {snapshot.status === "paused" ? <T>Resume</T> : <T>Pause</T>}
                  </Button>
                </>
              )}
            </DialogFooter>
          </>
        )
      )}
      {threadRef && !editing && !picking && results && (
        <SettlementReview
          rows={results.rows}
          environmentId={environmentId}
          reviewing={reviewing}
          failed={results.status === "failed"}
          enrolled={enrolled}
          canDraft={!!canEnroll}
          onDraft={(rows) =>
            configure(
              rows.map((row) => scopeThreadRef(environmentId, row.threadId)),
              rows,
            )
          }
        />
      )}
    </>
  );
  if (threadRef) {
    return (
      <section
        aria-label={title}
        className="mx-auto min-h-0 w-full max-w-3xl flex-1 overflow-y-auto pt-6 pb-4"
      >
        {content}
      </section>
    );
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !pending) closeDialog();
      }}
    >
      <DialogPopup showCloseButton={!pending}>{content}</DialogPopup>
    </Dialog>
  );
}

export function AutopilotDialogHost() {
  const request = useAtomValue(autopilotDialog);
  return request && <AutopilotView key={request.environmentId} request={request} />;
}

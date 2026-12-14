import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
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
import { useEffect, useRef, useState } from "react";
import { randomUUID } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { autopilot, autopilotDialog, type AutopilotRequest } from "../../state/autopilot";
import { useProjects } from "../../state/entities";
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
  onBack,
}: {
  initial: readonly Enrollment[];
  expectedShiftId: string | null;
  previous: AutopilotSnapshot | null;
  disabled: boolean;
  problem: Problem | null;
  onStart: (input: AutopilotStart) => void;
  onBack?: (() => void) | undefined;
}) {
  const gt = useGT();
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
    selection.map(({ threadId, thread }) => [threadId, thread?.runtimeMode]),
  );
  if (ack !== null && ack !== key) setAck(null);
  const ready =
    selection.length > 0 &&
    selection.every(({ thread, loop }) => thread && !loop) &&
    (unlimited || (Number.isSafeInteger(minutes) && minutes >= 1)) &&
    Number.isInteger(slots) &&
    slots >= 1 &&
    slots <= 4 &&
    (!full || ack === key);
  function submit() {
    if (!ready || disabled) return;
    const input: AutopilotStart = {
      scope: "thread",
      expectedShiftId,
      shiftId: submitted.current?.shiftId ?? randomUUID(),
      durationMinutes: unlimited ? null : minutes,
      concurrency: slots,
      acknowledgeFullAccess: full && ack === key,
      members: selection.map(({ threadId, thread }) => ({
        threadId,
        projectId: thread!.projectId,
        expectedRunId: thread!.latestRun?.runId ?? null,
        runtimeMode: thread!.runtimeMode,
      })),
    };
    if (submitted.current && JSON.stringify(submitted.current) !== JSON.stringify(input)) {
      submitted.current = { ...input, shiftId: randomUUID() };
    } else submitted.current = input;
    onStart(submitted.current);
  }
  return (
    <>
      <DialogPanel>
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
                <T>Stop the active loop first.</T>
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
          <T>Start Autopilot</T>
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
  onBack,
}: {
  rows: readonly AutopilotSuggestion[];
  environmentId: EnvironmentId;
  reviewing: boolean;
  failed: boolean;
  canDraft: boolean;
  onDraft: (rows: AutopilotSuggestion[]) => void;
  onBack: () => void;
}) {
  const gt = useGT();
  const labels = {
    settle: gt`Settle`,
    continue: gt`Continue`,
    wait: gt`Wait`,
    review: gt`Review manually`,
  };
  const candidates = canDraft ? rows.filter((row) => row.action === "continue") : [];
  return (
    <>
      <DialogPanel>
        <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
          <p role="status" className="font-medium">
            {rows.length
              ? gt`${{ count: rows.length }} of ${{ total: rows[0]!.total }} reviewed`
              : reviewing
                ? gt`Reviewing unsettled threads…`
                : !failed && gt`No unsettled threads.`}
          </p>
        </div>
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
                  {labels[row.action]}
                </span>
              </div>
              <p className="text-muted-foreground">{row.reason}</p>
              <p>{row.next}</p>
            </li>
          ))}
        </ul>
      </DialogPanel>
      <DialogFooter>
        <Button variant="outline" onClick={onBack}>
          {reviewing ? gt`Cancel review` : gt`Back`}
        </Button>
        {candidates.length > 0 && (
          <Button
            disabled={reviewing || failed || rows.length !== rows[0]?.total}
            onClick={() => onDraft(candidates)}
          >
            {gt`Configure shift (${{ count: candidates.length }})`}
          </Button>
        )}
      </DialogFooter>
    </>
  );
}

const priority = { blocked: 0, waiting: 0, done: 1, ready: 2, running: 2, stopped: 2 };

// Keep a completed review available when following a suggestion and coming back.
const lastReview = Atom.family((key: string) =>
  Atom.make<AutopilotSuggestion[] | null>(null).pipe(
    Atom.setIdleTTL(30 * 60_000),
    Atom.withLabel(`autopilot-review:${key}`),
  ),
);

export function AutopilotThread({
  threadRef,
  title,
}: {
  threadRef: ScopedThreadRef;
  title: string;
}) {
  return (
    <AutopilotView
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
  const controller = useRef<AbortController | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Cancel the live review RPC when this thread unmounts.
  useEffect(() => () => controller.current?.abort(), []);
  const cache = lastReview(threadRef ? scopedThreadKey(threadRef) : "");
  const cached = useAtomValue(cache);
  const [partial, setPartial] = useState<AutopilotSuggestion[] | null>(null);
  const [reviewing, setReviewing] = useState(false);
  const [failed, setFailed] = useState(false);
  const [suggestions, setSuggestions] = useState<ReadonlyMap<ThreadId, AutopilotSuggestion> | null>(
    null,
  );
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [repeat, setRepeat] = useState<AutopilotSnapshot | null>(null);
  const [launched, setLaunched] = useState(false);
  const snapshot = server?.snapshot;
  const draft = useState(
    () => request.threads.length > 0 && (!snapshot || snapshot.status === "finished"),
  )[0];
  const [selection, setSelection] = useState(request);
  const shells = useAtomValue(shellsAtom(selection));
  const projects = useProjects();
  const loops = useLoopModeStore((state) => state.loops);
  const offline = !connected || snapshot === undefined;
  const disabled = pending || offline || !server?.canOperate;
  const editing =
    !launched && (draft || repeat || suggestions) && (!snapshot || snapshot.status === "finished");
  const results =
    threadRef && server?.canReview && !editing && !launched ? (partial ?? cached) : null;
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
  async function reviewAll() {
    if (!threadRef || offline || !server?.canReview || controller.current) return;
    const request = new AbortController();
    controller.current = request;
    setLaunched(false);
    setRepeat(null);
    setSuggestions(null);
    setProblem(null);
    const rows: AutopilotSuggestion[] = [];
    setPartial([]);
    setReviewing(true);
    setFailed(false);
    const result = await review(
      {
        environmentId,
        threadId: threadRef.threadId,
        onSuggestion: (row) => {
          if (request.signal.aborted) return;
          rows.push(row);
          setPartial(rows.slice());
        },
      },
      { signal: request.signal },
    );
    if (request.signal.aborted) return;
    controller.current = null;
    setReviewing(false);
    setFailed(result._tag === "Failure");
    if (result._tag === "Success") {
      appAtomRegistry.set(cache, rows);
      setPartial(null);
    }
  }
  function leaveReview() {
    controller.current?.abort();
    controller.current = null;
    setReviewing(false);
    setPartial(null);
    appAtomRegistry.set(cache, null);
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
    } else {
      setLaunched(true);
      if (threadRef) appAtomRegistry.set(cache, null);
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
          {results
            ? gt`Settlement suggestions`
            : editing
              ? gt`Start Autopilot`
              : (title ?? gt`Autopilot`)}
        </Title>
        <Description className="text-sm text-muted-foreground wrap-anywhere">
          {server?.label} ·{" "}
          {results
            ? gt`Suggestions only. Nothing starts or settles without you.`
            : editing
              ? gt`Workers follow the Autopilot system prompt and the latest authorized request in each thread.`
              : snapshot
                ? deadline === null
                  ? gt`No time limit`
                  : gt`Deadline: ${{ deadline }}`
                : gt`Decide what to finish and what to close.`}
        </Description>
        {!results && !editing && threadRef && server?.canReview && (
          <>
            <p className="text-sm text-muted-foreground">
              <T>
                Review every unsettled thread on this server. The orchestrator and its
                suborchestrators may receive recent messages and use quota. Nothing starts or
                settles automatically.
              </T>
            </p>
            <Button
              variant={snapshot ? "outline" : "default"}
              disabled={offline || pending}
              onClick={() => void reviewAll()}
            >
              <T>Review all unsettled threads</T>
            </Button>
          </>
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
      {results ? (
        <SettlementReview
          rows={results}
          environmentId={environmentId}
          reviewing={reviewing}
          failed={failed}
          canDraft={!disabled && (!snapshot || snapshot.status === "finished")}
          onBack={leaveReview}
          onDraft={(rows) => {
            setSuggestions(new Map(rows.map((row) => [row.threadId, row])));
            setSelection({
              environmentId,
              threads: rows.map((row) => scopeThreadRef(environmentId, row.threadId)),
            });
            setLaunched(false);
            setRepeat(null);
            setPartial(null);
          }}
        />
      ) : editing ? (
        <AutopilotForm
          initial={initial}
          previous={repeat}
          expectedShiftId={snapshot?.shiftId ?? null}
          problem={problem}
          disabled={disabled}
          onStart={(input) => void send(input)}
          onBack={
            threadRef && !pending
              ? () => {
                  setSuggestions(null);
                  setRepeat(null);
                  setProblem(null);
                  setSelection(request);
                }
              : undefined
          }
        />
      ) : (
        snapshot && (
          <>
            <DialogPanel>
              <p className="text-sm font-medium" role="status">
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
                    setRepeat(snapshot);
                    setSuggestions(null);
                    setSelection({
                      environmentId,
                      threads: snapshot.members
                        .filter((m) => m.status !== "stopped")
                        .map((m) => scopeThreadRef(environmentId, m.threadId)),
                    });
                    setLaunched(false);
                    setProblem(null);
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
    </>
  );
  if (threadRef) {
    return (
      <section
        aria-label={title}
        className="mx-auto flex min-h-0 w-full max-w-3xl flex-1 flex-col overflow-y-auto pt-12 pb-4"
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

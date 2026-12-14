import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type {
  AutopilotStart,
  AutopilotSnapshot,
  AutopilotMember,
  AutopilotControl,
  ThreadId,
  EnvironmentId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import { T, useGT } from "gt-react";
import { useRef, useState } from "react";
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
import { Textarea } from "../ui/textarea";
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
  readonly objective: string;
}

export function AutopilotForm({
  initial,
  expectedShiftId,
  previous,
  disabled,
  problem,
  onStart,
}: {
  initial: readonly Enrollment[];
  expectedShiftId: string | null;
  previous: AutopilotSnapshot | null;
  disabled: boolean;
  problem: Problem | null;
  onStart: (input: AutopilotStart) => void;
}) {
  const gt = useGT();
  const [rows, setRows] = useState(() =>
    initial.map(({ threadId, objective }) => ({ threadId, objective })),
  );
  const [unlimited, setUnlimited] = useState(previous?.deadline === null);
  const [minutes, setMinutes] = useState(() =>
    previous?.deadline
      ? (Date.parse(previous.deadline) - Date.parse(previous.startedAt)) / 60000
      : 360,
  );
  const [slots, setSlots] = useState(previous?.concurrency ?? 2);
  const [ack, setAck] = useState<string | null>(null);
  const submitted = useRef<AutopilotStart | null>(null);
  const selection = rows.map((row) => ({
    ...initial.find((entry) => entry.threadId === row.threadId)!,
    ...row,
  }));
  const full = selection.some(({ thread }) => thread?.runtimeMode === "full-access");
  const key = JSON.stringify(
    selection.map(({ threadId, thread }) => [threadId, thread?.runtimeMode]),
  );
  if (ack !== null && ack !== key) setAck(null);
  const ready =
    selection.length > 0 &&
    selection.length <= 20 &&
    selection.every(({ thread, objective, loop }) => thread && !loop && objective.trim()) &&
    (unlimited || (Number.isSafeInteger(minutes) && minutes >= 1)) &&
    Number.isInteger(slots) &&
    slots >= 1 &&
    slots <= 4 &&
    (!full || ack === key);
  function submit() {
    if (!ready || disabled) return;
    const input: AutopilotStart = {
      expectedShiftId,
      shiftId: submitted.current?.shiftId ?? randomUUID(),
      durationMinutes: unlimited ? null : minutes,
      concurrency: slots,
      acknowledgeFullAccess: full && ack === key,
      members: selection.map(({ threadId, thread, objective }) => ({
        threadId,
        projectId: thread!.projectId,
        expectedRunId: thread!.latestRun?.runId ?? null,
        runtimeMode: thread!.runtimeMode,
        objective: objective.trim(),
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
        {selection.length > 20 && (
          <p role="alert">
            <T>Select at most 20 threads.</T>
          </p>
        )}
        {selection.map(({ threadId, thread, project, loop, objective }) => (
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
                    setRows(rows.filter((item) => item.threadId !== threadId));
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
            {thread && (
              <label className="block space-y-1">
                <T>Outcome</T>
                <Textarea
                  rows={2}
                  maxLength={2000}
                  required
                  disabled={disabled}
                  value={objective}
                  placeholder={gt`What should be true when this thread is done?`}
                  onChange={(event) =>
                    setRows(
                      rows.map((item) =>
                        item.threadId === threadId
                          ? { threadId, objective: event.target.value }
                          : item,
                      ),
                    )
                  }
                />
              </label>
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
      {member.objective && <p className="text-muted-foreground">{member.objective}</p>}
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

const priority = { blocked: 0, waiting: 0, done: 1, ready: 2, running: 2, stopped: 2 };

function AutopilotDialog({ request }: { request: AutopilotRequest }) {
  const gt = useGT();
  const { environmentId } = request;
  const server = useAtomValue(autopilot.state(environmentId));
  const connected = useConnectedEnvironmentIds().includes(environmentId);
  const start = useAtomCommand(autopilot.start, { reportFailure: false });
  const control = useAtomCommand(autopilot.control, { reportFailure: false });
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
  const editing = !launched && (draft || repeat) && (!snapshot || snapshot.status === "finished");
  const initial = selection.threads.map((ref, i) => {
    const thread = shells[i] ?? null;
    return {
      thread,
      threadId: ref.threadId,
      project:
        projects.find(
          (item) => item.environmentId === environmentId && item.id === thread?.projectId,
        )?.title ?? gt`No project`,
      loop: !!loops[scopedThreadKey(ref)],
      objective:
        repeat?.members.find((member) => member.threadId === ref.threadId)?.objective ?? "",
    };
  });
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
    } else setLaunched(true);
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
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !pending) closeDialog();
      }}
    >
      <DialogPopup showCloseButton={!pending}>
        <DialogHeader>
          <DialogTitle>{editing ? gt`Start Autopilot` : gt`Autopilot`}</DialogTitle>
          <DialogDescription className="wrap-anywhere">
            {server?.label} ·{" "}
            {editing
              ? gt`Set one outcome per thread. Workers stop when it’s met.`
              : snapshot && (deadline === null ? gt`No time limit` : gt`Deadline: ${{ deadline }}`)}
          </DialogDescription>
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
        {editing ? (
          <AutopilotForm
            initial={initial}
            previous={repeat}
            expectedShiftId={snapshot?.shiftId ?? null}
            problem={problem}
            disabled={disabled}
            onStart={(input) => void send(input)}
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
                    disabled={disabled || !snapshot.members.some((m) => m.objective)}
                    onClick={() => {
                      setRepeat(snapshot);
                      setSelection({
                        environmentId,
                        threads: snapshot.members
                          .filter((m) => m.objective)
                          .map((m) => scopeThreadRef(environmentId, m.threadId)),
                      });
                      setLaunched(false);
                      setProblem(null);
                    }}
                  >
                    <T>Repeat shift</T>
                  </Button>
                ) : snapshot.status === "draining" ? (
                  <Button onClick={closeDialog}>
                    <T>Close</T>
                  </Button>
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
      </DialogPopup>
    </Dialog>
  );
}

export function AutopilotDialogHost() {
  const request = useAtomValue(autopilotDialog);
  return request && <AutopilotDialog key={request.environmentId} request={request} />;
}

import { parseOmpTaskResults, type OmpTaskResult } from "@t3tools/provider-ohmypi/server";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const record = (value: unknown) =>
  Predicate.isObject(value) && !Array.isArray(value) ? value : undefined;
const records = (value: unknown): ReadonlyArray<Record<string, unknown>> =>
  Array.isArray(value)
    ? value.flatMap((entry: unknown) => {
        const found = record(entry);
        return found === undefined ? [] : [found];
      })
    : [];
const string = (value: unknown) => (typeof value === "string" && value !== "" ? value : undefined);

interface Member {
  readonly index: number;
  jobAlias?: string | undefined;
  nativeId?: string | undefined;
  progress?: Record<string, unknown>;
  inline?: Record<string, unknown>;
  result?: OmpTaskResult;
}

interface Batch {
  readonly sessionId: string;
  readonly callId: string;
  readonly rawInput: Record<string, unknown>;
  readonly members: ReadonlyArray<Member>;
  deferredResults?: Map<string, Record<string, unknown>>;
  jobId?: string | undefined;
  background: boolean;
  settledStatus?: "completed" | "failed";
}

interface CompletedCall {
  readonly rawInput: Record<string, unknown>;
  readonly memberCount: number;
  deferredResults?: Map<string, Record<string, unknown>>;
}

function replayCompletedResults(
  completed: CompletedCall,
  details: Record<string, unknown> | undefined,
) {
  const results = records(details?.results);
  const progress = records(details?.progress);
  const orderedResults =
    results.length === completed.memberCount &&
    results.every((entry) => typeof entry.index !== "number");
  let replayed: Array<Record<string, unknown>> | undefined;
  for (const [position, entry] of results.entries()) {
    const id = string(entry.id);
    if (id === undefined) continue;
    if (
      orderedResults ||
      typeof entry.index === "number" ||
      progress.some((member) => member.id === id)
    ) {
      const deferred = completed.deferredResults?.get(id);
      if (deferred !== undefined) {
        (replayed ??= [...results])[position] = { ...deferred, ...entry };
        completed.deferredResults?.delete(id);
      }
    } else {
      const deferred = (completed.deferredResults ??= new Map());
      if (deferred.size < completed.memberCount || deferred.has(id)) deferred.set(id, entry);
    }
  }
  if (completed.deferredResults?.size) {
    const indexedProgress = progress.some((entry) => typeof entry.index === "number");
    for (const [position, entry] of progress.entries()) {
      const index = indexedProgress ? entry.index : position;
      const id = string(entry.id);
      if (typeof index !== "number" || id === undefined) continue;
      const deferred = completed.deferredResults.get(id);
      if (deferred === undefined) continue;
      completed.deferredResults.delete(id);
      (replayed ??= [...results]).push({ ...deferred, index });
    }
  }
  return replayed;
}

const decodeLine = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const taskResultText = (content: unknown) =>
  typeof content === "string"
    ? content
    : records(content)
        .flatMap((entry) => {
          const block = record(entry.content) ?? entry;
          return block.type === "text" && typeof block.text === "string" ? [block.text] : [];
        })
        .join("\n");

const terminalProgress = (status: unknown) =>
  status === "completed" || status === "failed" || status === "aborted";

const hasResult = (member: Member) => member.inline !== undefined || member.result !== undefined;
const isSettled = (member: Member) =>
  hasResult(member) ||
  member.progress?.status === "failed" ||
  member.progress?.status === "aborted";
const matchesMember = (member: Member, id: string) =>
  member.nativeId === id || member.jobAlias === id;
const memberNeedsCorrelation = (member: Member) =>
  (member.nativeId === undefined && member.jobAlias !== undefined) ||
  (!hasResult(member) && member.nativeId !== undefined);

function renderUpdate(batch: Batch, status: "in_progress" | "completed" | "failed") {
  const results: Array<Record<string, unknown>> = [];
  const progress: Array<Record<string, unknown>> = [];
  const reports: string[] = [];
  // Only the first terminal snapshot can settle children that never reported.
  const closesBatch = status !== "in_progress" && batch.settledStatus === undefined;
  for (const member of batch.members) {
    const awaitingReconciliation =
      batch.background &&
      !hasResult(member) &&
      (status !== "in_progress" || terminalProgress(member.progress?.status)) &&
      (member.nativeId !== undefined || member.jobAlias !== undefined);
    if (
      member.progress !== undefined ||
      member.nativeId !== undefined ||
      awaitingReconciliation ||
      member.result !== undefined ||
      (closesBatch && !hasResult(member))
    ) {
      progress.push({
        ...member.progress,
        index: member.index,
        ...(awaitingReconciliation ? { awaitingReconciliation: true } : {}),
        id: member.nativeId,
        // A child can finish before wait reports whether its merge succeeded.
        ...(status === "in_progress" &&
        batch.background &&
        !hasResult(member) &&
        member.progress?.status === "completed"
          ? { awaitingResult: true }
          : {}),
        ...(member.nativeId === undefined && member.result !== undefined
          ? { resultId: member.result.id }
          : {}),
      });
    }
    if (member.inline !== undefined) {
      results.push({ ...member.inline, index: member.index, id: member.nativeId });
    }
    if (member.result !== undefined) {
      const { id, agent, status, result } = member.result;
      reports.push(
        `<task-result id="${member.nativeId ?? id}" agent="${agent}" status="${status}"><output>${result ?? ""}</output></task-result>`,
      );
    }
  }
  return {
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId: batch.sessionId,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: batch.callId,
        status,
        _meta: { "t3:subagentUpdateOnly": true },
        rawInput: batch.rawInput,
        rawOutput: {
          content: reports.length === 0 ? [] : [{ type: "text", text: reports.join("\n") }],
          details: {
            progress,
            results,
            ...(status === "in_progress" && batch.background
              ? { async: { state: "running", jobId: batch.jobId } }
              : {}),
          },
        },
      },
    },
  };
}

/** Each ACP process owns its job roster. The adapter projects synthetic updates under the original tool identity. */
export function makeOmpAsyncBatchReconciler() {
  const sessions = new Map<string, Map<string, Batch>>();
  const knownToolNames = new Map<string, Map<string, string>>();
  const settled = new Set<Batch>();
  const completedCalls = new Map<string, Map<string, CompletedCall>>();

  function remove(batch: Batch) {
    const batches = sessions.get(batch.sessionId);
    batches?.delete(batch.callId);
    if (batches?.size === 0) sessions.delete(batch.sessionId);
    settled.delete(batch);
  }

  // Keep late-result and native-ID correlation without treating the batch as live on teardown.
  function settle(batch: Batch, status: "completed" | "failed") {
    let completed = completedCalls.get(batch.sessionId);
    if (completed === undefined) completedCalls.set(batch.sessionId, (completed = new Map()));
    if (!completed.has(batch.callId)) {
      completed.set(batch.callId, {
        rawInput: batch.rawInput,
        memberCount: batch.members.length,
      });
    }
    if (completed.size > 128) completed.delete(completed.keys().next().value!);
    batch.settledStatus = status;
    if (
      !batch.deferredResults?.size &&
      (!batch.background || !batch.members.some(memberNeedsCorrelation))
    ) {
      remove(batch);
    } else {
      settled.add(batch);
      if (settled.size > 128) remove(settled.values().next().value!);
    }
  }

  function reconcile(sessionId: string, update: Record<string, unknown>) {
    const isTool =
      update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update";
    const isAsyncResult =
      update.sessionUpdate === "async-result" ||
      (update.sessionUpdate === "user_message" && update.customType === "async-result");
    if (!isTool && !isAsyncResult) return { replacement: undefined, settlements: [] };

    const output = record(update.rawOutput);
    const details = record(output?.details);
    const async = record(details?.async);
    const callId = isTool ? string(update.toolCallId) : undefined;
    const rawInput = record(update.rawInput);
    const jobId = string(async?.jobId) ?? string(details?.jobId) ?? string(rawInput?.jobId);
    const knownName = callId === undefined ? undefined : knownToolNames.get(sessionId)?.get(callId);
    const toolName = string(update.name) ?? string(update.toolName) ?? knownName;
    const terminal = update.status === "failed" || update.status === "completed";
    if (callId !== undefined && toolName !== undefined && !terminal) {
      let names = knownToolNames.get(sessionId);
      if (names === undefined) knownToolNames.set(sessionId, (names = new Map()));
      names.set(callId, toolName);
    } else if (callId !== undefined && terminal) {
      const names = knownToolNames.get(sessionId);
      names?.delete(callId);
      if (names?.size === 0) knownToolNames.delete(sessionId);
    }
    let batches = sessions.get(sessionId);
    let batch = callId === undefined ? undefined : batches?.get(callId);
    const knownBatch = batch !== undefined;
    const completed = callId === undefined ? undefined : completedCalls.get(sessionId)?.get(callId);
    if (
      batch === undefined &&
      completed !== undefined &&
      (toolName === undefined || toolName === "task")
    ) {
      const replayed =
        completed.memberCount > 1 ? replayCompletedResults(completed, details) : undefined;
      return {
        replacement: {
          ...update,
          rawInput: rawInput ?? completed.rawInput,
          ...(replayed === undefined
            ? {}
            : { rawOutput: { ...output, details: { ...details, results: replayed } } }),
          _meta: { ...record(update._meta), "t3:subagentUpdateOnly": true },
        },
        settlements: [],
      };
    }
    if (
      batch === undefined &&
      callId !== undefined &&
      rawInput !== undefined &&
      (toolName === undefined || toolName === "task")
    ) {
      const tasks = records(rawInput.tasks);
      if (tasks.length > 0 && tasks.every((task) => typeof task.task === "string")) {
        batches ??= new Map();
        sessions.set(sessionId, batches);
        batch = {
          sessionId,
          callId,
          rawInput,
          background: false,
          members: tasks.map((_, index) => ({ index })),
        };
        batches.set(callId, batch);
      } else if (
        typeof rawInput.task === "string" &&
        (toolName === "task" || typeof rawInput.solutionSpace === "string")
      ) {
        batches ??= new Map();
        sessions.set(sessionId, batches);
        batch = {
          sessionId,
          callId,
          rawInput,
          background: false,
          members: [{ index: 0 }],
        };
        batches.set(callId, batch);
      }
    }

    const envelope = taskResultText(output?.content ?? update.content);
    if (batch !== undefined && (toolName === undefined || toolName === "task")) {
      batch.jobId ??= jobId;
      batch.background ||= async?.state === "running";
      const memberFor = (
        id: string | undefined,
        entry: Record<string, unknown>,
        position: number | undefined,
      ) => {
        const matching =
          id === undefined ? undefined : batch.members.find((member) => member.nativeId === id);
        if (matching !== undefined) return matching;
        const index = typeof entry.index === "number" ? entry.index : position;
        const positional = index === undefined ? undefined : batch.members[index];
        return id === undefined || positional?.nativeId === undefined ? positional : undefined;
      };
      const bindMember = (member: Member, id: string | undefined) => {
        member.nativeId ??= id;
        if (id === undefined) return;
        const deferred = batch.deferredResults?.get(id);
        if (deferred === undefined) return;
        batch.deferredResults?.delete(id);
        if (!hasResult(member)) member.inline = deferred;
      };
      for (const [position, entry] of records(details?.progress).entries()) {
        const id = string(entry.id);
        const member = memberFor(id, entry, position);
        if (member === undefined) continue;
        bindMember(member, id);
        if (
          batch.settledStatus === undefined &&
          (!terminalProgress(member.progress?.status) || terminalProgress(entry.status))
        ) {
          member.progress = { ...member.progress, ...entry };
        }
      }
      const results = records(details?.results);
      const orderedResults = results.length === batch.members.length;
      for (const [position, entry] of results.entries()) {
        const id = string(entry.id);
        const member = memberFor(id, entry, orderedResults ? position : undefined);
        if (member === undefined) {
          // A sparse result may precede the progress frame that identifies its member.
          if (id !== undefined && batch.members.some((member) => member.nativeId === undefined)) {
            const deferred = (batch.deferredResults ??= new Map());
            if (deferred.size < batch.members.length && !deferred.has(id)) deferred.set(id, entry);
          }
          continue;
        }
        bindMember(member, id);
        if (!hasResult(member)) member.inline = entry;
      }
      const pending = batch.members.filter((member) => !hasResult(member));
      // Some acknowledgements name only a job; it can correlate a result but isn't a transcript ID.
      const lastPending = pending.length === 1 ? pending[0] : undefined;
      if (lastPending !== undefined && lastPending.nativeId === undefined) {
        lastPending.jobAlias ??= batch.jobId;
      }
      if (envelope.includes("<task-result ")) {
        for (const result of parseOmpTaskResults(envelope)) {
          const member = batch.members.find(
            (candidate) => !hasResult(candidate) && matchesMember(candidate, result.id),
          );
          if (member !== undefined) member.result = result;
        }
      }
      const background = async?.state === "running";
      const status =
        batch.settledStatus ??
        (update.status === "failed" || async?.state === "failed"
          ? "failed"
          : (terminal && !background) ||
              async?.state === "completed" ||
              batch.members.every(hasResult)
            ? "completed"
            : "in_progress");
      // Preserve the announced tool's title and pending state. Only running/terminal updates need hydration.
      const hydrated = renderUpdate(batch, status).params.update;
      if (status !== "in_progress") settle(batch, status);
      const replacement =
        update.sessionUpdate === "tool_call" && output === undefined
          ? undefined
          : {
              ...update,
              ...hydrated,
              _meta: {
                ...record(update._meta),
                ...(knownBatch ? hydrated._meta : {}),
              },
              ...(toolName === undefined ? {} : { name: toolName }),
              rawOutput: {
                ...output,
                ...hydrated.rawOutput,
                content:
                  hydrated.rawOutput.content.length > 0
                    ? hydrated.rawOutput.content
                    : (output?.content ?? []),
                details: {
                  ...details,
                  ...hydrated.rawOutput.details,
                  async: hydrated.rawOutput.details.async,
                },
              },
            };
      return { replacement, settlements: [] };
    }
    const replacement =
      !isTool || toolName === undefined || update.name === toolName
        ? undefined
        : { ...update, name: toolName };

    if (
      batches === undefined ||
      (!isAsyncResult && (!terminal || (toolName !== undefined && toolName !== "wait"))) ||
      !envelope.includes("<task-result ")
    ) {
      return { replacement, settlements: [] };
    }
    const changed = new Set<Batch>();
    for (const result of parseOmpTaskResults(envelope)) {
      let owner: { readonly batch: Batch; readonly member: Member } | undefined;
      for (const candidate of batches.values()) {
        if (!candidate.background) continue;
        const member = candidate.members.find(
          (entry) =>
            matchesMember(entry, result.id) &&
            (jobId === undefined || candidate.jobId === jobId || matchesMember(entry, jobId)),
        );
        if (member === undefined) continue;
        if (owner !== undefined) {
          owner = undefined;
          break; // No explicit owner and the member ID is ambiguous across calls.
        }
        owner = { batch: candidate, member };
      }
      if (owner === undefined || hasResult(owner.member)) continue;
      owner.member.result = result;
      changed.add(owner.batch);
    }
    const settlements = [...changed].map((owner) => {
      const status =
        owner.settledStatus ?? (owner.members.every(isSettled) ? "completed" : "in_progress");
      const frame = renderUpdate(owner, status);
      if (status !== "in_progress") settle(owner, status);
      return frame;
    });
    return { replacement, settlements };
  }

  return {
    reconcile,
    interrupt: () => {
      const settlements = [...sessions.values()].flatMap((batches) =>
        [...batches.values()]
          .filter((batch) => batch.settledStatus === undefined)
          .map((batch) => renderUpdate(batch, "completed")),
      );
      sessions.clear();
      settled.clear();
      completedCalls.clear();
      knownToolNames.clear();
      return settlements;
    },
  };
}

/** The OMP package owns ACP projection; hydrate its existing tool updates rather than emitting competing cards. */
export const withOmpAsyncBatchSpawner = (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
): ChildProcessSpawner.ChildProcessSpawner["Service"] => ({
  ...spawner,
  spawn: (command) =>
    spawner.spawn(command).pipe(
      Effect.map((handle) => {
        if (command._tag !== "StandardCommand" || !command.args.includes("acp")) return handle;
        const batches = makeOmpAsyncBatchReconciler();
        const stdout = handle.stdout.pipe(
          Stream.decodeText(),
          Stream.splitLines,
          Stream.map((line) => {
            if (!line.includes('"session/update"')) return [`${line}\n`];
            const message = record(Option.getOrUndefined(decodeLine(line)));
            const params = record(message?.params);
            const update = record(params?.update);
            const sessionId = string(params?.sessionId);
            if (
              message?.method !== "session/update" ||
              update === undefined ||
              sessionId === undefined
            ) {
              return [`${line}\n`];
            }
            const { replacement, settlements } = batches.reconcile(sessionId, update);
            return [
              ...settlements.map((settlement) => `${JSON.stringify(settlement)}\n`),
              replacement === undefined
                ? `${line}\n`
                : `${JSON.stringify({ ...message, params: { ...params, update: replacement } })}\n`,
            ];
          }),
          Stream.flattenIterable,
          Stream.concat(
            Stream.suspend(() =>
              Stream.fromIterable(batches.interrupt().map((frame) => `${JSON.stringify(frame)}\n`)),
            ),
          ),
          Stream.encodeText,
        );
        return ChildProcessSpawner.makeHandle({ ...handle, stdout });
      }),
    ),
});

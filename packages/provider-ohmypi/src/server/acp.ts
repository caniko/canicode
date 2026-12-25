import type { OrchestrationV2SubagentUsage } from "@t3tools/contracts";
import type {
  AcpAdapterV2Flavor,
  AcpChildTranscriptEntry,
} from "@t3tools/provider-acp/server/adapter";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as Effect from "effect/Effect";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import { type OmpAccountPin, readOmpAccountPins } from "./credentialPin.ts";
import { ompSubagentStopMarkerName } from "./stopExtension.ts";

export const OMP_MODE_OPTION_ID = "mode";
export const OMP_COMPACTION_START_METHOD = "_omp/compaction/start";
export const OMP_COMPACTION_END_METHOD = "_omp/compaction/end";

const OmpCompactionStart = Schema.Struct({ sessionId: Schema.String });
const OmpCompactionEnd = Schema.Struct({
  sessionId: Schema.String,
  aborted: Schema.optional(Schema.Boolean),
  skipped: Schema.optional(Schema.Boolean),
  errorMessage: Schema.optional(Schema.String),
});

// Unique for the process: the adapter remembers finished compaction ids across runtime restarts.
let ompCompactionSequence = 0;

/**
 * omp reports automatic compaction only as `_omp/compaction/start|end`, never ACP
 * `compaction_update`; both become that update so the run shows it and the next prompt
 * resends Canicode's instructions. A skipped compaction (no usable model) is cancelled.
 */
export const registerOmpAcpExtensions: NonNullable<AcpAdapterV2Flavor["registerExtensions"]> = (
  context,
) => {
  const open = new Map<string, string>();
  const update = (
    sessionId: string,
    compactionId: string,
    status: "in_progress" | "completed" | "failed" | "cancelled",
    error?: string,
  ) =>
    context.applySessionUpdate({
      sessionId,
      update: {
        sessionUpdate: "compaction_update",
        compactionId,
        status,
        ...(error === undefined ? {} : { error }),
      },
    });
  return Effect.andThen(
    context.runtime.handleExtNotification(
      OMP_COMPACTION_START_METHOD,
      OmpCompactionStart,
      ({ sessionId }) => {
        const compactionId = `omp-compaction-${++ompCompactionSequence}`;
        open.set(sessionId, compactionId);
        return update(sessionId, compactionId, "in_progress");
      },
    ),
    context.runtime.handleExtNotification(OMP_COMPACTION_END_METHOD, OmpCompactionEnd, (notice) => {
      const compactionId =
        open.get(notice.sessionId) ?? `omp-compaction-${++ompCompactionSequence}`;
      open.delete(notice.sessionId);
      if (notice.errorMessage !== undefined) {
        return update(notice.sessionId, compactionId, "failed", notice.errorMessage);
      }
      return update(
        notice.sessionId,
        compactionId,
        notice.aborted === true || notice.skipped === true ? "cancelled" : "completed",
      );
    }),
  );
};

const OMP_PLAN_PATH = /(?:^|[\\/:])[^\\/:]*plan\.md$/i;
const OMP_PLAN_LOCAL_PATH = /^local:\/\/.*plan\.md$/i;
const OMP_PLAN_APPROVAL_MESSAGE = /^Approve plan "[^"]*" and start implementation\?/;
// Explicit thinking levels omp may append to a resolved model string.
const OMP_MODEL_THINKING_SUFFIX = /:(off|minimal|low|medium|high|xhigh|max|auto)$/;
const OMP_APPROVE_VALUE = "Approve and execute";

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  Predicate.isObject(value) && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim().length > 0 ? value : undefined;

const isAcpRequestError = Schema.is(EffectAcpErrors.AcpRequestError);

export const OMP_BANKED_RESET = "canicode.dev/bankedReset";
const isBankedResetOffer = Schema.is(
  Schema.Struct({
    eventId: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
    provider: Schema.Literals(["openai-codex", "anthropic"]),
    window: Schema.Literals(["5h", "weekly", "fable", "usage"]),
    available: Schema.Int.check(Schema.isGreaterThan(0)),
    unblockAt: Schema.Int,
    expiresAt: Schema.Int,
  }),
);

export const extractOmpBankedReset: NonNullable<AcpAdapterV2Flavor["bankedResetOffer"]> = (
  request,
) => {
  const offer = asRecord(request._meta)?.[OMP_BANKED_RESET];
  if (offer === undefined) return undefined;
  return request.mode === "form" && isBankedResetOffer(offer) && offer.expiresAt <= offer.unblockAt
    ? offer
    : null;
};

export const ompPromptFailure = (cause: unknown) => {
  if (!isAcpRequestError(cause)) return makeProviderFailure({ cause, class: "provider_error" });
  const rawDetails = asRecord(cause.data)?.details;
  const details = typeof rawDetails === "string" ? rawDetails.trim() : "";
  return makeProviderFailure({
    cause,
    message:
      /^internal error\.?$/i.test(cause.errorMessage.trim()) && details.length > 0
        ? details
        : cause.errorMessage,
    code: String(cause.code),
    class: "provider_error",
  });
};

// omp writes the plan through its write tool (`local://…-plan.md`) and revises it with edit calls.
export const extractOmpProposedPlanMarkdown: NonNullable<
  AcpAdapterV2Flavor["extractProposedPlanMarkdown"]
> = (toolCall) => {
  const rawInput = asRecord(toolCall.data.rawInput);
  const inputPath = nonEmptyString(rawInput?.path);
  const inputContent = nonEmptyString(rawInput?.content);
  if (
    inputPath !== undefined &&
    inputContent !== undefined &&
    OMP_PLAN_LOCAL_PATH.test(inputPath)
  ) {
    return inputContent;
  }
  const details = asRecord(asRecord(toolCall.data.rawOutput)?.details);
  const newText = nonEmptyString(details?.newText);
  if (newText === undefined) return undefined;
  const detailPath = nonEmptyString(details?.resolvedPath) ?? nonEmptyString(details?.path);
  return detailPath !== undefined && OMP_PLAN_PATH.test(detailPath) ? newText : undefined;
};

// omp's native approval gate; T3's Implement action replaces it in plan mode.
export const extractOmpPlanApprovalElicitation: NonNullable<
  AcpAdapterV2Flavor["planApprovalElicitation"]
> = (request) => {
  if (request.mode !== "form" || !OMP_PLAN_APPROVAL_MESSAGE.test(request.message)) return undefined;
  const values = asRecord(asRecord(asRecord(request.requestedSchema)?.properties)?.value);
  const options = Array.isArray(values?.enum) ? values.enum : [];
  if (!options.includes(OMP_APPROVE_VALUE)) return undefined;
  const lines = request.message.split("\n").slice(1);
  if (lines.at(-1)?.trim() === "…") lines.pop();
  return { excerptMarkdown: lines.join("\n") };
};

export const OMP_PROJECTS_LIST_METHOD = "_omp/projects/list";
export const OMP_SESSIONS_LIST_ALL_METHOD = "_omp/sessions/listAll";
export const OMP_EXTENSIONS_METHOD = "_omp/extensions";
export const OMP_EXTENSIONS_TOGGLE_METHOD = "_omp/extensions/toggle";

const recordList = (value: unknown): ReadonlyArray<Record<string, unknown>> =>
  Array.isArray(value)
    ? value.flatMap((entry) => {
        const record = asRecord(entry);
        return record === undefined ? [] : [record];
      })
    : [];

const ompToolContentText = (value: unknown): string | undefined => {
  if (!Array.isArray(value)) return undefined;
  for (const entry of value) {
    const record = asRecord(entry);
    const text = nonEmptyString(record?.text) ?? nonEmptyString(asRecord(record?.content)?.text);
    if (text !== undefined) return text;
  }
  return undefined;
};

const finiteNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

// Resource totals add up across a task's progress entries; context is per agent.
const ompSubagentUsage = (
  progress: ReadonlyArray<Record<string, unknown>>,
): OrchestrationV2SubagentUsage | undefined => {
  const sum = (key: string): number | undefined =>
    progress.reduce<number | undefined>((total, entry) => {
      const value = finiteNumber(entry[key]);
      return value === undefined ? total : (total ?? 0) + value;
    }, undefined);
  const largestContext = (entries: ReadonlyArray<Record<string, unknown>>) =>
    entries.reduce<Record<string, unknown> | undefined>((largest, entry) => {
      const context = finiteNumber(entry.contextTokens);
      return context !== undefined && context > (finiteNumber(largest?.contextTokens) ?? -1)
        ? entry
        : largest;
    }, undefined);
  const contextEntry =
    largestContext(progress.filter((entry) => entry.status === "running")) ??
    largestContext(progress);
  const fields = {
    tokens: sum("tokens"),
    costUsd: sum("cost"),
    contextTokens: finiteNumber(contextEntry?.contextTokens),
    contextWindow: finiteNumber(contextEntry?.contextWindow),
    toolCount: sum("toolCount"),
    requests: sum("requests"),
  };
  const usage: OrchestrationV2SubagentUsage = Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== undefined),
  );
  return Object.keys(usage).length === 0 ? undefined : usage;
};

type OmpSubagentStatus =
  | "pending"
  | "running"
  | "failed"
  | "cancelled"
  | "interrupted"
  | "completed";

export interface OmpTaskResult {
  readonly id: string;
  readonly agent: string;
  readonly status: "completed" | "failed" | "interrupted";
  readonly result: string | null;
}

/** Decode results only from the provider's own task-result envelope, not arbitrary chat text. */
export function parseOmpTaskResults(text: string): ReadonlyArray<OmpTaskResult> {
  const results: OmpTaskResult[] = [];
  for (const match of text.matchAll(/<task-result\s+([^>]*)>([\s\S]*?)<\/task-result>/g)) {
    const attributes = new Map(
      [...(match[1] ?? "").matchAll(/(?:^|\s)(id|agent|status)="([^"]*)"/g)].map(
        ([, name, value]) => [name, value],
      ),
    );
    const id = nonEmptyString(attributes.get("id"));
    const agent = nonEmptyString(attributes.get("agent"));
    const status = nonEmptyString(attributes.get("status"));
    if (id === undefined || agent === undefined || status === undefined) continue;
    results.push({
      id,
      agent,
      status:
        status === "completed"
          ? "completed"
          : /^failed(?:\b|$)/.test(status) || status === "merge failed" || status === "error"
            ? "failed"
            : "interrupted",
      result: nonEmptyString(/<output>([\s\S]*?)<\/output>/.exec(match[2] ?? "")?.[1]) ?? null,
    });
  }
  return results;
}

const ompResultStatus = (result: Record<string, unknown>): OmpSubagentStatus => {
  if (result.aborted === true) return "cancelled";
  return (typeof result.exitCode === "number" && result.exitCode !== 0) ||
    typeof result.error === "string"
    ? "failed"
    : "completed";
};

const ompProgressStatus = (
  progress: Record<string, unknown> | undefined,
): OmpSubagentStatus | undefined => {
  switch (progress?.status) {
    case "pending":
      return "pending";
    case "running":
      return "running";
    case "completed":
      return progress.awaitingResult === true ? "running" : "completed";
    case "failed":
      return "failed";
    case "aborted":
      return "cancelled";
    default:
      return undefined;
  }
};

// Wait supplements failed or stopped children with output; only completion is provisional.
const ompReportedStatus = (
  progress: Record<string, unknown> | undefined,
  reported: OmpTaskResult | undefined,
): OmpSubagentStatus | undefined => {
  const status = ompProgressStatus(progress);
  return status === "failed" || status === "cancelled" ? status : (reported?.status ?? status);
};

const ompStatusIsTerminal = (
  status: OmpSubagentStatus | undefined,
): status is "completed" | "failed" | "cancelled" | "interrupted" =>
  status === "completed" ||
  status === "failed" ||
  status === "cancelled" ||
  status === "interrupted";

const ompProgressActivity = (progress: Record<string, unknown> | undefined): string | null => {
  const currentTool = nonEmptyString(progress?.currentTool);
  const currentToolArgs = nonEmptyString(progress?.currentToolArgs);
  if (currentTool !== undefined) {
    return currentToolArgs === undefined ? currentTool : `${currentTool}: ${currentToolArgs}`;
  }
  return (
    nonEmptyString(progress?.lastIntent) ??
    nonEmptyString(Array.isArray(progress?.recentOutput) ? progress.recentOutput[0] : undefined) ??
    null
  );
};

const ompThinkingFields = (
  results: ReadonlyArray<Record<string, unknown> | undefined>,
  fallbackModel: string | undefined,
) => {
  const resolvedModel =
    results.map((entry) => nonEmptyString(entry?.resolvedModel)).find((value) => value) ??
    fallbackModel ??
    null;
  // omp suffixes `resolvedModel` with `:<level>` when the level was set explicitly.
  return {
    model: resolvedModel?.replace(OMP_MODEL_THINKING_SUFFIX, "") ?? null,
    reasoningEffort:
      results.map((entry) => nonEmptyString(entry?.resolvedThinkingLevel)).find((value) => value) ??
      OMP_MODEL_THINKING_SUFFIX.exec(resolvedModel ?? "")?.[1] ??
      null,
  };
};

const ompTranscriptAgentIds = (entries: ReadonlyArray<Record<string, unknown> | undefined>) => [
  ...new Set(
    entries.flatMap((entry) => {
      const id = nonEmptyString(entry?.id);
      return id === undefined ? [] : [id];
    }),
  ),
];

// Entries carry the task's position in `index`; fall back to list position when they do not.
const ompEntryAt = (
  entries: ReadonlyArray<Record<string, unknown>>,
  index: number,
): Record<string, unknown> | undefined =>
  entries.some((entry) => finiteNumber(entry.index) !== undefined)
    ? entries.find((entry) => entry.index === index)
    : entries[index];

export const extractOmpSubagentUpdate: NonNullable<AcpAdapterV2Flavor["extractSubagentUpdate"]> = (
  tool,
) => {
  const toolName = nonEmptyString(tool.data.name) ?? nonEmptyString(tool.data.toolName);
  if (toolName !== undefined && toolName !== "task") return undefined;
  const rawInput = asRecord(tool.data.rawInput);
  if (rawInput === undefined) return undefined;
  const batch = Array.isArray(rawInput.tasks) ? rawInput.tasks : undefined;
  const isSingle =
    typeof rawInput.task === "string" &&
    (toolName === "task" || typeof rawInput.solutionSpace === "string");
  const isBatch =
    batch !== undefined &&
    batch.length > 0 &&
    batch.every((entry) => typeof asRecord(entry)?.task === "string");
  if (!isSingle && !isBatch) return undefined;

  const rawOutput = asRecord(tool.data.rawOutput);
  const details = asRecord(rawOutput?.details);
  const results = recordList(details?.results);
  const progress = recordList(details?.progress);
  const asyncState = asRecord(details?.async)?.state;
  const resultEnvelope = ompToolContentText(rawOutput?.content);
  const reportedResults = resultEnvelope?.includes("<task-result ")
    ? new Map(parseOmpTaskResults(resultEnvelope).map((result) => [result.id, result]))
    : undefined;
  const updateOnly = asRecord(tool.data.meta)?.["t3:subagentUpdateOnly"] === true;
  const launchStatus = tool.status === "pending" ? "pending" : "running";

  if (!isSingle) {
    const tasks = (batch ?? []).map((entry) => asRecord(entry) ?? {});
    const orderedResults =
      results.length === tasks.length &&
      (!updateOnly || results.every((entry) => finiteNumber(entry.index) === undefined));
    const children = [];
    for (const [index, task] of tasks.entries()) {
      const entryProgress = ompEntryAt(progress, index);
      const memberId = nonEmptyString(entryProgress?.id);
      const entryResult =
        (memberId === undefined ? undefined : results.find((result) => result.id === memberId)) ??
        results.find((result, position) => {
          if ((finiteNumber(result.index) ?? (orderedResults ? position : undefined)) !== index) {
            return false;
          }
          const id = nonEmptyString(result.id);
          return (
            id === undefined ||
            (memberId === undefined && !progress.some((entry) => entry.id === id))
          );
        });
      const resultId = memberId ?? nonEmptyString(entryProgress?.resultId);
      const reported = resultId === undefined ? undefined : reportedResults?.get(resultId);
      if (updateOnly && entryProgress === undefined && entryResult === undefined) continue;
      const own =
        entryResult === undefined
          ? ompReportedStatus(entryProgress, reported)
          : ompResultStatus(entryResult);
      const status: OmpSubagentStatus = ompStatusIsTerminal(own)
        ? own
        : asyncState === "running"
          ? (own ?? launchStatus)
          : tool.status === "failed" || asyncState === "failed"
            ? "failed"
            : tool.status === "completed" || asyncState === "completed"
              ? "interrupted"
              : (own ?? launchStatus);
      const terminal = ompStatusIsTerminal(status);
      const resultText =
        terminal && entryResult !== undefined
          ? (nonEmptyString(entryResult.output) ?? nonEmptyString(entryResult.error) ?? null)
          : (reported?.result ?? null);
      const usage = ompSubagentUsage(entryProgress === undefined ? [] : [entryProgress]);
      const transcriptAgentIds = ompTranscriptAgentIds([entryProgress, entryResult]);
      children.push({
        nativeTaskId: `${tool.toolCallId}:batch:${index}`,
        childSessionId: null,
        prompt: task.task as string,
        title:
          nonEmptyString(entryProgress?.description) ??
          nonEmptyString(task.name) ??
          nonEmptyString(task.agent) ??
          nonEmptyString(entryProgress?.agent) ??
          nonEmptyString(entryResult?.agent) ??
          null,
        ...ompThinkingFields(
          [entryResult, entryProgress],
          nonEmptyString(task.model) ?? nonEmptyString(rawInput.model),
        ),
        status,
        result: resultText,
        progress: terminal ? null : ompProgressActivity(entryProgress),
        ...(usage === undefined ? {} : { usage }),
        ...(transcriptAgentIds.length === 0 ? {} : { transcriptAgentIds }),
        ...(entryProgress?.awaitingReconciliation === true || entryProgress?.awaitingResult === true
          ? { awaitingReconciliation: true }
          : {}),
      });
    }
    const statuses = children.map((child) => child.status);
    const status: OmpSubagentStatus =
      tool.status === "pending" && statuses.every((status) => status === "pending")
        ? "pending"
        : !statuses.every(ompStatusIsTerminal)
          ? "running"
          : statuses.includes("failed")
            ? "failed"
            : statuses.includes("cancelled")
              ? "cancelled"
              : statuses.includes("interrupted")
                ? "interrupted"
                : "completed";
    return {
      nativeTaskId: tool.toolCallId,
      childSessionId: null,
      prompt: tasks.map((task, index) => `${index + 1}. ${task.task}`).join("\n"),
      title: nonEmptyString(tool.title) ?? `${tasks.length} agents`,
      model: null,
      status,
      result: null,
      ...(updateOnly ? { updateOnly } : {}),
      children,
    };
  }

  const title =
    nonEmptyString(rawInput.name) ??
    nonEmptyString(progress[0]?.description) ??
    nonEmptyString(rawInput.agent) ??
    null;
  const agentProgress = progress.find((entry) => entry.status === "running") ?? progress[0];
  const { model, reasoningEffort } = ompThinkingFields(
    [results[0], agentProgress],
    nonEmptyString(rawInput.model),
  );

  const resultId = nonEmptyString(agentProgress?.id) ?? nonEmptyString(agentProgress?.resultId);
  const reported = resultId === undefined ? undefined : reportedResults?.get(resultId);
  const nativeStatus = ompReportedStatus(agentProgress, reported);
  const status = ((): OmpSubagentStatus => {
    if (results.some((entry) => entry.aborted === true)) return "cancelled";
    if (results.some((entry) => ompResultStatus(entry) === "failed")) return "failed";
    if (ompStatusIsTerminal(nativeStatus)) return nativeStatus;
    if (asyncState === "running") return nativeStatus ?? launchStatus;
    if (tool.status === "failed" || asyncState === "failed") return "failed";
    if (tool.status === "completed" || asyncState === "completed") {
      return results.length > 0 ? "completed" : "interrupted";
    }
    return nativeStatus ?? launchStatus;
  })();

  let result: string | null = null;
  if (ompStatusIsTerminal(status)) {
    const parts = results.flatMap((entry) => {
      const text = nonEmptyString(entry.output) ?? nonEmptyString(entry.error);
      return text === undefined ? [] : [text];
    });
    result = parts.length > 0 ? parts.join("\n\n") : (reported?.result ?? resultEnvelope ?? null);
  }

  const usage = ompSubagentUsage(progress);
  const transcriptAgentIds = ompTranscriptAgentIds([...progress, ...results]);

  return {
    nativeTaskId: tool.toolCallId,
    childSessionId: null,
    prompt: rawInput.task as string,
    title,
    model,
    status,
    result,
    progress: status === "running" ? ompProgressActivity(agentProgress) : null,
    reasoningEffort,
    ...(usage === undefined ? {} : { usage }),
    ...(transcriptAgentIds.length === 0 ? {} : { transcriptAgentIds }),
    ...(updateOnly ? { updateOnly } : {}),
    ...(agentProgress?.awaitingReconciliation === true || agentProgress?.awaitingResult === true
      ? { awaitingReconciliation: true }
      : {}),
  };
};

const decodeJsonLine = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const NEWLINE = 0x0a;
const textDecoder = new TextDecoder();

/** Maps one decoded record of an omp session file (`<agentId>.jsonl`) to transcript entries. */
function ompTranscriptEntries(
  agentId: string,
  value: unknown,
): ReadonlyArray<AcpChildTranscriptEntry> {
  const entry = asRecord(value);
  const message = asRecord(entry?.message);
  if (entry?.type !== "message" || message === undefined) return [];
  const lineId = nonEmptyString(entry.id) ?? "";
  if (message.role === "toolResult") {
    const toolCallId = nonEmptyString(message.toolCallId);
    if (toolCallId === undefined) return [];
    return [
      {
        type: "tool",
        toolCall: {
          toolCallId,
          status: message.isError === true ? "failed" : "completed",
          data: { rawOutput: { content: message.content, details: message.details } },
        },
      },
    ];
  }
  if (message.role !== "assistant" || !Array.isArray(message.content)) return [];
  return message.content.flatMap((part, index): ReadonlyArray<AcpChildTranscriptEntry> => {
    const record = asRecord(part);
    const nativeId = `${agentId}:${lineId}:${index}`;
    switch (record?.type) {
      case "text": {
        const text = nonEmptyString(record.text);
        return text === undefined ? [] : [{ type: "assistant", nativeId, text }];
      }
      case "thinking": {
        const text = nonEmptyString(record.thinking);
        return text === undefined ? [] : [{ type: "reasoning", nativeId, text }];
      }
      case "toolCall": {
        const toolCallId = nonEmptyString(record.id);
        const name = nonEmptyString(record.name);
        if (toolCallId === undefined || name === undefined) return [];
        return [
          {
            type: "tool",
            toolCall: {
              toolCallId,
              title: nonEmptyString(record.intent) ?? name,
              kind: name,
              status: "inProgress",
              data: { rawInput: record.arguments ?? {} },
            },
          },
        ];
      }
      default:
        return [];
    }
  });
}

interface OmpSessionDirectoryInput {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly agentDir: string;
}

/** Finds the `<agentDir>/sessions/<cwd>/` entry of a session whose name ends with `suffix(sessionId)`. */
function makeOmpSessionPathFinder(
  input: OmpSessionDirectoryInput,
  suffix: (sessionId: string) => string,
  type: "File" | "Directory",
) {
  const { fileSystem, path } = input;
  const sessionsRoot = path.join(input.agentDir, "sessions");
  const found = new Map<string, string>();

  return Effect.fnUntraced(function* (sessionId: string) {
    const cached = found.get(sessionId);
    if (cached !== undefined) return cached;
    const wanted = suffix(sessionId);
    for (const project of yield* fileSystem.readDirectory(sessionsRoot)) {
      const projectDir = path.join(sessionsRoot, project);
      const match = (yield* fileSystem
        .readDirectory(projectDir)
        .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))).find((name) =>
        name.endsWith(wanted),
      );
      if (match === undefined) continue;
      const entry = path.join(projectDir, match);
      if ((yield* fileSystem.stat(entry)).type !== type) continue;
      found.set(sessionId, entry);
      return entry;
    }
    return undefined;
  });
}

/** Finds `<agentDir>/sessions/<cwd>/<stamp>_<sessionId>/`, where omp saves a session's children. */
const makeOmpSessionDirectoryFinder = (input: OmpSessionDirectoryInput) =>
  makeOmpSessionPathFinder(input, (sessionId) => `_${sessionId}`, "Directory");

/**
 * Reads the account that last served each upstream from the `credential_pin` entries omp appends to
 * `<agentDir>/sessions/<cwd>/<stamp>_<sessionId>.jsonl`. The file only grows, so each read starts
 * where the previous one stopped; a shorter file means omp rewrote it and is read afresh.
 */
export function makeOmpSessionMetadataReader(
  input: OmpSessionDirectoryInput,
): NonNullable<AcpAdapterV2Flavor["readSessionMetadata"]> {
  const { fileSystem } = input;
  const findSessionFile = makeOmpSessionPathFinder(
    input,
    (sessionId) => `_${sessionId}.jsonl`,
    "File",
  );
  const progress = new Map<
    string,
    { readonly offset: number; readonly pins: Readonly<Record<string, OmpAccountPin>> }
  >();

  return (sessionId) =>
    Effect.gen(function* () {
      const file = yield* findSessionFile(sessionId);
      if (file === undefined) return undefined;
      const size = Number((yield* fileSystem.stat(file)).size);
      const known = progress.get(sessionId);
      const previous = known !== undefined && known.offset <= size ? known : undefined;
      const offset = previous?.offset ?? 0;
      let end = offset;
      let pins = previous?.pins ?? {};
      if (size > offset) {
        const bytes = yield* Effect.scoped(
          Effect.gen(function* () {
            const handle = yield* fileSystem.open(file, { flag: "r" });
            return Option.getOrUndefined(
              yield* handle.readAlloc(size - offset, { position: BigInt(offset) }),
            );
          }),
        );
        // A trailing line without its newline is still being written; read it next time.
        const lastNewline = bytes === undefined ? -1 : bytes.lastIndexOf(NEWLINE);
        if (bytes !== undefined && lastNewline >= 0) {
          pins = readOmpAccountPins(bytes.subarray(0, lastNewline + 1), { ...pins });
          end = offset + lastNewline + 1;
        }
      }
      progress.set(sessionId, { offset: end, pins });
      return Object.keys(pins).length === 0 ? undefined : { accountPins: pins };
    }).pipe(Effect.orElseSucceed(() => undefined));
}

/**
 * omp runs subagents in-process and streams none of their work over ACP, but it saves each
 * child's session beside the parent's: `<agentDir>/sessions/<cwd>/<stamp>_<sessionId>/<agentId>.jsonl`.
 */
export function makeOmpSubagentTranscriptReader(
  input: OmpSessionDirectoryInput,
): NonNullable<AcpAdapterV2Flavor["readChildAgentTranscript"]> {
  const { fileSystem, path } = input;
  const findSessionDir = makeOmpSessionDirectoryFinder(input);

  return ({ sessionId, agentId, fromByte, finalize }) =>
    Effect.gen(function* () {
      const dir = yield* findSessionDir(sessionId);
      if (dir === undefined || agentId.includes("/") || agentId.includes("\\")) {
        return { entries: [], nextByte: fromByte };
      }
      const bytes = yield* Effect.scoped(
        Effect.gen(function* () {
          const file = yield* fileSystem.open(path.join(dir, `${agentId}.jsonl`), { flag: "r" });
          const size = Number((yield* file.stat).size);
          if (size <= fromByte) return undefined;
          return Option.getOrUndefined(
            yield* file.readAlloc(size - fromByte, { position: BigInt(fromByte) }),
          );
        }),
      );
      if (bytes === undefined) return { entries: [], nextByte: fromByte };
      let end = bytes.lastIndexOf(NEWLINE) + 1;
      const entries =
        end === 0
          ? []
          : textDecoder
              .decode(bytes.subarray(0, end - 1))
              .split("\n")
              .flatMap((line) =>
                ompTranscriptEntries(agentId, Option.getOrUndefined(decodeJsonLine(line))),
              );
      if (finalize && end < bytes.length) {
        const trailing = decodeJsonLine(textDecoder.decode(bytes.subarray(end)));
        if (Option.isSome(trailing)) {
          entries.push(...ompTranscriptEntries(agentId, trailing.value));
          end = bytes.length;
        }
      }
      return { entries, nextByte: fromByte + end };
    }).pipe(Effect.orElseSucceed(() => ({ entries: [], nextByte: fromByte })));
}

/**
 * Asks the stop extension inside omp to abort one child: it polls for a marker named after the
 * child's session file, so a marker only ever reaches that agent.
 */
export function makeOmpSubagentStopper(
  input: OmpSessionDirectoryInput & { readonly stopDir: string },
): NonNullable<AcpAdapterV2Flavor["stopSubagent"]> {
  const { fileSystem, path } = input;
  const findSessionDir = makeOmpSessionDirectoryFinder(input);

  return ({ sessionId, agentIds }) =>
    Effect.gen(function* () {
      const dir = yield* findSessionDir(sessionId);
      if (dir === undefined) {
        return yield* new EffectAcpErrors.AcpTransportError({
          detail: "The omp session directory was not found",
          cause: sessionId,
        });
      }
      for (const agentId of agentIds) {
        if (agentId.includes("/") || agentId.includes("\\")) continue;
        const marker = path.join(
          input.stopDir,
          ompSubagentStopMarkerName(path.join(dir, `${agentId}.jsonl`)),
        );
        yield* fileSystem.writeFileString(marker, "");
      }
    }).pipe(
      Effect.mapError(
        (cause) =>
          new EffectAcpErrors.AcpTransportError({
            detail: "Could not write the omp subagent stop marker",
            cause,
          }),
      ),
    );
}

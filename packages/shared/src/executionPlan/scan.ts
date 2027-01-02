import {
  DEFAULT_BUDGET,
  ModelRoleId,
  type ModelHint,
  type ParseDiagnostic,
  type PlanThreadId,
  type SourceSpan,
  type ThreadSourceMap,
} from "@t3tools/contracts";

import {
  blocks,
  contextTokens,
  dependencyField,
  type Fence,
  type Line,
  lines,
  list,
  modelSpec,
  PLAN_LIMITS,
  type PlanDocument,
  type ScannedThread,
  SECTION,
  type SummaryRow,
  THREAD,
  threadId,
  unquote,
  waveAndDependencies,
} from "./grammar.ts";
import { inferRoleFromThread } from "./roles.ts";

const kinds = { B: "contract", C: "micro", D: "merge", E: "gate" } as const;
const metadataKeys = {
  wave: "wave",
  "wave/depends on": "waveDependsOn",
  "depends on": "dependsOn",
  "run thread with": "runModel",
  "review subagent model": "reviewModel",
  "owned files": "ownedFiles",
  "integration scope": "ownedFiles",
  "integration surface": "ownedFiles",
  "est. peak context": "estPeakContext",
};
const promptKeys = {
  "files to edit/create": "filesToEditCreate",
  "read-only reference files": "readOnlyRefs",
  "read-only reference files & symbols": "readOnlyRefs",
  "verification commands": "verificationCommands",
  "end-to-end verification": "verificationCommands",
  "end-of-cycle review": "endOfCycleReview",
};
const requiredPromptFields = new Set(Object.values(promptKeys));

type Report = (
  code: ParseDiagnostic["code"],
  at: SourceSpan,
  field: string,
  message: string,
  fix: string,
  id?: PlanThreadId,
) => void;

interface Draft {
  id: PlanThreadId;
  displayLabel: string;
  title: string;
  section: keyof typeof kinds;
  header: SourceSpan;
  metadata?: SourceSpan;
  lastLine: number;
  collectingFiles?: boolean;
  fields: Record<string, SourceSpan>;
  values: Record<string, string>;
}

function span({ start, line, end }: SourceSpan, stop = end): SourceSpan {
  return { start, line, end: stop };
}

function fieldKey(keys: Record<string, string>, text: string) {
  const label = text
    .toLowerCase()
    .trim()
    .replace(/\s+/g, " ")
    .replace(/ ?\/ ?/g, "/");
  return Object.hasOwn(keys, label) ? keys[label] : undefined;
}

function parseRow(row: Line): SummaryRow | undefined {
  const cells = row.text
    .trim()
    .replace(/^\||\|$/g, "")
    .split("|", 7)
    .map(unquote);
  const [name, waveDependsOn, count, peak, runModel, reviewModel] = cells;
  const id = threadId(name ?? "");
  const ownedFilesCount = Number(count?.match(/\b(\d+)\)?$/)?.[1]);
  const estPeakContext = contextTokens(peak ?? "");
  if (
    cells.length !== 6 ||
    !id ||
    !waveDependsOn ||
    !Number.isSafeInteger(ownedFilesCount) ||
    estPeakContext === undefined ||
    !runModel ||
    !reviewModel
  ) {
    return undefined;
  }
  return {
    id,
    waveDependsOn,
    ownedFilesCount,
    estPeakContext,
    runModel,
    reviewModel,
    span: span(row),
  };
}

function summaryModelMatches(cell: string, hint: ModelHint | undefined) {
  if (cell === hint?.raw) return true;
  // Refresh can resolve roles to pins. The scanner has no routing policy to verify that mapping.
  return (
    hint?.role !== undefined &&
    !hint.model &&
    cell.startsWith("[") &&
    modelSpec(cell).pin !== undefined
  );
}

function agrees(
  row: SummaryRow,
  node: ScannedThread,
  waveOf: (id: PlanThreadId) => number | null | undefined,
) {
  const { wave, dependencies } = waveAndDependencies(row.waveDependsOn);
  // Refresh writes solved waves to Section A without rewriting thread declarations.
  if (wave !== node.declaredWave) {
    let expected = 0;
    for (const id of node.dependsOn) {
      const parent = waveOf(id);
      if (parent == null) return false;
      expected = Math.max(expected, parent + 1);
    }
    if (wave !== expected) return false;
  }
  const ids = list(dependencies, node.dependsOn.length + 1).map(threadId);
  return (
    ids.length === node.dependsOn.length &&
    ids.every((id, i) => id === node.dependsOn[i]) &&
    row.ownedFilesCount === node.ownedFiles.length &&
    row.estPeakContext === node.estPeakContext &&
    summaryModelMatches(row.runModel, node.runHint) &&
    summaryModelMatches(row.reviewModel, node.reviewHint)
  );
}

function reviewPolicy(text: string, hint: ModelHint | undefined) {
  const normalized = text
    .toLowerCase()
    .replace(/[`*()]/g, "")
    .replace(/\s+/g, " ");
  const fresh =
    /\bfresh[- ]context\b|\bno inherited (?:parent )?(?:conversation )?(?:history|context)\b/.test(
      normalized,
    ) &&
    !/\b(?:not|no|without) (?:a )?fresh[- ]context\b|\bfresh[- ]context(?: is|:)? (?:optional|not required|unnecessary|false)\b/.test(
      normalized,
    );
  const model = hint?.model?.toLowerCase() ?? hint?.role;
  const selected =
    /\b(?:configured to run|review(?:er| subagent)? (?:on|with|using)|model:)\s+([^,;]+)/.exec(
      normalized,
    )?.[1];
  const words = (selected ?? normalized)
    .replace(/[,;:!?"'@]/g, " ")
    .replace(/\.(?= |$)/g, "")
    .replace(/ +/g, " ")
    .trim();
  // Match the first model mention and its own tier, not an excluded alternative later on.
  const at = model ? ` ${words} `.indexOf(` ${model} `) : -1;
  const slash = model ? ` ${words}`.indexOf(` ${model}/`) : -1;
  const start = slash >= 0 && (at < 0 || slash < at) ? slash : at;
  const prefix = words.slice(0, start).trim();
  const tier = words.slice(start + (model?.length ?? 0)).replace(/^ *\/? */, "");
  const modelMatches =
    start >= 0 &&
    (!selected || !prefix) &&
    !/\b(?:not|never|instead of|rather than)(?: use)?$/.test(prefix) &&
    (!hint?.effort || `${tier} `.startsWith(`${hint.effort.toLowerCase()} `));
  const cap =
    /(?:\b(?:max(?:imum)?(?: of)?|at most|up to|no more than)\s*:?|<=|≤)\s*(\d+|two|one)[ -]+(?:fix[ -]+)?cycles?\b/.exec(
      normalized,
    ) ??
    /\b(?:max(?:imum)? fix[ -]cycles?\s*[:=]|fix[ -]cycles?\s*:?\s*(?:<=|≤))\s*(\d+|two|one)\b/.exec(
      normalized,
    );
  const raw = cap?.[1];
  const maxFixCycles = raw === "two" ? 2 : raw === "one" ? 1 : raw ? Number(raw) : null;
  return { reviewFresh: fresh, endOfCycleReview: { text, modelMatches, maxFixCycles } };
}

function promptFields(source: string, body: SourceSpan, draft: Draft, report: Report) {
  const { fields, id } = draft;
  const filesToEditCreate: string[] = [];
  const readOnlyRefs: string[] = [];
  const verificationCommands: string[] = [];
  const review: string[] = [];
  let key: string | undefined;
  for (const row of lines(source, body.start, body.line, body.end)) {
    let value = row.text.trim().replace(/^(?:[-*+]|#{1,6})\s+/, "");
    if (!key && draft.section !== "C") {
      const check = /\brun(?: targeted checks only| scoped checks)?:\s*`([^`]+)`/i.exec(value)?.[1];
      if (check) {
        verificationCommands.push(check);
        fields.verificationCommands = span(fields.verificationCommands ?? row, row.end);
        continue;
      }
    }
    const heading =
      /^(?:\d+\.\s+)?(?:\*\*)?([a-z][\w &/-]*)(?:\([^)]*\))?(?:\*\*)?:(?:\*\*)?(.*)$/i.exec(value);
    if (heading?.[1]) {
      const next = fieldKey(promptKeys, heading[1]);
      if (next) {
        key = next;
        fields[key] = span(row);
        value = heading[2]?.trim() ?? "";
      } else if (
        key !== "endOfCycleReview" &&
        (!heading[2]?.trim() || (/^\S/.test(row.text) && /^\s/.test(heading[2])))
      ) {
        key = undefined;
      }
    }
    if (!key || !value) continue;
    fields[key] = span(fields[key] ?? row, row.end);
    if (key === "endOfCycleReview") {
      review.push(value);
    } else if (key === "verificationCommands") {
      verificationCommands.push(unquote(value));
    } else {
      const target = key === "filesToEditCreate" ? filesToEditCreate : readOnlyRefs;
      const limit =
        target === filesToEditCreate ? PLAN_LIMITS.maxOwnedFiles : PLAN_LIMITS.maxReadOnlyRefs;
      if (key === "readOnlyRefs" && fields[key]?.line === row.line) {
        // Inline symbol lists belong to the preceding file, not to the comma-separated paths.
        value = value.replace(/(\.\w+`?) \([^()]*\)(?=[,;]|$)/g, "$1");
      }
      const items =
        fields[key]?.line === row.line || /^(?:none|\[\]|n\/a)$/i.test(value)
          ? list(value, limit + 1)
          : [value];
      for (const item of items) {
        if (target.length === limit) {
          report("limit", row, key, `More than ${limit} entries.`, "Shorten the list.", id);
          key = undefined;
          break;
        }
        target.push(unquote(item.replace(/ \((?:create|edit|modify|new)\)$/i, "")));
      }
    }
  }
  return { filesToEditCreate, readOnlyRefs, verificationCommands, text: review.join("\n") };
}

export function scanPlan(source: string): PlanDocument {
  const diagnostics: ParseDiagnostic[] = [];
  const summary: SummaryRow[] = [];
  const threads: ScannedThread[] = [];
  const maps: ThreadSourceMap[] = [];
  const empty = { start: 0, end: 0, line: 1 };
  const sourceMap = { header: empty, sectionA: empty, threads: maps };
  const document = {
    title: "",
    budget: DEFAULT_BUDGET,
    roles: [],
    summary,
    threads,
    sourceMap,
    diagnostics,
  };
  const report: Report = (code, at, field, message, fix, id) => {
    if (diagnostics.length === PLAN_LIMITS.maxDiagnostics) {
      if (diagnostics.at(-1)?.field === "diagnostics") return;
      diagnostics[diagnostics.length - 1] = {
        code: "limit",
        severity: "error",
        line: at.line,
        column: 1,
        field: "diagnostics",
        message: "Too many diagnostics.",
        fix: "Resolve earlier diagnostics and scan again.",
      };
      return;
    }
    diagnostics.push({
      code,
      severity: code === "summary" ? "warning" : "error",
      line: at.line,
      column: 1,
      field,
      message,
      fix,
      ...(id ? { threadId: id } : {}),
    });
  };
  if (
    source.length > PLAN_LIMITS.maxBytes ||
    (source.length * 3 > PLAN_LIMITS.maxBytes &&
      new TextEncoder().encode(source).length > PLAN_LIMITS.maxBytes)
  ) {
    report("limit", empty, "source", "Plan exceeds 512 KiB.", "Split the plan.");
    return document;
  }

  const byId = new Map<PlanThreadId, ScannedThread>();
  const roles = new Set<ModelRoleId>();
  let edges = 0;
  let section: string | undefined;
  let draft: Draft | undefined;
  function finish(fence?: Fence) {
    if (!draft) return;
    const { id, header, fields, values, section, title, displayLabel } = draft;
    const metadata = draft.metadata ?? { ...header, start: header.end };
    const body = fence?.body ?? { start: metadata.end, end: metadata.end, line: draft.lastLine };
    const issue = (code: ParseDiagnostic["code"], field: string, message: string, fix: string) =>
      report(code, fields[field] ?? header, field, message, fix, id);
    const missing = (field: string) =>
      issue("incomplete", field, `Missing ${field}.`, `Add ${field}.`);
    if (!title) missing("title");
    const { wave, dependencies } = waveAndDependencies(values.waveDependsOn ?? values.wave ?? "");
    if (fields.waveDependsOn && (fields.wave || fields.dependsOn)) {
      issue(
        "format",
        "waveDependsOn",
        "Ambiguous wave or dependencies.",
        "Use separate or combined fields, not both.",
      );
    }
    const integration = section === "D" || section === "E";
    if (wave === null && (!integration || fields.wave || fields.waveDependsOn)) missing("wave");
    const deps =
      values.dependsOn?.replace(/^(?:completion and )?passing reviews of\s+/i, "") ?? dependencies;
    if (!deps) missing("dependsOn");
    const dependsOn: PlanThreadId[] = [];
    for (const item of list(deps, PLAN_LIMITS.maxEdges + 1)) {
      if (edges === PLAN_LIMITS.maxEdges) {
        issue("limit", "dependsOn", "Too many dependency edges.", "Split the plan.");
        break;
      }
      const dep = threadId(item);
      if (!dep) {
        issue(
          "dependency",
          dependencyField(fields),
          "Invalid dependency.",
          "Use a thread ID or None.",
        );
        continue;
      }
      dependsOn.push(dep);
      edges++;
    }
    const run = modelSpec(values.runModel ?? "");
    const review = modelSpec(values.reviewModel ?? "");
    if (!run.hint) missing("runModel");
    if (!review.hint) missing("reviewModel");
    for (const role of [run.hint?.role, review.hint?.role]) {
      if (!role || roles.has(role)) continue;
      if (roles.size === PLAN_LIMITS.maxRoles) {
        issue("limit", "roles", "Too many model roles.", "Reduce the number of distinct roles.");
      }
      roles.add(role);
    }
    if (!values.ownedFiles) missing("ownedFiles");
    const ownedFiles = list(values.ownedFiles ?? "", PLAN_LIMITS.maxOwnedFiles + 1);
    if (ownedFiles.length > PLAN_LIMITS.maxOwnedFiles) {
      issue("limit", "ownedFiles", "More than five owned files.", "Split the thread.");
      ownedFiles.length = PLAN_LIMITS.maxOwnedFiles;
    }
    const peak = contextTokens(values.estPeakContext ?? "");
    if (peak === undefined) missing("estPeakContext");
    const oversized = body.end - body.start > PLAN_LIMITS.maxTaskChars;
    if (oversized) {
      report(
        "limit",
        body,
        "prompt",
        "Prompt exceeds 120,000 characters.",
        "Split the thread.",
        id,
      );
    }
    const prompt = oversized ? "" : source.slice(body.start, body.end);
    const { text, ...scope } = promptFields(source, oversized ? empty : body, draft, report);
    const policy = reviewPolicy(text, review.hint);
    if (!oversized && !prompt.trim()) missing("prompt");
    if (prompt) {
      for (const key of requiredPromptFields) {
        if (integration && (key === "readOnlyRefs" || key === "filesToEditCreate")) continue;
        if (!fields[key]) missing(key);
      }
      if (text) {
        const { modelMatches, maxFixCycles } = policy.endOfCycleReview;
        if (!policy.reviewFresh) {
          issue(
            "fresh",
            "endOfCycleReview",
            "Fresh context is not locked.",
            "Require a fresh-context review.",
          );
        }
        if (!modelMatches) {
          issue(
            "policy",
            "endOfCycleReview",
            "Reviewer model or effort differs.",
            "Match the review header.",
          );
        }
        if (maxFixCycles === null || maxFixCycles > 2) {
          issue(
            "policy",
            "endOfCycleReview",
            "Missing or excessive fix-cycle cap.",
            "Allow at most two fix cycles.",
          );
        }
      } else if (fields.endOfCycleReview) missing("endOfCycleReview");
    }
    const hints = {
      kind: kinds[section],
      ...(run.hint && { runHint: run.hint }),
      ...(review.hint && { reviewHint: review.hint }),
    };
    const node: ScannedThread = {
      id,
      title,
      displayLabel,
      section,
      ...hints,
      declaredWave: wave,
      dependsOn,
      runRole: inferRoleFromThread(hints, "run"),
      reviewRole: inferRoleFromThread(hints, "review"),
      ...(run.pin && { runModel: run.pin }),
      ...(review.pin && { reviewModel: review.pin }),
      runWhy: run.why,
      reviewWhy: review.why,
      estPeakContext: peak ?? 0,
      ownedFiles,
      prompt,
      ...scope,
      ...policy,
    };
    threads.push(node);
    maps.push({
      section: span(header, fence?.end ?? metadata.end),
      header,
      metadata,
      prompt: body,
      fields,
    });
    byId.set(id, node);
    draft = undefined;
  }

  for (const block of blocks(source)) {
    if ("body" in block) {
      if (!block.closed) {
        report(
          "incomplete",
          block,
          "prompt",
          "Unclosed fence.",
          "Close the matching fence.",
          draft?.id,
        );
      }
      if (draft && !/^(?:text)?$/i.test(block.info)) {
        report(
          "format",
          block,
          "prompt",
          "Expected a text fence.",
          "Use a text prompt fence.",
          draft.id,
        );
      }
      finish(block);
      continue;
    }
    const text = block.text.trim();
    const marker = SECTION.exec(block.text);
    if (marker?.[1]) {
      finish();
      section = marker[1].toUpperCase();
      if (section === "A" && !document.title) {
        document.title = block.text
          .slice(marker[0].length)
          .replace(/^[\s:—-]+/, "")
          .trim();
        sourceMap.header = span(block);
      }
      continue;
    }
    if (!section && !document.title) {
      const title = /^#{1,6}\s+(.+)$/.exec(text)?.[1];
      if (title) {
        document.title = title.replace(/\s+#+$/, "").trim();
        sourceMap.header = span(block);
      }
    }
    if (section === "A" && text.includes("|")) {
      sourceMap.sectionA = span(
        sourceMap.sectionA === empty ? block : sourceMap.sectionA,
        block.end,
      );
      if (/^\|?\s*(?:\*\*)?thread\s+id\b/i.test(text) || /^[| :\t-]+$/.test(text)) continue;
      const row = parseRow(block);
      if (!row) {
        report(
          "summary",
          block,
          "sectionA",
          "Malformed summary row.",
          "Use the six Section A columns.",
        );
      } else {
        summary.push(row);
      }
      continue;
    }
    const heading = THREAD.exec(text);
    if (heading?.[1]) {
      finish();
      if (threads.length === PLAN_LIMITS.maxThreads) {
        report("limit", block, "threads", "More than 128 threads.", "Split the plan.");
        break;
      }
      const displayLabel = heading[1].replace(/\s+/g, " ");
      const id = threadId(displayLabel);
      if (!id) {
        report("format", block, "id", "Invalid thread ID.", "Use a canonical thread number.");
        continue;
      }
      const expected = id === "T0" ? "B" : id === "FINAL" ? "E" : id.startsWith("SI") ? "D" : "C";
      if (section !== expected) {
        report("stage", block, "section", "Misplaced thread.", `Move to Section ${expected}.`, id);
      }
      if (byId.has(id)) {
        report(
          "duplicate_id",
          block,
          "id",
          "Duplicate thread ID.",
          "Give each thread a unique ID.",
          id,
        );
      }
      draft = {
        id,
        displayLabel,
        section:
          section === "B" || section === "C" || section === "D" || section === "E"
            ? section
            : expected,
        title: heading[2]?.trim() ?? "",
        header: span(block),
        lastLine: block.line,
        fields: {},
        values: {},
      };
      continue;
    }
    if (!draft) continue;
    const bullet = /^[-*+]\s+\*\*([^:*]+)(?::\*\*|\*\*:)(.*)$/.exec(text);
    if (draft.collectingFiles && !bullet && /^\s+[-*+]\s+/.test(block.text)) {
      const file = text.slice(1).trim();
      const current = draft.values.ownedFiles;
      draft.values.ownedFiles = current ? `${current},${file}` : file;
      draft.fields.ownedFiles = span(draft.fields.ownedFiles ?? block, block.end);
      draft.metadata = span(draft.metadata ?? block, block.end);
      draft.lastLine = block.line;
      continue;
    }
    if (text) draft.collectingFiles = false;
    if (!bullet?.[1]) continue;
    const key = fieldKey(metadataKeys, bullet[1]);
    if (!key) continue;
    if (draft.fields[key]) {
      report("format", block, key, "Repeated field.", "Use one value per field.", draft.id);
      continue;
    }
    draft.metadata = span(draft.metadata ?? block, block.end);
    draft.lastLine = block.line;
    draft.fields[key] = span(block);
    draft.values[key] = bullet[2]?.trim() ?? "";
    draft.collectingFiles = key === "ownedFiles" && !draft.values[key];
  }
  finish();
  if (!threads.length) {
    report("incomplete", empty, "threads", "No threads.", "Add a thread header and fenced prompt.");
  }
  let summaryWaves: Map<PlanThreadId, number | null> | undefined;
  function waveOf(id: PlanThreadId) {
    if (!summaryWaves) {
      summaryWaves = new Map();
      for (const row of summary) {
        summaryWaves.set(row.id, waveAndDependencies(row.waveDependsOn).wave);
      }
    }
    return summaryWaves.get(id);
  }
  for (const row of summary) {
    const node = byId.get(row.id);
    if (!node || !agrees(row, node, waveOf)) {
      report(
        "summary",
        row.span,
        "sectionA",
        "Summary differs from thread metadata.",
        "Refresh Section A.",
        row.id,
      );
    }
  }
  return document;
}

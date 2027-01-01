import {
  type GraphAnalysis,
  ModelRoleId,
  type Pin,
  type PlanDocument,
  type PlanThreadId,
  type SourceSpan,
  ThreadNode,
  type ThreadSourceMap,
} from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import { is } from "effect/Schema";
import {
  blocks,
  dependencyField,
  list,
  modelSpec,
  PLAN_LIMITS,
  SECTION,
  type SummaryRow,
} from "./grammar.ts";
import { PLAN_DASH, WAVE_MAP_HEADER } from "./prompt.ts";
import { scanPlan } from "./scan.ts";

type ModelChoice = ModelRoleId | Pin;
type Changes = Partial<
  Pick<
    ThreadNode,
    | "title"
    | "declaredWave"
    | "dependsOn"
    | "ownedFiles"
    | "readOnlyRefs"
    | "estPeakContext"
    | "runWhy"
    | "reviewWhy"
    | "prompt"
  >
> & { readonly runModel?: ModelChoice; readonly reviewModel?: ModelChoice };

export type PlanSourcePatch = {
  /** Required to replace an existing Wave Map when the wire document omits scanned rows. */
  readonly originalSource?: string;
} & (
  | { kind: "update-thread"; threadId: PlanThreadId; changes: Changes }
  | { kind: "remap-role"; role: ModelRoleId; to: ModelChoice }
  | {
      kind: "refresh-summary";
      waves: GraphAnalysis["waves"];
      models?: ReadonlyMap<PlanThreadId, { run: Pin; review: Pin }>;
    }
);

type Replacement = Pick<SourceSpan, "start" | "end"> & { text: string };
const invalid = { ok: false, reason: "invalid" } as const;
const stale = { ok: false, reason: "stale" } as const;
const isRole = is(ModelRoleId);
const snapshotKeys = Object.keys(ThreadNode.fields) as (keyof ThreadNode)[];

function formatModel(choice: ModelChoice, role?: ModelRoleId): string | undefined {
  if (typeof choice === "string") return isRole(choice) ? `@${choice}` : undefined;
  const text = JSON.stringify(choice);
  if (text.includes("|") || !Equal.equals(modelSpec(text).pin, choice)) return undefined;
  return role ? `@${role} ${text}` : text;
}

function summaryEdits(
  source: string,
  document: PlanDocument,
  summary: readonly SummaryRow[],
  edit: Extract<PlanSourcePatch, { kind: "refresh-summary" }>,
  edits: Replacement[],
) {
  const nodes = new Map(document.threads.map((node) => [node.id, node]));
  const pins = new Map(document.roles.map(({ role, pin }) => [role, pin]));
  const rows: string[] = [];
  for (const [wave, ids] of edit.waves.entries()) {
    for (const id of ids) {
      const node = nodes.get(id);
      if (!node) return false;
      nodes.delete(id);
      const resolved = edit.models?.get(id);
      const cells = (["run", "review"] as const).map((side) => {
        const pin = resolved?.[side] ?? node[`${side}Model`] ?? pins.get(node[`${side}Role`]);
        const hint = node[`${side}Hint`];
        return pin ? formatModel(pin, node[`${side}Model`] && hint?.role) : hint?.raw;
      });
      if (cells.some((cell) => !cell || cell.includes("|"))) return false;
      const deps = node.dependsOn.join(", ") || "None";
      rows.push(
        `| ${id} | ${wave} / ${deps} | ${node.ownedFiles.length} | ${node.estPeakContext} | ${cells.join(" | ")} |`,
      );
    }
  }
  if (nodes.size || !rows.length) return false;

  // sectionA can span comments and fenced examples between table lines.
  const span = document.sourceMap.sectionA;
  const rowStarts = new Set(summary.map((row) => row.span.start));
  let heading: SourceSpan | undefined;
  let separatorLine = 0;
  const table: SourceSpan[] = [];
  for (const block of blocks(source)) {
    if (!("text" in block)) continue;
    const marker = SECTION.exec(block.text)?.[1];
    if (marker) {
      if (heading) break;
      if (marker.toUpperCase() === "A") heading = block;
    }
    if (!heading || block.start < span.start || block.end > span.end) continue;
    const text = block.text.trim().replace(/^\|/, "").trimStart();
    if (/^(?:\*\*)?thread\s+id(?:\*\*)?\s*\|\s*(?:\*\*)?wave\s*\/\s*depends\s+on\b/i.test(text)) {
      separatorLine = block.line + 1;
    } else if (
      !(block.line === separatorLine && /^[| :\t-]+$/.test(text)) &&
      !rowStarts.has(block.start)
    ) {
      continue;
    }
    table.push(block);
  }
  if (!heading) return false;
  const eol = source.match(/\r\n?|\n/)?.[0] ?? "\n";
  const output = [...WAVE_MAP_HEADER.split("\n"), ...rows];
  if (!table.length) {
    edits.push({ start: heading.end, end: heading.end, text: eol + output.join(eol) });
  } else {
    for (const [i, line] of table.entries()) {
      const text = i === table.length - 1 ? output.slice(i).join(eol) : (output[i] ?? "");
      edits.push({ start: line.start, end: line.end, text });
    }
  }
  return true;
}

function promptEdits(source: string, map: ThreadSourceMap, text: string, edits: Replacement[]) {
  if (!text.trim() || text.length > PLAN_LIMITS.maxTaskChars) return false;
  const { start, end } = map.prompt;
  const opening = /(?:^|[\r\n]) {0,3}(`{3,}|~{3,})[^\r\n]*(\r\n?|\n)$/;
  const before = source.slice(map.metadata.end, start);
  const fence = opening.exec(before);
  const closing = /^(\r\n?|\n)?( *)(`{3,}|~{3,})\s*$/.exec(source.slice(end, map.section.end));
  const marker = fence?.[1];
  if (!marker || !closing?.[3]?.startsWith(marker)) return false;
  let size = marker.length;
  for (const run of text.matchAll(marker.startsWith("`") ? /`+/g : /~+/g)) {
    size = Math.max(size, run[0].length + 1);
  }
  if (size > marker.length) {
    const wider = marker.charAt(0).repeat(size);
    const at = map.metadata.end + fence.index + fence[0].indexOf(marker);
    edits.push({ start: at, end: at + marker.length, text: wider });
    if (closing[3].length < size) {
      const at = end + (closing[1]?.length ?? 0) + (closing[2]?.length ?? 0);
      edits.push({ start: at, end: at + closing[3].length, text: wider });
    }
  }
  edits.push({
    start,
    end,
    text: closing[1] ? text : text + fence[2],
  });
  return true;
}

function threadEdits(
  source: string,
  node: ThreadNode,
  map: ThreadSourceMap,
  changes: Changes,
  edits: Replacement[],
) {
  const { fields } = map;
  const replacePrompt = changes.prompt !== undefined && changes.prompt !== node.prompt;
  function value(span: SourceSpan | undefined, text: string) {
    if (!span || /[\r\n]/.test(text)) return false;
    const original = source.slice(span.start, span.end);
    const prefix = /^[^:\r\n]*:(?:\*\*)?[ \t]*/.exec(original)?.[0];
    if (!prefix) return false;
    const start = span.start + prefix.length;
    edits.push({ start, end: Math.max(start, span.start + original.trimEnd().length), text });
    return true;
  }
  if (changes.title !== undefined) {
    const { start, end } = map.header;
    const header = source.slice(start, end);
    if (!changes.title.trim() || /[\r\n]/.test(changes.title)) return false;
    const at = header.indexOf(":") + 1;
    const title = header.indexOf(node.title, at);
    edits.push({
      start: start + title,
      end: start + title + node.title.length,
      text: changes.title,
    });
  }
  if (changes.declaredWave !== undefined || changes.dependsOn !== undefined) {
    const wave = changes.declaredWave === undefined ? node.declaredWave : changes.declaredWave;
    const deps = (changes.dependsOn ?? node.dependsOn).join(", ") || "None";
    if (wave === null || !Number.isSafeInteger(wave) || wave < 0) return false;
    const field = dependencyField(fields);
    if (field !== "dependsOn") {
      if (!value(fields[field], `${wave} / ${deps}`)) return false;
    } else {
      if (changes.declaredWave !== undefined && !value(fields.wave, String(wave))) return false;
      if (changes.dependsOn && !value(fields.dependsOn, deps)) return false;
    }
  }
  const peak = changes.estPeakContext;
  if (
    peak !== undefined &&
    (!Number.isSafeInteger(peak) || peak < 0 || !value(fields.estPeakContext, String(peak)))
  )
    return false;
  for (const key of ["ownedFiles", "readOnlyRefs"] as const) {
    const paths = changes[key];
    if (!paths) continue;
    const owned = key === "ownedFiles";
    const text = paths.join(", ") || "None";
    if (
      paths.length > (owned ? PLAN_LIMITS.maxOwnedFiles : PLAN_LIMITS.maxReadOnlyRefs) ||
      !Equal.equals(list(text), paths)
    )
      return false;
    if (owned && !value(fields.ownedFiles, text)) return false;
    if (!replacePrompt && !value(owned ? fields.filesToEditCreate : fields.readOnlyRefs, text))
      return false;
  }
  for (const side of ["run", "review"] as const) {
    const field = `${side}Model` as const;
    const choice = changes[field];
    const reason = changes[`${side}Why`];
    if (choice === undefined && reason === undefined) continue;
    const hint = node[`${side}Hint`];
    const model = choice === undefined ? hint?.raw : formatModel(choice, node[`${side}Role`]);
    const span = fields[field];
    if (!model || !span) return false;
    const original = source.slice(span.start, span.end);
    if (reason === undefined && hint) {
      const at = original.indexOf(hint.raw, original.indexOf(":") + 1);
      if (at < 0) return false;
      edits.push({ start: span.start + at, end: span.start + at + hint.raw.length, text: model });
    } else if (!value(span, reason ? `${model} ${PLAN_DASH} ${reason}` : model)) return false;
    if (side === "review" && choice !== undefined && !replacePrompt) {
      const review = fields.endOfCycleReview;
      if (!review || !hint) return false;
      const name = hint.model ?? hint.role;
      if (!name) return false;
      const escape = (part: string) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const effort = hint.effort ? `(?:\\s+|\\s*/\\s*)${escape(hint.effort)}` : "";
      const selection = new RegExp(
        `(?<![\\w@./-])${hint.model ? "" : "@?"}${escape(name)}${effort}(?=[\\s,;.!?\\x60*)]|$)`,
        "i",
      );
      const body = source.slice(review.start, review.end);
      const directives = body.matchAll(
        /(?:configured to run|review(?:er| subagent)? (?:on|with|using)|model:)\s+/gi,
      );
      const directive = directives.next().value;
      if (!directives.next().done) return false;
      const offset = directive ? directive.index + directive[0].length : body.indexOf(":") + 1;
      const candidates = body.slice(offset);
      const match = selection.exec(candidates);
      if (!match || (!directive && selection.test(candidates.slice(match.index + match[0].length))))
        return false;
      const next = typeof choice === "string" ? model : `${choice[1]} ${choice[2]}`;
      const start = review.start + offset + match.index;
      edits.push({ start, end: start + match[0].length, text: next });
    }
  }
  return !replacePrompt || promptEdits(source, map, changes.prompt, edits);
}

export function applyPlanEdit(
  source: string,
  document: PlanDocument,
  edit: PlanSourcePatch,
): { ok: true; source: string } | { ok: false; reason: "stale" | "missing_thread" | "invalid" } {
  if (
    edit.kind === "update-thread" &&
    !document.threads.some((node) => node.id === edit.threadId)
  ) {
    return { ok: false, reason: "missing_thread" };
  }
  if (edit.originalSource !== undefined && edit.originalSource !== source) return stale;
  // Wire maps contain offsets, not raw snapshots. Re-scan before trusting even same-length spans.
  const current = scanPlan(source);
  if (
    current.title !== document.title ||
    current.threads.length !== document.threads.length ||
    ("summary" in document && !Equal.equals(current.summary, document.summary)) ||
    (edit.kind === "refresh-summary" &&
      edit.originalSource === undefined &&
      !("summary" in document) &&
      current.sourceMap.sectionA.end !== 0) ||
    !Equal.equals(current.sourceMap.threads, document.sourceMap.threads) ||
    !Equal.equals(current.sourceMap.sectionA, document.sourceMap.sectionA)
  )
    return stale;
  const edits: Replacement[] = [];
  const ids = new Set<PlanThreadId>();
  for (const [index, node] of document.threads.entries()) {
    const live = current.threads[index];
    const map = document.sourceMap.threads[index];
    if (!live || !map || snapshotKeys.some((key) => !Equal.equals(live[key], node[key])))
      return stale;
    if (ids.has(node.id)) return invalid;
    ids.add(node.id);
    if (edit.kind === "refresh-summary") continue;
    if (edit.kind === "update-thread") {
      if (node.id === edit.threadId && !threadEdits(source, node, map, edit.changes, edits))
        return invalid;
    } else if (edit.kind === "remap-role") {
      const changes = {
        ...(!node.runModel && node.runRole === edit.role && { runModel: edit.to }),
        ...(!node.reviewModel && node.reviewRole === edit.role && { reviewModel: edit.to }),
      };
      if (!threadEdits(source, node, map, changes, edits)) return invalid;
    }
  }
  if (
    edit.kind === "refresh-summary" &&
    !summaryEdits(source, document, current.summary, edit, edits)
  )
    return invalid;
  if (!edits.length) return invalid;
  let end = source.length;
  const parts: string[] = [];
  for (const replacement of edits.sort((a, b) => b.start - a.start)) {
    if (replacement.end > end) return invalid;
    parts.push(source.slice(replacement.end, end), replacement.text);
    end = replacement.start;
  }
  parts.push(source.slice(0, end));
  const updated = parts.reverse().join("");
  if (
    edit.kind === "remap-role" &&
    document.threads.some((n) => !n.reviewModel && n.reviewRole === edit.role)
  ) {
    const scanned = scanPlan(updated);
    for (const [index, node] of document.threads.entries()) {
      if (
        !node.reviewModel &&
        node.reviewRole === edit.role &&
        !scanned.threads[index]?.endOfCycleReview.modelMatches
      )
        return invalid;
    }
  }
  if (
    edit.kind === "update-thread" &&
    (edit.changes.reviewModel ||
      edit.changes.prompt !== undefined ||
      edit.changes.ownedFiles ||
      edit.changes.readOnlyRefs)
  ) {
    const scanned = scanPlan(updated);
    // Prompt lists interpret annotations such as "(edit)" that metadata treats as literal paths.
    const { prompt, ownedFiles, readOnlyRefs, reviewModel } = edit.changes;
    const node = scanned.threads.find((thread) => thread.id === edit.threadId);
    if (
      !node ||
      scanned.diagnostics.some(
        (d) => d.code === "limit" && (!d.threadId || d.threadId === edit.threadId),
      ) ||
      (ownedFiles && !Equal.equals(node.ownedFiles, ownedFiles)) ||
      ((ownedFiles || prompt !== undefined) &&
        !Equal.equals(node.filesToEditCreate, node.ownedFiles)) ||
      (readOnlyRefs && !Equal.equals(node.readOnlyRefs, readOnlyRefs)) ||
      (reviewModel && !node.endOfCycleReview.modelMatches)
    )
      return invalid;
  }
  return { ok: true, source: updated };
}

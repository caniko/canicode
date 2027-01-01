import {
  ModelRoleId,
  Pin,
  PlanThreadId,
  type ModelHint,
  type ParseDiagnostic,
  type PlanDocument as ContractDocument,
  type SourceSpan,
  type ThreadNode,
} from "@t3tools/contracts";
import { is } from "effect/Schema";

export const PLAN_LIMITS = {
  maxBytes: 524_288,
  maxThreads: 128,
  maxEdges: 1024,
  maxOwnedFiles: 5,
  maxReadOnlyRefs: 32,
  maxRoles: 64,
  maxDiagnostics: 256,
  maxTaskChars: 120_000,
} as const;

export interface SummaryRow {
  readonly id: PlanThreadId;
  readonly waveDependsOn: string;
  readonly ownedFilesCount: number;
  readonly estPeakContext: number;
  readonly runModel: string;
  readonly reviewModel: string;
  readonly span: SourceSpan;
}

// Keep scanner evidence local: the wire document only carries executable fields.
export interface ScannedThread extends ThreadNode {
  readonly filesToEditCreate: readonly string[];
  readonly verificationCommands: readonly string[];
  readonly endOfCycleReview: {
    readonly text: string;
    readonly modelMatches: boolean;
    readonly maxFixCycles: number | null;
  };
}

export interface PlanDocument extends ContractDocument {
  readonly summary: readonly SummaryRow[];
  readonly diagnostics: readonly ParseDiagnostic[];
  readonly threads: readonly ScannedThread[];
  readonly sourceMap: ContractDocument["sourceMap"] & { readonly header: SourceSpan };
}

export interface Line extends SourceSpan {
  readonly text: string;
}

export function* lines(source: string, start = 0, line = 1, end = source.length): Generator<Line> {
  const breaks = /\r\n?|\n/g;
  breaks.lastIndex = start;
  while (start < end) {
    const next = breaks.exec(source);
    const stop = Math.min(next?.index ?? end, end);
    yield { start, end: stop, line, text: source.slice(start, stop) };
    if (stop === end) break;
    line++;
    start = breaks.lastIndex;
  }
}

export interface Fence extends SourceSpan {
  readonly info: string;
  readonly body: SourceSpan;
  readonly closed: boolean;
}

// Both the cheap marker check and the full scanner must skip the same opaque blocks.
export function* blocks(source: string): Generator<Line | Fence> {
  let open: { marker: string; info: string; at: Line; bodyStart: number } | undefined;
  let lastEnd = 0;
  for (const row of lines(source, source.startsWith("\uFEFF") ? 1 : 0)) {
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(row.text);
    if (open) {
      if (fence?.[1]?.startsWith(open.marker) && !fence[2]?.trim()) {
        const { start, line } = open.at;
        yield {
          start,
          line,
          end: row.end,
          info: open.info,
          body: { start: open.bodyStart, end: lastEnd, line: line + 1 },
          closed: true,
        };
        open = undefined;
      } else {
        lastEnd = row.end;
      }
    } else if (fence?.[1]) {
      const eol = source.startsWith("\r\n", row.end) ? 2 : 1;
      lastEnd = Math.min(row.end + eol, source.length);
      open = { marker: fence[1], info: fence[2]?.trim() ?? "", at: row, bodyStart: lastEnd };
    } else {
      yield row;
    }
  }
  if (open) {
    const { start, line } = open.at;
    yield {
      start,
      line,
      end: source.length,
      body: {
        start: open.bodyStart,
        end: source.length,
        line: open.at.end === source.length ? line : line + 1,
      },
      info: open.info,
      closed: false,
    };
  }
}

export const SECTION = /^ {0,3}#{2,4}[ \t]+Section[ \t]+([A-E])\b/i;
export const THREAD =
  /^\*\*(Thread\s+\d+|Subsystem\s+Integration\s+\d+|Final\s+Thread)\s*:(.*)\*\*$/i;

export function hasPlanDocumentMarker(source: string): boolean {
  for (const block of blocks(source)) {
    if ("text" in block && SECTION.test(block.text)) return true;
  }
  return false;
}

export function unquote(text: string): string {
  return text
    .trim()
    .replace(/^(`|\*\*)(.*)\1$/, "$2")
    .trim();
}

const isId = is(PlanThreadId);
export function threadId(label: string): PlanThreadId | undefined {
  const id = unquote(label)
    .toUpperCase()
    .replace(/^THREAD\s+/, "T")
    .replace(/^SUBSYSTEM\s+INTEGRATION\s+/, "SI")
    .replace(/^FINAL\s+THREAD$/, "FINAL");
  return isId(id) ? id : undefined;
}

export function dependencyField(fields: Readonly<Record<string, SourceSpan>> | undefined) {
  if (fields?.waveDependsOn) return "waveDependsOn";
  return fields?.wave && !fields.dependsOn ? "wave" : "dependsOn";
}

export function waveAndDependencies(value: string) {
  const match = /^(?:wave\s*)?(\d+)\s*(?:[/;,:-]\s*|\(\s*)?(?:depends\s+on\s*:?\s*)?(.*)$/i.exec(
    value.replaceAll("`", "").trim().replace("*(", "(").replace(/\)\*$/, ")"),
  );
  const wave = Number(match?.[1]);
  const dependencies = match?.[2]?.replace(/\)$/, "").trim() ?? "";
  return {
    wave: Number.isSafeInteger(wave) ? wave : null,
    dependencies: /^sequential prerequisite$/i.test(dependencies) ? "None" : dependencies,
  };
}

export function list(value: string, limit?: number): string[] {
  const text = value
    .trim()
    .replace(/^\[(.*)\]$/, "$1")
    .trim();
  if (!text || /^(?:none|n\/a|—|-|\[\])$/i.test(unquote(text))) return [];
  return text.split(/[,;]/, limit).map(unquote);
}

export function contextTokens(value: string): number | undefined {
  const match = /^[~≈<≤]?\s*(\d[\d,_]*(?:\.\d+)?)(?:\s*([km]))?(?:\s*tokens?)?$/i.exec(
    unquote(value),
  );
  if (!match?.[1]) return undefined;
  const unit = match[2]?.toLowerCase();
  const tokens =
    Number(match[1].replace(/[,_]/g, "")) * (unit === "k" ? 1_000 : unit === "m" ? 1_000_000 : 1);
  return Number.isSafeInteger(tokens) ? tokens : undefined;
}

const isRole = is(ModelRoleId);
const isPin = is(Pin);
const EFFORT =
  /[\s/:(](?:effort\s*[:=]\s*)?(off|none|auto|minimal|low|medium|high|xhigh|max)(?:\s+effort)?\)?$/i;

export function modelSpec(value: string): { hint?: ModelHint; pin?: Pin; why: string } {
  const dash = value.search(/—/);
  const raw = unquote(dash < 0 ? value : value.slice(0, dash));
  const why =
    dash < 0
      ? ""
      : value
          .slice(dash + 1)
          .trim()
          .replace(/^\*(.*)\*$/, "$1")
          .trim();
  if (!raw) return { why };
  const tagged = /^(?:role\s*:\s*|@)(\S*)(.*)$/i.exec(raw);
  let role: ModelRoleId | undefined;
  let spec = raw;
  if (tagged) {
    if (!isRole(tagged[1])) return { why };
    role = tagged[1];
    spec = tagged[2]!.trim();
    if (!spec) return { hint: { raw, role }, why };
    if (!spec.startsWith("[")) return { why };
  }
  if (spec.startsWith("[")) {
    if (!spec.endsWith("]")) return { why };
    const tuple = list(spec, 4).map((part) => part.replace(/^"(.*)"$/, "$1"));
    return isPin(tuple)
      ? { hint: { raw, model: tuple[1], effort: tuple[2], ...(role && { role }) }, pin: tuple, why }
      : { why };
  }
  const text = raw.replaceAll("`", "");
  const tier = EFFORT.exec(text);
  const effort = tier?.[1]?.toLowerCase();
  const name = text
    .slice(0, tier?.index)
    .trim()
    .replace(/[/:(]$/, "")
    .trim();
  const colon = name.indexOf(":");
  const model = name.slice(colon + 1).trim();
  if (!model) return { why };
  const hint = { raw, model, ...(effort ? { effort } : {}) };
  if (colon < 0) return { hint, why };
  const pin = [name.slice(0, colon).trim(), model, effort];
  return isPin(pin) ? { hint, pin, why } : { why };
}

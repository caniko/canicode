import type {
  GraphAnalysis,
  ParseDiagnostic,
  PlanDocument,
  PlanThreadId,
} from "@t3tools/contracts";

import { isHostPath } from "../path.ts";
import { PLAN_LIMITS } from "./grammar.ts";

type RepoPath = { ok: true; display: string; key: string; isGlob: boolean };
type StateBudget = { remainingStates: number };
type Intersection = {
  overlaps: boolean;
  witness?: string;
  budgetExceeded?: boolean;
  unsupported?: boolean;
};

const GLOB_SYNTAX = /[*?[\]{}]|^(?:\.[\\/]+)*!|[+@!]\(/u;
const UNSUPPORTED = /[[\]{}]|^!|[*?+@!]\(|[^/]\*\*|\*\*[^/]/u;
const MAX_STATES = 250_000;

function foldCase(value: string) {
  // Round-trip case to also catch expansions and the positional Greek final sigma.
  return value
    .toUpperCase()
    .toLowerCase()
    .replaceAll("ς", "σ")
    .replaceAll("ß", "ss")
    .normalize("NFC");
}

export function normalizeRepoPath(raw: string): RepoPath | { ok: false; reason: string } {
  if (/[\p{Cc}\p{Cs}]/u.test(raw)) {
    return {
      ok: false,
      reason: "File paths cannot contain control characters or invalid Unicode.",
    };
  }
  const path = raw.replaceAll("\\", "/").normalize("NFC");
  if (path.startsWith("/") || /(?:^|\/)\.\.(?:\/|$)/u.test(path)) {
    return { ok: false, reason: "Use a repository-relative path without parent traversal." };
  }
  const display = path
    .split("/")
    .filter((part) => part && part !== ".")
    .join("/");
  if (!display.trim() || path.endsWith("/") || path.endsWith("/.")) {
    return { ok: false, reason: "A file name is required, not a directory." };
  }
  if (isHostPath(display) || display === "~" || /^[a-z]:/iu.test(display)) {
    return { ok: false, reason: "Host and drive paths are not repository-relative." };
  }
  const isGlob = GLOB_SYNTAX.test(display);
  if (isGlob) {
    if (UNSUPPORTED.test(display)) {
      return { ok: false, reason: "Preview supports only *, ? and whole-segment ** globs." };
    }
    if (display.length > 512 || (display.length > 256 && [...display].length > 256)) {
      return { ok: false, reason: "Glob patterns cannot exceed 256 characters." };
    }
  } else if (
    display.length > 4096 ||
    (display.length * 3 > 4096 && new TextEncoder().encode(display).length > 4096)
  ) {
    return { ok: false, reason: "File paths cannot exceed 4,096 UTF-8 bytes." };
  }
  return { ok: true, display, key: foldCase(display), isGlob };
}

// A virtual final slash gives every segment the same transition. ** can exit
// only at a boundary, so **/ matches zero or more complete segments.
function tokens(path: RepoPath) {
  const chars: string[] = [];
  const alternate: number[] = [];
  const jump: number[] = [];
  for (const part of path.display.split("/")) {
    if (part === "**") {
      chars.push(part);
      continue;
    }
    if (/\P{ASCII}/u.test(part)) {
      // Keep each base with its combining marks. Folding can contract J + caron
      // or expand ß, independently even within a single segment.
      for (const [unit] of part.matchAll(/.\p{M}*/gsu)) {
        const start = chars.length;
        chars.push(...unit);
        const folded = foldCase(unit);
        if (folded !== unit && (unit.length > 1 || folded.length > 1)) {
          const end = chars.length - 1;
          alternate[start] = chars.length;
          chars.push(...folded);
          jump[end] = chars.length;
        }
      }
    } else {
      chars.push(...part);
    }
    chars.push("/");
  }
  return { chars, alternate, jump };
}

type Segment = "root" | "empty" | "blank" | "dot" | "incomplete" | "letter" | "name" | "filler";

// Keep invalid segment endings distinct in the product: e.g. the empty
// expansion of .* is '.', but consuming another character yields a file.
function advance(segment: Segment, char: string): Segment | undefined {
  if ((segment === "root" || segment === "blank") && !char.trim()) return "blank";
  if (segment === "root") {
    if (char === "!") return undefined;
    if (char === "~") return "incomplete";
    if (/^[a-z]$/iu.test(char)) return "letter";
  }
  if (segment === "letter" && char === ":") return undefined;
  if (char === ".") {
    if (segment === "root" || segment === "empty") return "dot";
    if (segment === "dot") return "incomplete";
  }
  return "name";
}

function intersect(
  a: RepoPath,
  b: RepoPath,
  budget: StateBudget,
  mode: "exact" | "write" | "obstruction",
): Intersection {
  if (!a.isGlob && !b.isGlob) {
    if (a.key === b.key && mode !== "obstruction") return { overlaps: true, witness: a.display };
    const shorter = a.key.length < b.key.length ? a : b;
    const longer = shorter === a ? b : a;
    if (
      mode !== "exact" &&
      longer.key[shorter.key.length] === "/" &&
      longer.key.startsWith(shorter.key)
    ) {
      return { overlaps: true, witness: shorter.display };
    }
    return { overlaps: false };
  }

  // Prefer a concrete file's spelling when both sides supply the same literal.
  const first = a.isGlob ? b : a;
  const left = tokens(first);
  const right = tokens(first === a ? b : a);
  const seen = new Set<string>();
  const stack: { i: number; j: number; segment: Segment; path: string }[] = [
    { i: 0, j: 0, segment: "root", path: "" },
  ];
  while (stack.length) {
    const { i, j, segment, path } = stack.pop()!;
    const state = `${i}:${j}:${segment}`;
    if (seen.has(state)) continue;
    if (budget.remainingStates <= 0) return { overlaps: false, budgetExceeded: true };
    budget.remainingStates--;
    seen.add(state);

    const x = left.chars[i];
    const y = right.chars[j];
    if (segment === "empty" && (!x || !y)) {
      const exact = !x && !y;
      if (exact ? mode !== "obstruction" : mode !== "exact") {
        let witness = path.slice(0, -1);
        // Folding may use more bytes than the original concrete spelling.
        if (witness.length * 3 > 4096 && !normalizeRepoPath(witness).ok) {
          witness = first.display.split("/", witness.split("/").length).join("/");
        }
        if (witness.trim()) return { overlaps: true, witness };
      }
    }
    const altI = left.alternate[i];
    const altJ = right.alternate[j];
    if (altI !== undefined) stack.push({ i: altI, j, segment, path });
    if (altJ !== undefined) stack.push({ i, j: altJ, segment, path });
    const boundary = segment === "root" || segment === "empty";
    if (x === "*" || (x === "**" && boundary)) {
      stack.push({ i: i + 1, j, segment, path });
    }
    if (y === "*" || (y === "**" && boundary)) {
      stack.push({ i, j: j + 1, segment, path });
    }
    if (!x || !y) continue;

    const repeatX = x === "*" || x === "**";
    const repeatY = y === "*" || y === "**";
    const nextI = repeatX ? i : (left.jump[i] ?? i + 1);
    const nextJ = repeatY ? j : (right.jump[j] ?? j + 1);
    if (
      (x === "/" || x === "**") &&
      (y === "/" || y === "**") &&
      (segment === "name" ||
        segment === "letter" ||
        segment === "filler" ||
        (segment === "blank" && left.chars[nextI] && right.chars[nextJ]))
    ) {
      stack.push({ i: nextI, j: nextJ, segment: "empty", path: `${path}/` });
    }
    if (x === "/" || y === "/") continue;
    const anyX = repeatX || x === "?";
    const anyY = repeatY || y === "?";
    if (!anyX && !anyY && x !== y && foldCase(x) !== foldCase(y)) continue;
    const char = !anyX ? x : !anyY ? y : "0";
    // A wildcard between a base and a combining mark can be necessary to keep
    // the witness in NFC. Don't merge that state with the zero-length match.
    const next = anyX && anyY ? "filler" : advance(segment, char);
    if (!next) continue;
    const prefix = path + char;
    if (char.charCodeAt(0) > 127 && prefix !== prefix.normalize("NFC")) continue;
    stack.push({ i: nextI, j: nextJ, segment: next, path: prefix });
  }
  return { overlaps: false };
}

export function globsOverlap(a: string, b: string, budget: StateBudget): Intersection {
  const left = normalizeRepoPath(a);
  const right = normalizeRepoPath(b);
  if (!left.ok || !right.ok) return { overlaps: false, unsupported: true };
  return intersect(left, right, budget, "exact");
}

type Field = "ownedFiles" | "readOnlyRefs";

export function validateOwnership(
  document: PlanDocument,
  analysis: GraphAnalysis,
): readonly ParseDiagnostic[] {
  const diagnostics: ParseDiagnostic[] = [];
  const budget = { remainingStates: MAX_STATES };
  let exhausted = false;
  const writers: { id: PlanThreadId; files: RepoPath[] }[] = [];

  // GraphAnalysis exposes edges, not ancestor sets. Query only the dependency
  // chains of writers; neither source order nor wave numbers imply ordering.
  const parents = new Map<PlanThreadId, PlanThreadId[]>();
  for (const { from, to } of analysis.edges) {
    const direct = parents.get(to);
    if (direct) direct.push(from);
    else parents.set(to, [from]);
  }
  const chains = new Map<PlanThreadId, Set<PlanThreadId>>();
  function ancestors(id: PlanThreadId) {
    const cached = chains.get(id);
    if (cached) return cached;
    const chain = new Set<PlanThreadId>([id]);
    for (const next of chain) {
      for (const parent of parents.get(next) ?? []) chain.add(parent);
    }
    chain.delete(id);
    chains.set(id, chain);
    return chain;
  }

  for (const [index, thread] of document.threads.entries()) {
    const source = document.sourceMap.threads[index]!;
    function report(
      field: Field,
      code: ParseDiagnostic["code"],
      message: string,
      fix: string,
      related?: PlanThreadId,
    ) {
      diagnostics.push({
        code,
        severity: "error",
        threadId: thread.id,
        ...(related ? { relatedIds: [related] } : {}),
        field,
        line: (source.fields[field] ?? source.metadata).line,
        column: 1,
        message,
        fix,
      });
    }

    const count = thread.ownedFiles.length;
    if (!count || count > PLAN_LIMITS.maxOwnedFiles) {
      report(
        "ownedFiles",
        "ownership",
        `${thread.id} declares ${count} owned files.`,
        `Declare 1–${PLAN_LIMITS.maxOwnedFiles} concrete files.`,
      );
    }

    function collect(field: Field) {
      const unique = new Map<string, RepoPath>();
      for (const raw of thread[field]) {
        const path = normalizeRepoPath(raw);
        if (!path.ok) {
          report(
            field,
            GLOB_SYNTAX.test(raw) ? "glob" : "ownership",
            `${raw}: ${path.reason}`,
            "Specify a concrete repository-relative file.",
          );
          continue;
        }
        if (path.isGlob) {
          report(
            field,
            "glob",
            `${path.display} is a Preview-only pattern.`,
            "List the concrete files before Prepare.",
          );
        }
        if (unique.has(path.key)) {
          report(field, "ownership", `Duplicate path: ${path.display}.`, "List each file once.");
        } else {
          unique.set(path.key, path);
        }
      }
      return [...unique.values()];
    }

    function compare(
      file: RepoPath,
      other: RepoPath,
      field: Field,
      mode: "write" | "obstruction" = "write",
      writer?: PlanThreadId,
    ) {
      if (exhausted && (file.isGlob || other.isGlob)) return;
      const result = intersect(file, other, budget, mode);
      if (result.budgetExceeded) {
        exhausted = true;
        report(
          field,
          "glob",
          "Preview exceeded the 250,000-state glob intersection limit.",
          "Replace patterns with concrete files.",
          writer,
        );
      } else if (result.overlaps) {
        report(
          field,
          writer ? "conflict" : "ownership",
          `${thread.id}: ${file.display} conflicts with ${writer ?? field} (${other.display}) at ${result.witness}.`,
          writer
            ? "Assign distinct files or order the writers by dependency."
            : "Keep file and directory paths distinct, and remove read-only references to owned files.",
          writer,
        );
      }
    }

    const files = collect("ownedFiles");
    const refs = collect("readOnlyRefs");
    for (const [i, ref] of refs.entries()) {
      for (let j = 0; j < i; j++) compare(ref, refs[j]!, "readOnlyRefs", "obstruction");
    }
    if (!files.length) continue;
    for (const [i, file] of files.entries()) {
      for (let j = 0; j < i; j++) compare(file, files[j]!, "ownedFiles");
      for (const ref of refs) compare(file, ref, "readOnlyRefs");
    }
    for (const writer of writers) {
      if (ancestors(thread.id).has(writer.id) || ancestors(writer.id).has(thread.id)) continue;
      for (const file of files) {
        for (const other of writer.files) compare(file, other, "ownedFiles", "write", writer.id);
      }
    }
    writers.push({ id: thread.id, files });
  }
  return diagnostics;
}

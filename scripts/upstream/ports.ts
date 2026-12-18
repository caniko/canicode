// @effect-diagnostics nodeBuiltinImport:off -- Match the scanner's POSIX glob semantics; Effect Path has no glob matcher.
import * as NodePath from "node:path";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import type { WatchConfig } from "../upstream-watch.ts";
import { type Ledger, one, rows, transaction } from "./ledger.ts";
import type { Commit } from "./manifest.ts";
import { Commands, ensure, failure, github, parse, repo, root, sha256 } from "./runtime.ts";

export const sources = new Map([
  ["pingdotgg/t3code", "upstream"], ["MiaAI-Lab/m3code", "m3code"], ["shuv1337/s2code", "s2code"], ["zt-hky/k-code", "kcode"],
]);
export const threeDays = 3 * 86_400_000;
export type Evidence = Commit & { issue: string | null };
export interface Port {
  source: string; base: string; tree: string; branch: string; candidates: string[];
  head: string | null; pr: number | null; review_issue?: string;
}
export type SavedPort = Omit<Port, "candidates"> & { candidates: string };
export type Published = Port & { head: string; pr: number };
export type Files = { additions: { path: string; contents: string }[]; deletions: { path: string }[] };
type Payload = { payload_json: string; paperclip_issue_id: string | null };
interface PendingGroup { members: Evidence[]; late: Evidence[] }
function evidence(row: Payload): Evidence {
  return { ...JSON.parse(row.payload_json), issue: row.paperclip_issue_id };
}

// A port's approval belongs to a frozen set of IDs, never to the SHA alone. Late
// observations contribute policy and scope, but not their independent issue links.
export function pending(db: Ledger, port: Port) {
  const members: Evidence[] = [];
  const late: Evidence[] = [];
  const ids = new Set(port.candidates);
  for (const payload of rows<Payload>(db, `SELECT payload_json,paperclip_issue_id FROM candidates
    WHERE sha=? AND kind='commit' AND disposition='pending'`, port.source)) {
    const row = evidence(payload);
    (ids.has(row.candidateId) ? members : late).push(row);
  }
  return { members, late };
}

export const gitCommand = Effect.fn("Port.git")(function* (args: string[], allowConflict = false) {
  const cwd = yield* Config.String("CANICODE_CHECKOUT");
  const PATH = yield* Config.String("PATH");
  return yield* (yield* Commands).run("git", ["--no-replace-objects", "-c", "maintenance.auto=false", "-c",
    "fetch.recurseSubmodules=false", ...args], { cwd, allowConflict,
    env: { PATH, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
});
export const git = (...args: string[]) => gitCommand(args).pipe(Effect.map(({ output }) => output));
export const oid = Effect.fn("Port.oid")(function* (...args: string[]) {
  const value = (yield* git(...args)).toString().trim();
  yield* ensure(/^[a-f0-9]{40}$/.test(value), "expected a single Git object");
  return value;
});
export const fetchOrigin = (branch: string) => git("fetch", "--no-tags", "--no-write-fetch-head", "--no-prune",
  `https://github.com/${repo}.git`, `refs/heads/${branch}:refs/remotes/origin/${branch}`);
export const inventory = Effect.fn("Port.inventory")(function* (db: Ledger, base: string, dry: boolean, now: number) {
  const cycle = Math.floor((now - Date.UTC(2026, 11, 14, 7)) / threeDays);
  yield* ensure(cycle >= 0, "review schedule not started");
  const raw = yield* git("show", `${base}:docs/internals/upstream-watch.json`);
  yield* ensure(sha256(raw) === "ccd7a52908c388ab3165f2e512ebecef014c6ddf863fcd37a40cff0098d51672",
    "upstream watch policy changed; qualify before publication");
  const policy = yield* parse<WatchConfig>(raw);
  yield* ensure(!one(db, "SELECT 1 FROM run_history_gap"), "incomplete scan history");
  yield* ensure(!one(db, "SELECT 1 FROM missing_artifacts LIMIT 1"), "missing scan artifacts");
  const prior = one<{ cutoff: string }>(db, "SELECT cutoff FROM integration_cycles WHERE cycle=?", cycle);
  if (prior) return { cutoff: prior.cutoff, policy };
  const { cutoff } = one<{ cutoff: string }>(db, "SELECT max(generated_at) AS cutoff FROM ingested_runs WHERE run_id IS NOT NULL")!;
  const age = now - Date.parse(cutoff);
  yield* ensure(cutoff && age >= 0 && age < threeDays, "no recent successful hosted scan");
  if (!dry) {
    for (const [name, remote] of sources) {
      const patterns = policy.repositories[name]!.watchedBranchPatterns;
      yield* git("fetch", "--no-tags", "--no-write-fetch-head", "--prune", "--atomic", `https://github.com/${name}.git`,
        ...patterns.map((p) => `+refs/heads/${p}:refs/canicode-watch/${remote}/${p}`));
    }
  }
  db.prepare("INSERT INTO integration_cycles VALUES (?,?)").run(cycle, cutoff);
  return { cutoff, policy };
});

export const queue = Effect.fn("Port.queue")(function* (db: Ledger, cutoff: string, base: string, policy: WatchConfig, dry: boolean) {
  const groups = new Map<string, Evidence[]>();
  for (const payload of rows<Payload>(db, `SELECT payload_json,paperclip_issue_id FROM candidates
    WHERE kind='commit' AND disposition='pending' AND first_seen_at<=? AND sha NOT IN (SELECT source FROM integration_ports)`, cutoff)) {
    const row = evidence(payload);
    if (!sources.has(row.repo)) continue;
    const group = groups.get(row.sha) ?? [];
    group.push(row);
    groups.set(row.sha, group);
  }
  if (!groups.size) return [];
  const history = (yield* git("rev-list", base, "--")).toString().split("\n");
  yield* transaction(db, () => {
    const seen = db.prepare(`UPDATE candidates SET decision_detail=? WHERE candidate_id=?
      AND disposition='pending' AND decision_detail IS NULL`);
    for (const sha of history) {
      const group = groups.get(sha);
      if (!group) continue;
      for (const row of group) seen.run(`Already in history of ${base}`, row.candidateId);
      groups.delete(sha);
    }
  });
  const lanes: Evidence[][][] = [];
  for (const [name, remote] of sources) {
    const patterns = policy.repositories[name]!.watchedBranchPatterns;
    const refs = new Set<string>();
    for (const group of groups.values()) for (const row of group) {
      if (row.repo !== name) continue;
      for (const ref of row.refs) if (ref.startsWith("refs/heads/")) refs.add(ref.slice(11));
    }
    if (!refs.size) continue;
    let prefix = `refs/canicode-watch/${remote}/`;
    let known = yield* git("for-each-ref", "--format=%(refname)", prefix);
    if (dry && !known.length) {
      prefix = `refs/remotes/${remote}/`;
      known = yield* git("for-each-ref", "--format=%(refname)", prefix);
    }
    const tips = known.toString().split("\n").filter((ref) => refs.has(ref.slice(prefix.length)) &&
      patterns.some((pattern) => NodePath.posix.matchesGlob(ref.slice(prefix.length), pattern)));
    if (!tips.length) continue;
    const commits = yield* git("rev-list", "--reverse", "--topo-order", ...tips, "--not", base, "--");
    const lane: Evidence[][] = [];
    for (const sha of commits.toString().split("\n")) {
      const group = groups.get(sha);
      if (!group?.some((row) => row.repo === name)) continue;
      lane.push(group.sort((a, b) => Number(a.repo !== name) - Number(b.repo !== name)));
      groups.delete(sha);
    }
    if (lane.length) lanes.push(lane);
  }
  // Oldest ancestors first; rotate across forks between ticks. At most five handoffs per tick.
  const result: Evidence[][] = [];
  if (lanes.length) {
    const offset = one<{ n: number }>(db, "SELECT count(*) AS n FROM integration_ports")!.n % lanes.length;
    for (let i = 0; i < 5 && result.length < 5; i++) {
      for (let j = 0; j < lanes.length && result.length < 5; j++) {
        const group = lanes[(offset + j) % lanes.length]![i];
        if (group) result.push(group);
      }
    }
  }
  return result;
});

export function classify(group: Evidence[], policy: WatchConfig, review: string | null = null) {
  if (group.some((r) => r.policyVersion !== policy.policyVersion || r.isMergeCommit || r.excludedPaths.length ||
    r.exclusionRules.length || r.hasMergeConflictHunks)) return "merge or excluded hunks need a selective port";
  const paths = [...new Set(group.flatMap((row) => row.relevantPaths))];
  const matches = (patterns: string[]) => paths.some((p) => patterns.some((g) => NodePath.posix.matchesGlob(p, g)));
  const rules = policy.classificationRules;
  if (group.some((r) => r.securityReviewRequired) || matches(rules.securityMandatoryPathGlobs)) return "Security intake required";
  if (group.some((r) => r.platformReviewRequired) || matches(rules.platformCoordinationPathGlobs)) return "Platform intake required";
  if (paths.some((p) => p.split("/").includes("ios") || NodePath.posix.basename(p).includes(".ios."))) return "awaiting an iOS maintainer";
  if (group.some((r) => r.severity !== "P1" || r.issue !== review) || matches(rules.p0PathRules)) return "existing review or priority gate";
  if (policy.hunkExclusions.some((r) => matches(r.pathGlobs) || matches(r.sharedFileGlobs ?? []))) return "shared file needs hunk review";
  if (!paths.length || paths.some((p) => !/^(?:apps|packages)\/[\w-]+\/src\/[\w./@()$+-]+\.(?:tsx?|css|json)$/.test(p) ||
    p.split("/").some((s) => s.startsWith(".") || s === "mobile-nitro"))) return "outside automatic source scope";
  return null;
}

export function samePaths(actual: readonly string[], expected: readonly string[]) {
  const set = new Set(actual);
  return set.size === new Set(expected).size && expected.every((p) => set.has(p));
}
export function policyBlock(group: PendingGroup, policy: WatchConfig, review: string | null = null) {
  const reason = classify(group.members, policy, review);
  if (reason) return reason;
  for (const row of group.late) {
    const gate = classify([row], policy, row.issue);
    if (gate) return gate;
    if (!samePaths(row.relevantPaths, group.members[0]!.relevantPaths)) return "inconsistent cross-fork evidence";
  }
  return null;
}

export const diffPaths = Effect.fn("Port.diffPaths")(function* (base: string, head: string) {
  return (yield* git("diff-tree", "-r", "--no-renames", "--name-only", "-z", base, head)).toString().split("\0").slice(0, -1);
});
const changes = Effect.fn("Port.changes")(function* (base: string, tree: string) {
  const raw = yield* git("diff-tree", "-r", "--no-renames", "--no-commit-id", "--no-abbrev", "--raw", "-z", base, tree);
  const parts = raw.toString().split("\0").slice(0, -1);
  if (parts.length > 80 || parts.length % 2 !== 0) return null;
  const files: Files = { additions: [], deletions: [] };
  const paths: string[] = [];
  let size = 0;
  for (let i = 0; i < parts.length; i += 2) {
    const match = /^:(?:100644|000000) (?:100644|000000) [0-9a-f]{40} ([0-9a-f]{40}) ([AMD])$/.exec(parts[i]!);
    if (!match) return null;
    const path = parts[i + 1]!;
    paths.push(path);
    if (match[2] === "D") files.deletions.push({ path });
    else {
      size += Number((yield* git("cat-file", "-s", match[1]!)).toString());
      if (size > 4 * 1024 * 1024) return null;
      const bytes = yield* git("cat-file", "blob", match[1]!);
      if (bytes.includes(0)) return null;
      files.additions.push({ path, contents: bytes.toString("base64") });
    }
  }
  return { paths, files };
});

export const prepare = Effect.fn("Port.prepare")(function* (base: string, group: Evidence[]) {
  const { sha, relevantPaths } = group[0]!;
  const parents = (yield* git("rev-list", "--parents", "-1", sha)).toString().trim().split(" ");
  if (parents.length !== 2) return "not a single-parent patch";
  if (group.some((row) => !samePaths(row.relevantPaths, relevantPaths))) return "inconsistent cross-fork evidence";
  const paths = yield* diffPaths(parents[1]!, sha);
  if (paths.length > 40 || !samePaths(paths, relevantPaths)) return "patch scope differs from scan or exceeds 40 files";
  const result = yield* gitCommand(["merge-tree", "--write-tree", "--no-messages", `--merge-base=${parents[1]}`, base, sha], true);
  if (result.status === 1) return "three-way conflict";
  const tree = result.output.toString().trim();
  if (!/^[a-f0-9]{40}$/.test(tree)) return yield* failure("unexpected merge-tree result");
  const delta = yield* changes(base, tree);
  if (!delta || !samePaths(delta.paths, relevantPaths)) return "already present, partial, renamed or unsupported patch";
  return { tree, files: delta.files };
});

interface Correction {
  parents: { sha: string }[]; commit: { verification: { verified: boolean } };
  author: { login: string } | null; committer: { login: string } | null;
}
export const correctedTree = Effect.fn("Port.correctedTree")(function* (
  port: Port, base: string, head: string, group: PendingGroup, policy: WatchConfig, linked: string,
) {
  if (group.members.length !== port.candidates.length || policyBlock(group, policy, linked)) return null;
  if ((yield* oid("merge-base", base, head)) !== base) return null;
  let tip = head;
  for (let i = 0; tip !== port.head && i < 8; i++) {
    const c = yield* github<Correction>(`${root}/commits/${tip}`);
    if (c.commit.verification.verified !== true || c.author?.login !== "caniko" || !["caniko", "web-flow"].includes(c.committer?.login ?? "") ||
      !c.parents.length || c.parents.length > 2 || (c.parents.length === 2 && c.parents[1]!.sha !== base)) return null;
    tip = c.parents[0]!.sha;
  }
  if (tip !== port.head) return null;
  const tree = yield* oid("rev-parse", `${head}^{tree}`);
  const delta = yield* changes(base, tree);
  if (!delta || group.members.some((r) => r.relevantPaths.some((p) => !delta.paths.includes(p)))) return null;
  return classify([{ ...group.members[0]!, relevantPaths: delta.paths }], policy, linked) ? null : tree;
});

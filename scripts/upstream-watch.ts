#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off extendsNativeError:off -- Runs in CI before workspace dependencies are installed.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as NodeStreamPromises from "node:stream/promises";

type Repository = {
  order: number;
  watchAllTags?: boolean;
  excludeUpstreamMain?: boolean;
  excludeCanicodeMain?: boolean;
  grouping?: string;
  excludeMergeBranches?: string[];
  emitMainCommits?: boolean;
  fetchMainForExclusionAndMetrics?: boolean;
  url: string;
  defaultBranch: string;
  track: "upstream" | "foundation" | "omp-ux" | "android-omp-audit";
  watchGhsa: boolean;
  watchStableTags: boolean;
  watchedBranchPatterns: string[];
  initialCursors: Record<string, string>;
};

type Exclusion = { id: string; reason: string; pathGlobs: string[] } & (
  | { sharedFileGlobs: string[]; hunkPatterns: string[] }
  | { sharedFileGlobs?: never; hunkPatterns?: never }
);

export type WatchConfig = {
  schemaVersion: 1;
  policyVersion: number;
  collectionOrder: string[];
  forkSyncCadenceDays: number;
  waveTargetPolicy: string;
  canicodeUrl?: string;
  canicodeBaseline: { upstreamTag: string; upstreamCommit: string; effectVersion: string };
  repositories: Record<string, Repository>;
  hunkExclusions: Exclusion[];
  classificationRules: {
    fastLaneP0: { kinds: string[]; subjectPatterns: string[] };
    securityMandatoryPathGlobs: string[];
    platformCoordinationPathGlobs: string[];
  };
};

type RefCursor = { tip: string; status: "active" | "rewritten" | "deleted" };
type GhsaCursor = { latestUpdatedAt: string | null; seenIds: string[]; historyComplete?: boolean };
type Cursors = {
  refCursors: Record<string, Record<string, RefCursor>>;
  ghsaCursors: Record<string, GhsaCursor>;
};

type CommitClassification = {
  severity: "P0" | "P1" | "P2";
  relevantPaths: string[];
  excludedPaths: string[];
  exclusionRules: string[];
  securityReviewRequired: boolean;
  platformReviewRequired: boolean;
};

type Member = {
  sha: string;
  patchId: string;
  title: string;
  refs: string[];
} & CommitClassification;
type ForkUnit = {
  kind: "commit";
  sha: string;
  title: string;
  repo: string;
  candidateId: string;
  policyVersion: number;
  members: Member[];
  also_seen_in: string[];
};
type CandidateDetails =
  | { kind: "signature"; sha: string; severity: "P0" }
  | {
      kind: "security_advisory";
      advisoryId: string;
      updatedAt: string;
      severity: "P0";
      securityReviewRequired: true;
    }
  | { kind: "ref_rewritten"; ref: string; oldTip: string; newTip: string; severity: "P0" };

type Candidate = CandidateDetails & {
  candidateId: string;
  repo: string;
  title: string;
  policyVersion: number;
};
type ScanError = { repo: string; message: string };
type WatchManifest = Cursors & {
  schemaVersion: 1;
  policyVersion: number;
  generatedAt: string;
  canicodeBaseline: WatchConfig["canicodeBaseline"];
  scanComplete: boolean;
  errors: ScanError[];
  canicodeHead: string;
  commitsBehindMain: number;
  wave: { baseTag: string; baseCommit: string; targetTag: string; targetCommit: string } | null;
  references: { repo: string; merge: string; commits: string[]; paths: string[] }[];
  candidates: (ForkUnit | Candidate)[];
};

type Advisory = { id: string; title: string; updatedAt: string };
const emptyGhsaCursor: GhsaCursor = { latestUpdatedAt: null, seenIds: [] };
const stableTag = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const ghsaId = /^GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}$/i;
const apiOrigin = "https://api.github.com";
const heads = "refs/heads/";
const tags = "refs/tags/";
const gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1" };

export function sanitizeTitle(title: string) {
  return title
    .replace(/[\p{Cc}\p{Cf}\s]+/gu, " ")
    .trim()
    .slice(0, 200)
    .replace(/[\uD800-\uDBFF]$/u, "");
}

function matchesAny(path: string, globs: readonly string[]) {
  return globs.some((glob) => NodePath.matchesGlob(path, glob));
}

function isJoinerOnlyPair(removed: string, added: string) {
  const joiner = /^(?:\s*(?:\|\||&&)|[,;])$/u;
  return (
    (added.startsWith(removed) && joiner.test(added.slice(removed.length))) ||
    (removed.startsWith(added) && joiner.test(removed.slice(added.length)))
  );
}

function hunkMatchesRule(hunk: string, patterns: readonly RegExp[]) {
  const removed: string[] = [];
  const added: string[] = [];
  const neutral: string[] = [];
  for (const raw of hunk.split("\n")) {
    const sign = raw[0];
    const body = (sign === "+" || sign === "-" || sign === "!" ? raw.slice(1) : raw).trim();
    if (!body) continue;
    if (sign === "-") removed.push(body);
    else if (sign === "+") added.push(body);
    else neutral.push(body);
  }
  if (neutral.length > 0) return false;
  const remainingAdded = [...added];
  const remainingRemoved: string[] = [];
  for (const line of removed) {
    const matchIndex = remainingAdded.findIndex((candidate) => isJoinerOnlyPair(line, candidate));
    if (matchIndex >= 0) remainingAdded.splice(matchIndex, 1);
    else remainingRemoved.push(line);
  }
  // Keep in-place replacements relevant: an unchanged gateway token on a modified
  // line must not mask an unrelated edit in a shared file.
  if (remainingRemoved.length > 0 && remainingAdded.length > 0) return false;
  const substantive = [...remainingRemoved, ...remainingAdded];
  return (
    substantive.length > 0 &&
    substantive.every((line) => patterns.some((pattern) => pattern.test(line)))
  );
}

export function evaluateHunkExclusions(
  paths: readonly string[],
  rules: readonly Exclusion[],
  getHunks?: (path: string) => readonly string[],
) {
  const relevantPaths: string[] = [];
  const excludedPaths: string[] = [];
  const exclusionRules = new Set<string>();
  for (const path of paths) {
    let excluded = false;
    let hunks: readonly string[] | undefined;
    for (const rule of rules) {
      if (!matchesAny(path, rule.pathGlobs)) {
        if (!getHunks || !rule.sharedFileGlobs || !matchesAny(path, rule.sharedFileGlobs)) continue;
        hunks ??= getHunks(path);
        const patterns = rule.hunkPatterns.map((pattern) => new RegExp(pattern, "i"));
        if (!hunks.length || !hunks.every((hunk) => hunkMatchesRule(hunk, patterns))) continue;
      }
      excluded = true;
      exclusionRules.add(rule.id);
    }
    (excluded ? excludedPaths : relevantPaths).push(path);
  }
  return { relevantPaths, excludedPaths, exclusionRules: [...exclusionRules] };
}

export function classifyCommit(
  config: WatchConfig,
  title: string,
  paths: readonly string[],
  getHunks?: (path: string) => readonly string[],
): CommitClassification {
  const slices = evaluateHunkExclusions(paths, config.hunkExclusions, getHunks);
  const rules = config.classificationRules;
  const excluded = slices.excludedPaths.length > 0 && slices.relevantPaths.length === 0;
  const securityReviewRequired = slices.relevantPaths.some((path) =>
    matchesAny(path, rules.securityMandatoryPathGlobs),
  );
  const platformReviewRequired = slices.relevantPaths.some((path) =>
    matchesAny(path, rules.platformCoordinationPathGlobs),
  );
  const p0 = emergency(config, title);
  const severity = excluded ? "P2" : p0 ? "P0" : "P1";
  return { ...slices, severity, securityReviewRequired, platformReviewRequired };
}

function emergency(config: WatchConfig, title: string) {
  for (const pattern of config.classificationRules.fastLaneP0.subjectPatterns) {
    const match = new RegExp(pattern, "i").exec(title);
    if (match) return match[0];
  }
}

export function reconcileRefCursor(
  previous: RefCursor | undefined,
  tip: string | undefined,
  isAncestor: (oldTip: string, newTip: string) => boolean,
  isTag = false,
): RefCursor | undefined {
  if (tip === undefined) return previous && { tip: previous.tip, status: "deleted" };
  if (previous?.tip === tip)
    return previous.status === "deleted" ? { tip, status: "active" } : previous;
  return {
    tip,
    status: previous && (isTag || !isAncestor(previous.tip, tip)) ? "rewritten" : "active",
  };
}

function isCanonicalIsoTimestamp(value: unknown): value is string {
  return (
    typeof value === "string" &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value
  );
}

function assertValidGhsaCursor(cursor: unknown): asserts cursor is GhsaCursor {
  if (!cursor || typeof cursor !== "object" || Array.isArray(cursor)) {
    throw new ScanFailure("invalid saved GHSA cursor");
  }
  const { latestUpdatedAt, seenIds, historyComplete } = cursor as Partial<GhsaCursor>;
  if (latestUpdatedAt !== null && !isCanonicalIsoTimestamp(latestUpdatedAt)) {
    throw new ScanFailure("invalid saved GHSA cursor");
  }
  if (
    (historyComplete !== undefined && typeof historyComplete !== "boolean") ||
    !Array.isArray(seenIds) ||
    (latestUpdatedAt === null && seenIds.length > 0) ||
    !seenIds.every((id) => typeof id === "string" && ghsaId.test(id))
  ) {
    throw new ScanFailure("invalid saved GHSA cursor");
  }
}

export function reconcileGhsaCursor(prior: GhsaCursor, advisories: readonly Advisory[]) {
  assertValidGhsaCursor(prior);
  const latestById = new Map<string, Advisory>();
  for (const advisory of advisories) {
    const existing = latestById.get(advisory.id);
    if (!existing || advisory.updatedAt > existing.updatedAt) latestById.set(advisory.id, advisory);
  }
  let latestUpdatedAt = prior.latestUpdatedAt;
  const seenIds = new Set(prior.seenIds);
  const changed: Advisory[] = [];
  for (const advisory of latestById.values()) {
    if (
      prior.latestUpdatedAt &&
      ((prior.historyComplete && advisory.updatedAt < prior.latestUpdatedAt) ||
        (advisory.updatedAt === prior.latestUpdatedAt && prior.seenIds.includes(advisory.id)))
    )
      continue;
    changed.push(advisory);
    if (!latestUpdatedAt || advisory.updatedAt > latestUpdatedAt) {
      latestUpdatedAt = advisory.updatedAt;
      seenIds.clear();
    }
    if (advisory.updatedAt === latestUpdatedAt) seenIds.add(advisory.id);
  }
  return {
    cursor: { latestUpdatedAt, seenIds: [...seenIds].sort(), historyComplete: true },
    changed,
  };
}

class ScanFailure extends Error {}

function git(dir: string, args: string[], allowed = [0], fileOnly = false) {
  const result = NodeChildProcess.spawnSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    env: fileOnly ? { ...gitEnv, GIT_ALLOW_PROTOCOL: "file" } : gitEnv,
    timeout: 180_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status === null || !allowed.includes(result.status)) {
    // Git stderr may contain credentials, paths, or arbitrary remote text.
    throw new ScanFailure(
      `git ${args[0]} failed (${result.status ?? result.error?.name ?? "interrupted"})`,
    );
  }
  return { stdout: result.stdout, status: result.status };
}

function patchPath(path: string) {
  if (!path.startsWith('"')) return path;
  const escapes: Record<string, string> = {
    a: "\x07",
    b: "\b",
    f: "\f",
    n: "\n",
    r: "\r",
    t: "\t",
    v: "\v",
  };
  const bytes = path
    .slice(1, -1)
    .replace(/\\(?:([0-7]{3})|(.))/g, (_, octal: string, escaped: string) =>
      octal ? String.fromCharCode(Number.parseInt(octal, 8)) : (escapes[escaped] ?? escaped),
    );
  return Buffer.from(bytes, "latin1").toString("utf8");
}

function patchHunks(patch: string, parentCount: number, path?: string) {
  const files = new Map<string, string[]>();
  const header = `${"@".repeat(parentCount + 1)} `;
  let hunks: string[] | undefined;
  let lines: string[] | undefined;
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --cc ")) {
      if (lines) hunks?.push(lines.join("\n"));
      path = patchPath(line.slice("diff --cc ".length));
      hunks = undefined;
      lines = undefined;
    } else if (
      path !== undefined &&
      ((line.startsWith("Binary files ") && line.endsWith(" differ")) ||
        line === "GIT binary patch")
    ) {
      if (!files.has(path)) files.set(path, []);
    } else if (line.startsWith(header) && path !== undefined) {
      if (lines) hunks?.push(lines.join("\n"));
      if (!hunks) files.set(path, (hunks = []));
      lines = [];
    } else if (lines && /[+-]/.test(line.slice(0, parentCount))) {
      const prefix = line.slice(0, parentCount);
      const sign =
        prefix.includes("+") && !prefix.includes("-")
          ? "+"
          : prefix.includes("-") && !prefix.includes("+")
            ? "-"
            : "!";
      lines.push(`${sign}${line.slice(parentCount)}`);
    }
  }
  if (lines) hunks?.push(lines.join("\n"));
  return files;
}

function commitPatch(mirror: string, sha: string, path?: string) {
  return git(mirror, [
    "-c",
    "core.quotePath=true",
    "diff-tree",
    ...(path === undefined ? ["--cc"] : []),
    "--root",
    "--no-renames",
    "--no-commit-id",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "-p",
    "--unified=0",
    "--inter-hunk-context=0",
    sha,
    ...(path === undefined ? [] : ["--", `:(literal)${path}`]),
  ]).stdout;
}

function physicalPath(path: string): string {
  return NodeFS.existsSync(path)
    ? NodeFS.realpathSync(path)
    : NodePath.join(physicalPath(NodePath.dirname(path)), NodePath.basename(path));
}

function openMirror(cacheDir: string) {
  const path = physicalPath(NodePath.resolve(cacheDir));
  let parent = path;
  while (!NodeFS.existsSync(parent)) parent = NodePath.dirname(parent);
  const location = git(
    parent,
    ["rev-parse", "--is-inside-work-tree", "--is-inside-git-dir"],
    [0, 128],
  );
  const mirror = NodePath.join(path, "mirror.git");
  if (location.status === 0 && location.stdout !== "false\nfalse\n") {
    throw new ScanFailure("--cache-dir must be outside any Git checkout or Git directory");
  }
  NodeFS.mkdirSync(path, { recursive: true });
  if (!NodeFS.existsSync(mirror)) git(path, ["init", "--bare", "mirror.git"]);
  if (
    git(mirror, ["rev-parse", "--is-bare-repository", "--is-shallow-repository"]).stdout !==
    "true\nfalse\n"
  ) {
    throw new ScanFailure("watch cache must be a full bare Git repository");
  }
  return mirror;
}

function localUrl(url: string) {
  return (
    url.startsWith("file://") ||
    NodePath.isAbsolute(url) ||
    (!url.includes(":") && !url.startsWith("//"))
  );
}

function fetchRefs(mirror: string, url: string, noNetwork: boolean, specs: string[]) {
  git(
    mirror,
    [
      "fetch",
      "--atomic",
      "--prune",
      "--no-tags",
      "--no-write-fetch-head",
      "--no-auto-gc",
      "--",
      url.startsWith("file://") || !localUrl(url) ? url : NodePath.resolve(url),
      ...specs,
    ],
    [0],
    noNetwork,
  );
}

function captureRefs(mirror: string, repo: string, policy: Repository, noNetwork: boolean) {
  const prefix = `refs/canicode-watch/${repo.split("/")[1]}/`;
  const branches = policy.watchedBranchPatterns.map(
    (pattern) => `+${heads}${pattern}:${prefix}${pattern}`,
  );
  const tagSpec = `+${tags}*:${prefix}tags/*`;
  if (!noNetwork || localUrl(policy.url)) {
    fetchRefs(mirror, policy.url, noNetwork, [
      ...branches,
      ...(policy.watchStableTags ? [tagSpec] : []),
    ]);
  }
  const refs = new Map<string, string>();
  const snapshot = git(mirror, [
    "for-each-ref",
    "--format=%(refname)%00%(objectname)",
    prefix,
  ]).stdout.trimEnd();
  if (noNetwork && !localUrl(policy.url) && !snapshot)
    throw new ScanFailure("no cached Git refs for offline scan");
  for (const line of snapshot ? snapshot.split("\n") : []) {
    const [cachedRef = "", tip = ""] = line.split("\0");
    const name = cachedRef.slice(prefix.length);
    const ref = name.startsWith("tags/") ? `refs/${name}` : heads + name;
    if (
      (ref.startsWith(heads) &&
        matchesAny(ref.slice(heads.length), policy.watchedBranchPatterns)) ||
      (ref.startsWith(tags) &&
        (policy.watchAllTags || (policy.watchStableTags && stableTag.test(ref.slice(tags.length)))))
    )
      refs.set(ref, tip);
  }
  return refs;
}

function isStableAfter(tag: string, baseline: string) {
  const a = tag.slice(1).split(".");
  const b = baseline.slice(1).split(".");
  for (const [index, part] of a.entries()) {
    const other = b[index] ?? "0";
    if (part !== other) return BigInt(part) > BigInt(other);
  }
  return false;
}

function initialRefs(policy: Repository): Record<string, RefCursor> {
  return Object.fromEntries(
    Object.entries(policy.initialCursors).map(([ref, tip]) => [ref, { tip, status: "active" }]),
  );
}

async function fetchAdvisories(repo: string, request: typeof fetch, token: string | undefined) {
  let next: URL | undefined = new URL(
    `/repos/${repo}/security-advisories?sort=updated&direction=asc&per_page=100`,
    apiOrigin,
  );
  const pages = new Set<string>();
  const advisories: Advisory[] = [];
  while (next) {
    if (next.origin !== apiOrigin || next.username || next.password || pages.has(next.href)) {
      throw new ScanFailure("invalid GHSA pagination link");
    }
    pages.add(next.href);
    let response: Response;
    try {
      response = await request(next, {
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
        headers: {
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
      });
    } catch {
      throw new ScanFailure("GHSA API request failed");
    }
    if (response.status !== 200)
      throw new ScanFailure(`GHSA API request failed (HTTP ${response.status})`);
    const page: unknown = await response.json();
    if (!Array.isArray(page)) throw new ScanFailure("invalid GHSA API response");
    for (const entry of page) {
      if (!entry || typeof entry !== "object" || typeof entry.state !== "string")
        throw new ScanFailure("invalid GHSA entry");
      // A token may see drafts; they must never enter a public artifact or its cursor.
      if (entry.state !== "published" && entry.state !== "withdrawn") continue;
      const updatedAt: unknown = entry.updated_at ?? entry.published_at;
      if (
        typeof entry.ghsa_id !== "string" ||
        !ghsaId.test(entry.ghsa_id) ||
        typeof entry.summary !== "string" ||
        typeof entry.published_at !== "string" ||
        typeof updatedAt !== "string" ||
        !Number.isFinite(Date.parse(updatedAt))
      ) {
        throw new ScanFailure("invalid public GHSA entry");
      }
      advisories.push({
        id: entry.ghsa_id,
        title: entry.summary,
        updatedAt: new Date(updatedAt).toISOString(),
      });
    }
    const link = response.headers.get("link")?.match(/<([^>]+)>\s*;\s*rel="next"/i)?.[1];
    next = link ? new URL(link, next) : undefined;
  }
  return advisories;
}

function reportError(error: unknown) {
  return error instanceof ScanFailure
    ? error.message
    : "invalid watch input or unexpected scan failure";
}

const origin = "refs/remotes/origin/main";
const upstreamMain = "refs/canicode-watch/t3code/main";
const excludedTips = ["--not", upstreamMain, origin];

// Stream patches, not the combined diff of two complete main histories, through memory.
async function patches(dir: string, revisions: string[], input?: string) {
  const spawn = (...args: string[]) =>
    NodeChildProcess.spawn("git", args, { cwd: dir, env: gitEnv, timeout: 600_000, stdio: "pipe" });
  const log = spawn(
    "log",
    "--no-merges",
    "--no-renames",
    "--no-ext-diff",
    "--no-textconv",
    "--full-index",
    "--no-color",
    "--format=commit %H",
    "-p",
    ...revisions,
  );
  const ids = spawn("patch-id", "--stable");
  const complete = (child: typeof log) => {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    child.stderr.resume();
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0 ? resolve() : reject(new ScanFailure("git patch-id failed")),
    );
    return promise;
  };
  let output = "";
  ids.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    output += chunk;
  });
  log.stdin.end(input);
  await Promise.all([
    complete(log),
    complete(ids),
    NodeStreamPromises.pipeline(log.stdout, ids.stdin),
  ]);
  const result = new Map<string, string>();
  for (const line of output.trim().split("\n")) {
    if (!line) continue;
    const [patch, sha] = line.split(" ");
    if (!sha || !patch || !oid.test(sha) || !oid.test(patch))
      throw new ScanFailure("invalid patch ID");
    result.set(sha, patch);
  }
  return result;
}

function history(mirror: string, ...args: string[]) {
  const log = git(mirror, [
    "log",
    "--reverse",
    "--topo-order",
    "--format=%H%x00%P%x00%s",
    ...args,
  ]).stdout;
  return log
    .trimEnd()
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [sha, parents, title] = line.split("\0");
      return { sha: sha!, parents: parents ? parents.split(" ") : [], title: title ?? "" };
    });
}

function groupFork(
  mirror: string,
  repo: string,
  policy: Repository,
  range: string | undefined,
  unique: Map<string, Member>,
  references: WatchManifest["references"],
) {
  const units: ForkUnit[] = [];
  function add(sha: string, title: string, members: Member[]) {
    if (!members.length) return;
    units.push({
      kind: "commit",
      repo,
      sha,
      title: sanitizeTitle(title),
      policyVersion: 2,
      candidateId: `v2:${repo}:commit:${sha}`,
      members,
      also_seen_in: [],
    });
  }
  if (range && policy.grouping === "first-parent-pr") {
    for (const { sha, parents, title } of history(
      mirror,
      "--first-parent",
      range,
      ...excludedTips,
    )) {
      const introduced =
        parents.length < 2
          ? [sha]
          : git(mirror, [
              "rev-list",
              "--reverse",
              "--topo-order",
              "--no-merges",
              ...parents.slice(1),
              `^${parents[0]}`,
              ...excludedTips,
            ])
              .stdout.trim()
              .split("\n");
      const members: Member[] = [];
      for (const id of introduced) {
        const member = unique.get(id);
        if (member) {
          members.push(member);
          unique.delete(id);
        }
      }
      const branch = title.match(/(?:^|[\s/'":])(sync\/upstream-[^\s'"]+)/)?.[1];
      if (parents.length > 1 && branch && matchesAny(branch, policy.excludeMergeBranches ?? [])) {
        const paths = [...patchHunks(commitPatch(mirror, sha), parents.length).keys()];
        if (members.length || paths.length)
          references.push({ repo, merge: sha, commits: members.map((m) => m.sha), paths });
      } else if (members.length) {
        add(sha, title, members);
      } else if (parents.length > 1) {
        const paths = [...patchHunks(commitPatch(mirror, sha), parents.length).keys()];
        if (paths.length) references.push({ repo, merge: sha, commits: [], paths });
      }
    }
    // A rewritten first-parent chain may not pass the inventory pin.
    if (unique.size)
      add(unique.keys().next().value!, "Unattributed first-parent changes", [...unique.values()]);
  } else {
    for (const member of unique.values()) add(member.sha, member.title, [member]);
  }
  return units;
}

export async function scanUpstreams(
  config: WatchConfig,
  options: {
    cacheDir: string;
    state?: Cursors;
    noNetwork?: boolean;
    githubToken?: string;
    request?: typeof fetch;
    dryRun?: boolean;
  },
): Promise<WatchManifest> {
  const errors: ScanError[] = [];
  const candidates: WatchManifest["candidates"] = [];
  const references: WatchManifest["references"] = [];
  let wave: WatchManifest["wave"] = null;
  let commitsBehindMain = 0;
  let canicodeHead = "";
  const refCursors: Cursors["refCursors"] = {};
  const seedRefCursors: Cursors["refCursors"] = {};
  const ghsaCursors: Cursors["ghsaCursors"] = {};
  const mirror = openMirror(options.cacheDir);
  const snapshots = new Map<string, Map<string, string>>();
  const sources = config.collectionOrder.map((name) => [name, config.repositories[name]!] as const);
  const upstreams = sources.filter(([, policy]) => policy.track === "upstream");
  const upstream = upstreams[0];
  if (
    config.schemaVersion !== 1 ||
    config.policyVersion !== 2 ||
    config.waveTargetPolicy !== "latest-stable-tag" ||
    sources.length !== Object.keys(config.repositories).length ||
    sources.some(
      ([, p], i) =>
        p.order !== i + 1 ||
        (p.track !== "upstream" && (!p.excludeCanicodeMain || !p.excludeUpstreamMain)),
    ) ||
    sources.at(-1) !== upstream ||
    upstream?.[1].emitMainCommits !== false ||
    !upstream[1].fetchMainForExclusionAndMetrics ||
    upstreams.length !== 1 ||
    !upstream ||
    !oid.test(config.canicodeBaseline.upstreamCommit) ||
    !stableTag.test(config.canicodeBaseline.upstreamTag)
  ) {
    throw new ScanFailure("invalid watch config version, upstream, or baseline");
  }
  if (options.state) {
    if (
      !options.state.refCursors ||
      typeof options.state.refCursors !== "object" ||
      Array.isArray(options.state.refCursors) ||
      !options.state.ghsaCursors ||
      typeof options.state.ghsaCursors !== "object" ||
      Array.isArray(options.state.ghsaCursors)
    ) {
      throw new ScanFailure("invalid prior state manifest");
    }
    for (const refs of Object.values(options.state.refCursors)) {
      if (!refs || typeof refs !== "object" || Array.isArray(refs)) {
        throw new ScanFailure("invalid saved Git cursor");
      }
      for (const cursor of Object.values(refs)) {
        if (
          !cursor ||
          typeof cursor !== "object" ||
          !oid.test(cursor.tip) ||
          !["active", "rewritten", "deleted"].includes(cursor.status)
        ) {
          throw new ScanFailure("invalid saved Git cursor");
        }
      }
    }
    for (const cursor of Object.values(options.state.ghsaCursors)) {
      assertValidGhsaCursor(cursor);
    }
  }
  for (const [repo, policy] of [upstream, ...sources.slice(0, -1)]) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new ScanFailure("invalid repository identifier");
    const seed = initialRefs(policy);
    seedRefCursors[repo] = seed;
    refCursors[repo] = { ...seed, ...options.state?.refCursors[repo] };
    const priorGhsa = options.state?.ghsaCursors[repo];
    if (priorGhsa) ghsaCursors[repo] = priorGhsa;
    try {
      snapshots.set(repo, captureRefs(mirror, repo, policy, options.noNetwork ?? false));
      if (policy.track === "upstream") {
        const pinnedHead = process.env.CANICODE_UPSTREAM_HEAD?.trim();
        if (pinnedHead) {
          if (!oid.test(pinnedHead)) throw new ScanFailure("invalid CANICODE_UPSTREAM_HEAD");
          canicodeHead = git(mirror, [
            "rev-parse",
            "--verify",
            `${pinnedHead}^{commit}`,
          ]).stdout.trim();
          git(mirror, ["update-ref", origin, canicodeHead]);
        } else {
          const url =
            config.canicodeUrl ??
            (process.env.CANICODE_UPSTREAM_REMOTE_URL?.trim() ||
              "https://github.com/caniko/canicode.git");
          if (!options.noNetwork || localUrl(url)) {
            fetchRefs(mirror, url, !!options.noNetwork, [`+refs/heads/main:${origin}`]);
          }
          canicodeHead = git(mirror, ["rev-parse", "--verify", `${origin}^{commit}`]).stdout.trim();
        }
        commitsBehindMain = Number(
          git(mirror, ["rev-list", "--count", `${origin}..${upstreamMain}`]).stdout,
        );
      }
    } catch (error) {
      errors.push({ repo, message: reportError(error) });
    }
  }
  const ancestor = (oldTip: string, newTip: string) =>
    oldTip === newTip ||
    git(mirror, ["merge-base", "--is-ancestor", oldTip, newTip], [0, 1]).status === 0;
  const hasCommit = (sha: string) =>
    git(mirror, ["cat-file", "-e", `${sha}^{commit}`], [0, 1, 128]).status === 0;
  let mainPatches: Set<string> | undefined;
  const claims = new Map<string, ForkUnit>();
  for (const [repo, policy] of sources) {
    const snapshot = snapshots.get(repo);
    if (!snapshot) continue;
    const previousRefs = refCursors[repo] ?? {};
    const nextRefs: Record<string, RefCursor> = {};
    const batch: WatchManifest["candidates"] = [];
    let mainRange: string | undefined;
    const subjects = new Map<string, string>();
    const rewrites: Candidate[] = [];
    const commitRefs = new Map<string, string[]>();
    const candidate = (key: string, title: string, details: CandidateDetails): Candidate => ({
      ...details,
      repo,
      policyVersion: config.policyVersion,
      candidateId: `v2:${repo}:${details.kind}:${key}`,
      title: sanitizeTitle(title),
    });
    const signature = (sha: string, title: string) => {
      const evidence = emergency(config, title);
      if (!evidence) return;
      // The matching text may be beyond the public subject length limit.
      batch.push(
        candidate(sha, sanitizeTitle(title).includes(evidence) ? title : evidence, {
          kind: "signature",
          sha,
          severity: "P0",
        }),
      );
    };
    try {
      for (const ref of new Set([...Object.keys(previousRefs), ...snapshot.keys()])) {
        const previous = previousRefs[ref];
        if (
          previous &&
          (!oid.test(previous.tip) || !["active", "rewritten", "deleted"].includes(previous.status))
        ) {
          throw new ScanFailure("invalid saved Git cursor");
        }
        const tip = snapshot.get(ref);
        const tag = ref.startsWith(tags) ? ref.slice(tags.length) : undefined;
        const next = reconcileRefCursor(
          previous,
          tip,
          (oldTip, newTip) => hasCommit(oldTip) && ancestor(oldTip, newTip),
          tag !== undefined,
        );
        if (!next) continue;
        nextRefs[ref] = next;
        if (!tip || previous?.tip === tip) continue;
        if (previous && next.status === "rewritten") {
          rewrites.push(
            candidate(`${ref}:${previous.tip}:${tip}`, `Ref rewritten: ${ref}`, {
              kind: "ref_rewritten",
              ref,
              oldTip: previous.tip,
              newTip: tip,
              severity: "P0",
            }),
          );
        }
        if (tag && policy.track === "upstream") continue;
        const old = previous?.tip ?? policy.initialCursors[heads + policy.defaultBranch];
        if (!old || !oid.test(old)) throw new ScanFailure("missing default-branch inventory pin");
        if (!hasCommit(old)) {
          if (options.noNetwork && !localUrl(policy.url))
            throw new ScanFailure("previous Git tip unavailable");
          fetchRefs(mirror, policy.url, !!options.noNetwork, [old]);
        }
        const range = `${old}..${tip}`;
        if (ref === heads + policy.defaultBranch) mainRange = range;
        if (policy.track === "upstream") {
          for (const { sha, title } of history(mirror, range)) {
            signature(sha, title);
          }
          continue;
        }
        if (!canicodeHead) throw new ScanFailure("main exclusion snapshot unavailable");
        const filter = policy.grouping === "first-parent-pr" ? ["--no-merges"] : [];
        for (const { sha, title, parents } of history(mirror, ...filter, range, ...excludedTips)) {
          if (parents.length > 1) {
            if (!references.some((item) => item.merge === sha)) {
              const paths = [...patchHunks(commitPatch(mirror, sha), parents.length).keys()];
              if (paths.length) references.push({ repo, merge: sha, commits: [], paths });
            }
            continue;
          }
          const refs = commitRefs.get(sha);
          if (refs) refs.push(ref);
          else commitRefs.set(sha, [ref]);
          subjects.set(sha, title);
        }
      }
      if (policy.track === "upstream") {
        const { upstreamTag: baseTag, upstreamCommit: baseCommit } = config.canicodeBaseline;
        let targetTag = baseTag;
        for (const ref of snapshot.keys()) {
          if (ref.startsWith(tags) && isStableAfter(ref.slice(tags.length), targetTag))
            targetTag = ref.slice(tags.length);
        }
        if (targetTag !== baseTag) {
          const targetCommit = git(mirror, [
            "rev-parse",
            `${snapshot.get(tags + targetTag)}^{commit}`,
          ]).stdout.trim();
          wave = { baseTag, baseCommit, targetTag, targetCommit };
        }
      } else if (commitRefs.size || (mainRange && policy.grouping === "first-parent-pr")) {
        const unique = new Map<string, Member>();
        const seen = new Set<string>();
        if (commitRefs.size) {
          mainPatches ??= new Set((await patches(mirror, [upstreamMain, origin])).values());
          const ids = await patches(
            mirror,
            ["--no-walk", "--stdin"],
            [...commitRefs.keys()].join("\n") + "\n",
          );
          for (const [sha, refs] of commitRefs) {
            const patchId = ids.get(sha);
            if (!patchId) {
              if (git(mirror, ["diff-tree", "--root", "--quiet", sha], [0, 1]).status !== 0) {
                throw new ScanFailure("missing patch ID for nonempty change");
              }
              continue;
            }
            if (mainPatches.has(patchId)) continue;
            const owner = claims.get(patchId);
            if (owner && !owner.also_seen_in.includes(repo)) owner.also_seen_in.push(repo);
            const duplicate = owner !== undefined || seen.has(patchId);
            const title = subjects.get(sha)!;
            if (duplicate && !emergency(config, title)) continue;
            const files = git(mirror, [
              "diff-tree",
              "--root",
              "--no-renames",
              "--no-commit-id",
              "--name-only",
              "-r",
              "-z",
              sha,
            ])
              .stdout.split("\0")
              .slice(0, -1)
              .sort();
            const classification = classifyCommit(
              config,
              title,
              files,
              (path) => patchHunks(commitPatch(mirror, sha, path), 1, path).get(path) ?? [],
            );
            if (!classification.relevantPaths.length) continue;
            if (classification.severity === "P0") signature(sha, title);
            if (duplicate) continue;
            seen.add(patchId);
            unique.set(sha, {
              sha,
              refs: refs.sort(),
              title: sanitizeTitle(title),
              patchId,
              ...classification,
            });
          }
        }
        for (const unit of groupFork(mirror, repo, policy, mainRange, unique, references)) {
          batch.push(unit);
          for (const member of unit.members) {
            claims.set(member.patchId, unit);
          }
        }
      }
      if (policy.watchGhsa && (!options.noNetwork || options.request)) {
        const advisories = await fetchAdvisories(
          repo,
          options.request ?? fetch,
          options.githubToken,
        );
        const { cursor, changed } = reconcileGhsaCursor(
          ghsaCursors[repo] ?? emptyGhsaCursor,
          advisories,
        );
        for (const advisory of changed) {
          batch.push(
            candidate(advisory.id, advisory.title, {
              kind: "security_advisory",
              advisoryId: advisory.id,
              updatedAt: advisory.updatedAt,
              severity: "P0",
              securityReviewRequired: true,
            }),
          );
        }
        if (!options.dryRun) ghsaCursors[repo] = cursor;
      }
      if (!options.dryRun) refCursors[repo] = nextRefs;
      candidates.push(...batch);
    } catch (error) {
      errors.push({ repo, message: reportError(error) });
    }
    candidates.push(...rewrites);
  }
  const scanComplete = errors.length === 0;
  return {
    schemaVersion: 1,
    policyVersion: config.policyVersion,
    generatedAt: new Date().toISOString(),
    canicodeBaseline: config.canicodeBaseline,
    scanComplete,
    errors,
    refCursors: scanComplete ? refCursors : (options.state?.refCursors ?? seedRefCursors),
    ghsaCursors: scanComplete ? ghsaCursors : (options.state?.ghsaCursors ?? {}),
    canicodeHead,
    commitsBehindMain,
    wave,
    references,
    candidates,
  };
}

async function main() {
  if (process.argv.includes("--migrate-v2") || process.argv.includes("--preflight-json")) {
    const child = NodeChildProcess.spawnSync(
      process.execPath,
      [NodePath.join(import.meta.dirname, "upstream/watch.ts"), ...process.argv.slice(2)],
      { stdio: "inherit" },
    );
    process.exitCode = child.status ?? 1;
    return;
  }
  const { values } = NodeUtil.parseArgs({
    options: {
      config: { type: "string", default: "docs/internals/upstream-watch.json" },
      state: { type: "string" },
      out: { type: "string" },
      "cache-dir": { type: "string" },
      "no-network": { type: "boolean", default: false },
      "github-token-env": { type: "string", default: "GITHUB_TOKEN" },
      "dry-run": { type: "boolean", default: false },
      "policy-version": { type: "string", default: "2" },
    },
  });
  if (values["policy-version"] !== "2") throw new ScanFailure("expected --policy-version 2");
  const config = JSON.parse(NodeFS.readFileSync(values.config, "utf8")) as WatchConfig;
  const state = values.state
    ? (JSON.parse(NodeFS.readFileSync(values.state, "utf8")) as WatchManifest)
    : undefined;
  if (values.state !== undefined) {
    if (state?.scanComplete !== true)
      throw new ScanFailure("prior state manifest must have scanComplete: true");
    if (state.schemaVersion !== 1 || !state.refCursors || !state.ghsaCursors)
      throw new ScanFailure("invalid prior state manifest");
    if (state.policyVersion === 1) state.refCursors = {};
    else if (state.policyVersion !== 2) throw new ScanFailure("unsupported checkpoint version");
  }
  if (
    values.out &&
    (physicalPath(NodePath.resolve(values.out)) === NodeFS.realpathSync(values.config) ||
      (values.state &&
        physicalPath(NodePath.resolve(values.out)) === NodeFS.realpathSync(values.state)))
  ) {
    throw new ScanFailure("--out must not overwrite --config or --state");
  }
  const scratch = values["cache-dir"]
    ? undefined
    : NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "upstream-watch-"));
  const githubToken = process.env[values["github-token-env"]];
  try {
    const manifest = await scanUpstreams(config, {
      cacheDir: values["cache-dir"] ?? scratch ?? NodeOS.tmpdir(),
      ...(state ? { state } : {}),
      noNetwork: values["no-network"],
      dryRun: values["dry-run"],
      ...(githubToken ? { githubToken } : {}),
    });
    const json = `${JSON.stringify(manifest, null, 2)}\n`;
    if (values.out) NodeFS.writeFileSync(values.out, json);
    else process.stdout.write(json);
    if (!manifest.scanComplete) process.exitCode = 1;
  } finally {
    if (scratch) NodeFS.rmSync(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  await main().catch((error: unknown) => {
    console.error(`upstream-watch: ${reportError(error)}`);
    process.exitCode = 1;
  });
}

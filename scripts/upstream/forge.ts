import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import type { Files, Port, Published } from "./ports.ts";
import { attempt, ensure, gh, github, pages, repo, root } from "./runtime.ts";

export const url = `https://github.com/${repo}`;
const bot = "chatgpt-codex-connector[bot]";
const protectionChecks = ["guardrails", "TypeScript verification", "Agent context budget", "Native sidecar (arm64)", "Native sidecar (x64)"];
export const checks = [...protectionChecks, ...["x86_64", "aarch64"].flatMap((arch) =>
  ["linux", "darwin"].map((os) => `build (.#checks.${arch}-${os}.formatting)`))];
interface Protection {
  required_status_checks: { strict: boolean; checks: { context: string; app_id: number }[] };
  enforce_admins: { enabled: boolean }; required_pull_request_reviews: object | null;
}
export const protection = Effect.fn("Forge.protection")(function* () {
  const policy = yield* github<Protection>(`${root}/branches/main/protection`);
  const required = policy.required_status_checks;
  yield* ensure(policy.enforce_admins.enabled && required.strict && policy.required_pull_request_reviews != null &&
    protectionChecks.every((name) => required.checks.some((c) => c.context === name && c.app_id === 15368)),
  "main requires strict GitHub Actions protection including administrators");
  yield* ensure((yield* github<{ login: string }>("user")).login === "caniko", "unexpected forge identity");
});
interface Branch { ref: string; sha: string; repo: { full_name: string } }
export interface Pull {
  head: Branch; base: Branch; number: number; user: { login: string }; state: string; draft: boolean;
  created_at: string; merged_at: string | null; merged: boolean; merge_commit_sha: string;
}
export interface GitCommit {
  parents: { sha: string }[]; tree: { sha: string }; verification: { verified: boolean }; message: string;
}
interface Ref { ref: string; object: { sha: string } }
interface Publication { data: { createCommitOnBranch: { commit: { oid: string } } } }
export const publish = Effect.fn("Forge.publish")(function* (port: Port, files: Files) {
  const { branch, base } = port;
  const source = port.candidates[0]!;
  const name = source.split(":")[1]!;
  const short = port.source.slice(0, 12);
  const title = `fix(upstream): port ${name} ${short}`;
  const ref = `refs/heads/${branch}`;
  const refs = yield* github<Ref[]>(`${root}/git/matching-refs/heads/${branch}`);
  if (!refs.length) {
    yield* ensure(!port.head, "published branch disappeared");
    refs.push(yield* github<Ref>(`${root}/git/refs`, { ref, sha: base }));
  }
  yield* ensure(refs.length === 1 && refs[0]!.ref === ref, "unexpected port reference");
  let head = refs[0]!.object.sha;
  if (head === base) {
    yield* ensure(!port.head, "published branch rewound");
    const result = yield* github<Publication>("graphql", {
      query: `mutation($input: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $input) { commit { oid } } }`,
      variables: { input: { branch: { repositoryNameWithOwner: repo, branchName: branch }, expectedHeadOid: base,
        fileChanges: files, message: { headline: title, body: `Upstream: ${source}` } } },
    });
    head = result.data.createCommitOnBranch.commit.oid;
  }
  yield* ensure(!port.head || port.head === head, "published branch moved");
  const commit = yield* github<GitCommit>(`${root}/git/commits/${head}`);
  yield* ensure(commit.parents.length === 1 && commit.parents[0]!.sha === base && commit.tree.sha === port.tree &&
    commit.verification.verified === true && commit.message.trimEnd().split("\n").at(-1) === `Upstream: ${source}`,
  "published commit does not match signed port");
  const pulls = yield* pages<Pull>(`${root}/pulls?state=all&head=caniko:${branch}`);
  if (!pulls.length) {
    const ids = port.candidates.map((id) => `- \`${id}\``).join("\n");
    const body = `Port [${name} ${short}](https://github.com/${name}/commit/${port.source}) onto \`${base}\` without merging the upstream branch.\n\n${ids}\n\n` +
      "The integration job verified the three-way result against the signed commit tree. Hosted CI, Codex and Paperclip approval must pass before merge.";
    pulls.push(yield* github<Pull>(`${root}/pulls`, { head: branch, base: "main", title, body }));
  }
  yield* ensure(pulls.length === 1, "ambiguous integration PR");
  return { head, pull: pulls[0]! };
});
export const verifyPull = Effect.fn("Forge.verifyPull")(function* (port: Published, pull: Pull, allowCorrection = false) {
  yield* ensure(pull.head.repo.full_name === repo && pull.base.repo.full_name === repo && pull.head.ref === port.branch &&
    pull.base.ref === "main" && pull.number === port.pr && pull.user.login === "caniko", "PR identity changed");
  yield* ensure(allowCorrection || pull.head.sha === port.head, "PR head changed");
});

interface Comment { user: { login: string }; body: string; commit_id?: string }
interface Check { id: number; name: string; head_sha: string; app: { id: number }; conclusion: string | null; status: string; html_url: string }
interface Job { head_sha: string; conclusion: string; runner_name: string; steps: unknown[]; run_id: number; run_attempt: number }
export function codexStatus(comments: Comment[], inline: Comment[], head: string) {
  for (let i = comments.length - 1; i >= 0; i--) {
    const row = comments[i]!;
    if (row.user.login !== bot) continue;
    const match = /<!-- codex-review-state:v1 (.+?) -->/.exec(row.body);
    if (!match) continue;
    const review = JSON.parse(match[1]!).code_review;
    if (review.commit_sha !== head) continue;
    if (review.status !== "completed") return "waiting";
    return inline.some((c) => c.user.login === bot && c.commit_id === head && /P[01] Badge/.test(c.body)) ? "findings" : "passed";
  }
  return "missing";
}
const retryCapacity = Effect.fn("Forge.retryCapacity")(function* (id: number, head: string) {
  const job = yield* github<Job>(`${root}/actions/jobs/${id}`);
  if (job.head_sha !== head || job.conclusion !== "cancelled" || job.runner_name || job.steps.length) return false;
  const annotations = yield* github<{ message: string }[]>(`${root}/check-runs/${id}/annotations`);
  if (!annotations.some((a) => a.message.includes("not acquired by Runner of type hosted"))) return false;
  const run = yield* github<{ head_sha: string; status: string; run_attempt: number }>(`${root}/actions/runs/${job.run_id}`);
  yield* ensure(run.head_sha === head, "workflow revision changed");
  if (run.status !== "completed" || run.run_attempt !== job.run_attempt) return true;
  if (run.run_attempt >= 3) return false;
  yield* gh(["-X", "POST", `${root}/actions/jobs/${id}/rerun`]);
  yield* Console.log("requested hosted runner for", id);
  return true;
});
export const checksStatus = Effect.fn("Forge.checksStatus")(function* (items: Check[], head: string, retry: boolean) {
  const seen = new Set<string>();
  const cancelled: number[] = [];
  for (const c of items) {
    if (c.head_sha !== head || c.app.id !== 15368 || !checks.includes(c.name)) continue;
    if (retry && c.conclusion === "cancelled") cancelled.push(c.id);
    else if (c.conclusion !== null && c.conclusion !== "success") return "failed";
    else if (c.status !== "completed" || c.conclusion !== "success") return "waiting";
    else seen.add(c.name);
  }
  for (const id of cancelled) if (!(yield* retryCapacity(id, head))) return "failed";
  return !cancelled.length && seen.size === checks.length ? "passed" : "waiting";
});
export const hostedGates = Effect.fn("Forge.hostedGates")(function* (number: number, head: string, retry = false) {
  const result = yield* github<{ total_count: number; check_runs: Check[] }>(`${root}/commits/${head}/check-runs?filter=latest&per_page=100`);
  yield* ensure(result.total_count === result.check_runs.length, "incomplete CI response");
  const comments = yield* pages<Comment>(`${root}/issues/${number}/comments`);
  const inline = yield* pages<Comment>(`${root}/pulls/${number}/comments`);
  const review = yield* attempt(() => codexStatus(comments, inline, head), "invalid Codex receipt");
  const ci = yield* checksStatus(result.check_runs, head, retry && review !== "findings");
  yield* Console.log("CI", ci, "Codex", review);
  const evidence = result.check_runs.filter((c) => c.app.id === 15368 && c.head_sha === head && checks.includes(c.name))
    .map((c) => `${c.name}: ${c.html_url}`).join("\n");
  return { review, ci, comments, evidence };
});

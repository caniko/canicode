import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import { attempt, ensure, gh, github, pages, repo, root } from "./runtime.ts";

export const url = `https://github.com/${repo}`;
const bot = "chatgpt-codex-connector[bot]";
const protectionChecks = [
  "guardrails",
  "TypeScript verification",
  "Agent context budget",
  "Native sidecar (arm64)",
  "Native sidecar (x64)",
];
export const checks = [
  ...protectionChecks,
  "build (.#checks.x86_64-linux.formatting)",
  "build (.#checks.aarch64-linux.formatting)",
  "build (.#checks.aarch64-darwin.formatting)",
];
interface Protection {
  required_status_checks: { strict: boolean; checks: { context: string; app_id: number }[] };
  enforce_admins: { enabled: boolean };
  required_pull_request_reviews: object | null;
}
export const protection = Effect.fn("Forge.protection")(function* () {
  const policy = yield* github<Protection>(`${root}/branches/main/protection`);
  const required = policy.required_status_checks;
  yield* ensure(
    policy.enforce_admins.enabled &&
      required.strict &&
      policy.required_pull_request_reviews != null &&
      protectionChecks.every((name) =>
        required.checks.some((c) => c.context === name && c.app_id === 15368),
      ),
    "main requires strict GitHub Actions protection including administrators",
  );
  yield* ensure(
    (yield* github<{ login: string }>("user")).login === "caniko",
    "unexpected forge identity",
  );
});
interface Branch {
  ref: string;
  sha: string;
  repo: { full_name: string };
}
export interface Pull {
  head: Branch;
  base: Branch;
  number: number;
  user: { login: string };
  state: string;
  draft: boolean;
  created_at: string;
  merged_at: string | null;
  merged: boolean;
  merge_commit_sha: string;
}
export interface GitCommit {
  parents: { sha: string }[];
  tree: { sha: string };
  verification: { verified: boolean };
  message: string;
}
export const publish = Effect.fn("Forge.publish")(function* (
  branch: string,
  head: string,
  base: string,
) {
  const commit = yield* github<GitCommit>(`${root}/git/commits/${head}`);
  yield* ensure(commit.verification.verified === true, "unsigned consolidated branch");
  const pulls = yield* pages<Pull>(`${root}/pulls?state=all&head=caniko:${branch}`);
  if (!pulls.length) {
    const title = `Sync ${branch.slice("sync/".length)}`;
    const body = `Consolidated upstream changes based on ${base}. Merge requires hosted guardrails, Codex, exact-head Engineering approval and any required SEC/CAN clearances.`;
    pulls.push(yield* github<Pull>(`${root}/pulls`, { head: branch, base: "main", title, body }));
  }
  yield* ensure(pulls.length === 1, "ambiguous integration PR");
  return pulls[0]!;
});
export const verifyPull = Effect.fn("Forge.verifyPull")(function* (
  port: { branch: string; head: string; pr: number },
  pull: Pull,
) {
  yield* ensure(
    pull.head.repo.full_name === repo &&
      pull.base.repo.full_name === repo &&
      pull.head.ref === port.branch &&
      pull.base.ref === "main" &&
      pull.number === port.pr &&
      pull.user.login === "caniko",
    "PR identity changed",
  );
  yield* ensure(pull.head.sha === port.head, "PR head changed");
});

interface Comment {
  user: { login: string };
  body: string;
  commit_id?: string;
}
interface Check {
  id: number;
  name: string;
  head_sha: string;
  app: { id: number };
  conclusion: string | null;
  status: string;
  html_url: string;
}
interface Job {
  head_sha: string;
  conclusion: string;
  runner_name: string;
  steps: unknown[];
  run_id: number;
  run_attempt: number;
}
export function codexStatus(comments: Comment[], inline: Comment[], head: string) {
  for (let i = comments.length - 1; i >= 0; i--) {
    const row = comments[i]!;
    if (row.user.login !== bot) continue;
    const match = /<!-- codex-review-state:v1 (.+?) -->/.exec(row.body);
    if (!match) continue;
    const review = JSON.parse(match[1]!).code_review;
    if (review.commit_sha !== head) continue;
    if (review.status !== "completed") return "waiting";
    return inline.some(
      (c) => c.user.login === bot && c.commit_id === head && /P[01] Badge/.test(c.body),
    )
      ? "findings"
      : "passed";
  }
  return "missing";
}
const retryCapacity = Effect.fn("Forge.retryCapacity")(function* (id: number, head: string) {
  const job = yield* github<Job>(`${root}/actions/jobs/${id}`);
  if (
    job.head_sha !== head ||
    job.conclusion !== "cancelled" ||
    job.runner_name ||
    job.steps.length
  )
    return false;
  const annotations = yield* github<{ message: string }[]>(`${root}/check-runs/${id}/annotations`);
  if (!annotations.some((a) => a.message.includes("not acquired by Runner of type hosted")))
    return false;
  const run = yield* github<{ head_sha: string; status: string; run_attempt: number }>(
    `${root}/actions/runs/${job.run_id}`,
  );
  yield* ensure(run.head_sha === head, "workflow revision changed");
  if (run.status !== "completed" || run.run_attempt !== job.run_attempt) return true;
  if (run.run_attempt >= 3) return false;
  yield* gh(["-X", "POST", `${root}/actions/jobs/${id}/rerun`]);
  yield* Console.log("requested hosted runner for", id);
  return true;
});
export const checksStatus = Effect.fn("Forge.checksStatus")(function* (
  items: Check[],
  head: string,
  retry: boolean,
) {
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
export const hostedGates = Effect.fn("Forge.hostedGates")(function* (
  number: number,
  head: string,
  retry = false,
) {
  const result = yield* github<{ total_count: number; check_runs: Check[] }>(
    `${root}/commits/${head}/check-runs?filter=latest&per_page=100`,
  );
  yield* ensure(result.total_count === result.check_runs.length, "incomplete CI response");
  const comments = yield* pages<Comment>(`${root}/issues/${number}/comments`);
  const inline = yield* pages<Comment>(`${root}/pulls/${number}/comments`);
  const review = yield* attempt(() => codexStatus(comments, inline, head), "invalid Codex receipt");
  const ci = yield* checksStatus(result.check_runs, head, retry && review !== "findings");
  yield* Console.log("CI", ci, "Codex", review);
  const evidence = result.check_runs
    .filter((c) => c.app.id === 15368 && c.head_sha === head && checks.includes(c.name))
    .map((c) => `${c.name}: ${c.html_url}`)
    .join("\n");
  return { review, ci, comments, evidence };
});

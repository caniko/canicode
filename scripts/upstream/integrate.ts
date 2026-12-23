import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import type { WatchConfig } from "../upstream-watch.ts";
import {
  hostedGates,
  protection,
  publish,
  url,
  verifyPull,
  type GitCommit,
  type Pull,
} from "./forge.ts";
import { type Ledger, lockPublisher, one, transaction, waveDeferrals } from "./ledger.ts";
import { type Board, type Cycle, type Range, type Wave, identities, intakes } from "./paperclip.ts";
import {
  fetchOrigin,
  git,
  guardrails,
  inventory,
  oid,
  receiveBranch,
  stageWorktreeBranch,
} from "./ports.ts";
import { ensure, failure, github, root, run, setting } from "./runtime.ts";

export interface Controller {
  db: Ledger;
  api: Board;
  lead: string;
  project: string;
  engineer: string;
}
interface Issue {
  id: string;
  status: string;
  updatedAt: string;
  projectId: string;
  assigneeAgentId?: string | null;
  executionRunId?: string;
  activeRecoveryAction?: object;
  scheduledRetry?: object;
  blockedBy?: unknown[];
  executionState?: {
    status: string;
    lastDecisionOutcome: string;
    lastDecisionId: string;
    completedStageIds: string[];
  };
  executionPolicy?: { stages: { type: string; id: string; participants: { agentId: string }[] }[] };
}
interface Comment {
  authorAgentId: string;
  createdByRunId?: string;
  body: string;
}
interface ReviewRun {
  status: string;
  agentId: string;
  environment?: { id: string };
  runId: string;
}
interface Lease {
  heartbeatRunId: string;
  issueId: string;
  status: string;
  metadata?: { stopVerified?: boolean };
}
interface Routine {
  status: string;
  assigneeAgentId: string;
  project: {
    id: string;
    pausedAt?: string;
    archivedAt?: string;
    executionWorkspacePolicy: { enabled: boolean; defaultMode: string };
  };
}
export function inFlight(issue: Issue) {
  return !!(issue.executionRunId || issue.activeRecoveryAction || issue.scheduledRetry);
}
function leadAuthorized(ctrl: Controller, issue: Issue) {
  const hasPolicy = (issue.executionPolicy?.stages.length ?? 0) > 0;
  const state = issue.executionState;
  const last = issue.executionPolicy?.stages.at(-1);
  return hasPolicy
    ? state?.status === "completed" &&
        state.lastDecisionOutcome === "approved" &&
        !!state.lastDecisionId &&
        last?.type === "approval" &&
        state.completedStageIds.includes(last.id) &&
        last.participants.length === 1 &&
        last.participants[0]!.agentId === ctrl.lead
    : issue.assigneeAgentId === ctrl.lead;
}
export function approved(ctrl: Controller, issue: Issue, replies: Comment[], head: string) {
  return (
    issue.projectId === ctrl.project &&
    issue.status === "done" &&
    !issue.blockedBy?.length &&
    !inFlight(issue) &&
    leadAuthorized(ctrl, issue) &&
    replies
      .find((r) => r.authorAgentId === ctrl.lead && /^Approved: /m.test(r.body))
      ?.body.split(/\r?\n/)
      .includes(`Approved: ${head}`) === true
  );
}

const stoppedReview = Effect.fn("Integration.stoppedReview")(function* (
  ctrl: Controller,
  path: string,
  issueId: string,
  replies: Comment[],
) {
  if ((yield* ctrl.api.request<unknown[]>(path + "/live-runs")).length) return false;
  const latest = (yield* ctrl.api.request<ReviewRun[]>(path + "/runs"))[0];
  if (
    latest?.status !== "succeeded" ||
    latest.agentId !== ctrl.lead ||
    !latest.environment?.id ||
    !latest.runId
  )
    return false;
  const approval = replies.find(
    (r) => r.authorAgentId === ctrl.lead && /^Approved: /m.test(r.body),
  );
  if (approval?.createdByRunId !== latest.runId) return false;
  const leases = yield* ctrl.api.list<Lease>(`/api/environments/${latest.environment.id}/leases`);
  return leases.items.some(
    (l) =>
      l.heartbeatRunId === latest.runId &&
      l.issueId === issueId &&
      l.status === "released" &&
      l.metadata?.stopVerified === true,
  );
});

type Job = Cycle | Wave;
interface Authorized {
  branch: string;
  head: string;
  base: string;
  pr: number;
}
export const settle = Effect.fn("Integration.settle")(function* (
  db: Ledger,
  job: Job,
  authorized: Authorized,
  merged: string,
  folded: string[],
) {
  const { branch, head, base, pr } = authorized;
  yield* transaction(db, () => {
    const table = "ranges" in job ? "cycle_runs" : "waves";
    if (
      job.branch !== branch ||
      db
        .prepare(`UPDATE ${table} SET state='merged',canicode_merge_sha=?
      WHERE branch=? AND state='active' AND head=? AND pr=? AND base=? AND authorized_head=?`)
        .run(merged, branch, head, pr, base, head).changes !== 1
    )
      throw failure("stale merge authorization");
    if ("ranges" in job) {
      const ranges = JSON.parse(job.ranges) as Range[];
      for (const range of ranges) {
        const { repo, cursor_before, cursor_after } = range;
        if (
          db
            .prepare(
              "UPDATE fork_cursors SET cursor=?,canicode_merge_sha=? WHERE repo=? AND cursor=?",
            )
            .run(cursor_after, merged, repo, cursor_before).changes !== 1
        )
          throw failure("fork cursor moved");
        db.prepare("INSERT INTO range_receipts VALUES (?,?,?,?,?)").run(
          branch,
          repo,
          cursor_before,
          cursor_after,
          merged,
        );
      }
      db.prepare(
        "UPDATE fork_candidates SET disposition='merged' WHERE cycle=? AND disposition='pending'",
      ).run(branch);
    } else {
      const included = new Set(folded);
      const release = db.prepare(
        "UPDATE fork_candidates SET disposition=?,cycle=NULL WHERE candidate_id=?",
      );
      for (const { candidate_id } of waveDeferrals(db, job.target_tag)) {
        release.run(included.has(candidate_id) ? "folded" : "pending", candidate_id);
      }
      db.prepare("DELETE FROM waves WHERE state='pending' AND base_tag<>?").run(job.target_tag);
    }
  });
});

const record = Effect.fn("Integration.record")(function* (
  db: Ledger,
  job: Job,
  auth: Authorized,
  pull: Pull,
) {
  yield* verifyPull(auth, pull);
  const sha = pull.merge_commit_sha;
  yield* ensure(
    pull.merged && pull.merged_at && /^[a-f0-9]{40}$/.test(sha),
    "missing merge receipt",
  );
  const commit = yield* github<GitCommit>(`${root}/git/commits/${sha}`);
  yield* fetchOrigin("main");
  yield* git("merge-base", "--is-ancestor", sha, "refs/remotes/origin/main");
  yield* ensure(
    commit.parents.length === 2 &&
      commit.parents[0]!.sha === auth.base &&
      commit.parents[1]!.sha === auth.head &&
      commit.tree.sha === (yield* oid("rev-parse", `${auth.head}^{tree}`)),
    "merge differs from reviewed tree",
  );
  let folded: string[] = [];
  if (!("ranges" in job)) {
    const snapshotMarker = (yield* git(
      "log",
      "-1",
      "--format=%(trailers:key=Folded-Snapshot,valueonly)",
      auth.head,
    ))
      .toString()
      .trim();
    const rangeArgs =
      snapshotMarker === "exact"
        ? ["log", "-1", "--format=%(trailers:key=Folded,valueonly)", auth.head]
        : ["log", "--format=%(trailers:key=Folded,valueonly)", `${auth.base}..${auth.head}`];
    folded = (yield* git(...rangeArgs)).toString().split("\n").filter(Boolean);
  }
  yield* settle(db, job, auth, sha, folded);
  yield* Console.log("merged", pull.number, sha, job.branch);
});

export const advance = Effect.fn("Integration.advance")(function* (
  ctrl: Controller,
  job: Job,
  base: string,
  policy: WatchConfig,
) {
  const { db, api } = ctrl;
  const { branch } = job;
  const cycle = "ranges" in job;
  const table = cycle ? "cycle_runs" : "waves";
  yield* ensure(
    cycle
      ? /^sync\/forks-\d{4}-\d\d-\d\d$/.test(branch)
      : /^sync\/t3code-v\d+\.\d+\.\d+$/.test(branch) && branch === `sync/t3code-${job.target_tag}`,
    "unexpected custody branch",
  );
  if (!job.issue) return;
  const issuePath = `/api/issues/${job.issue}`;
  const issue = yield* api.request<Issue>(issuePath);
  yield* ensure(
    issue.id === job.issue && issue.projectId === ctrl.project,
    "unexpected Engineering ticket",
  );
  if (issue.blockedBy?.length || ["blocked", "cancelled", "closed"].includes(issue.status)) return;
  const replies = (yield* api.list<Comment>(`${issuePath}/comments?order=desc&limit=100`)).items;
  const handoff =
    replies.find(
      (r) => r.authorAgentId === ctrl.lead && /^(?:Ready|Ready-Worktree): /m.test(r.body),
    ) ?? replies.find((r) => r.authorAgentId === ctrl.engineer && /^Ready: /m.test(r.body));
  const readyBranch = handoff?.body.match(/^Ready: (\S+) ([a-f0-9]{40})\r?$/m);
  const readyWorktree =
    handoff?.authorAgentId === ctrl.lead
      ? handoff.body.match(/^Ready-Worktree: (\S+) ([a-f0-9]{40}) (\S+)\r?$/m)
      : null;
  let head: string;
  let required: Record<"SEC" | "CAN", string[]>;
  if (readyWorktree && readyWorktree[1] === branch) {
    yield* ensure(
      handoff!.authorAgentId === ctrl.lead && leadAuthorized(ctrl, issue),
      "worktree handoff requires lead authorization",
    );
    if (inFlight(issue)) return yield* Console.log("awaiting lead settlement", branch);
    yield* ensure(readyWorktree[2] === base, "worktree handoff base does not match origin/main");
    const folded = cycle
      ? []
      : Array.from(handoff!.body.matchAll(/^Folded: (\S+)\r?$/gm), (m) => m[1]!);
    const staged = yield* stageWorktreeBranch(
      branch,
      readyWorktree[3]!,
      base,
      policy,
      cycle ? undefined : job,
      folded,
    );
    head = staged.head;
    required = staged.required;
  } else if (readyBranch && readyBranch[1] === branch) {
    head = readyBranch[2]!;
    required = yield* receiveBranch(branch, head, base, policy, cycle ? undefined : job);
  } else {
    return yield* Console.log("awaiting handoff", branch);
  }
  const pull = yield* publish(branch, head, base);
  const pr = job.pr ?? pull.number;
  const current = { branch, pr, head, base };
  yield* verifyPull(current, pull);
  yield* ensure(
    pull.state === "open" && !pull.draft && pull.base.sha === base,
    "PR not ready or base moved",
  );
  db.prepare(`UPDATE ${table} SET head=?,base=?,pr=?,authorized_head=NULL WHERE branch=?`).run(
    head,
    base,
    pr,
    branch,
  );
  const publishedNotice = `Custody published: ${branch} ${head}`;
  if (readyWorktree && !replies.some((r) => r.body.split(/\r?\n/).includes(publishedNotice))) {
    yield* api.request(`${issuePath}/comments`, {
      body: `${publishedNotice}\nPR: ${url}/pull/${pr}`,
    });
  }
  const clear = yield* intakes(db, api, pr, head, required);
  const gates = yield* hostedGates(pr, head, true);
  const request = `@codex review\n\nHead: ${head}`;
  if (
    gates.review === "missing" &&
    !gates.comments.some((c) => c.user.login === "caniko" && c.body === request)
  ) {
    yield* github(`${root}/issues/${pr}/comments`, { body: request });
  }
  if (
    !clear ||
    gates.ci !== "passed" ||
    gates.review !== "passed" ||
    !approved(ctrl, issue, replies, head)
  )
    return;
  if (!(yield* stoppedReview(ctrl, issuePath, job.issue, replies))) return;
  yield* guardrails(head);
  const confirmed = yield* api.request<Issue>(issuePath);
  yield* ensure(
    confirmed.updatedAt === issue.updatedAt && approved(ctrl, confirmed, replies, head),
    "approval changed",
  );
  const fresh = yield* github<Pull>(`${root}/pulls/${pr}`);
  yield* verifyPull(current, fresh);
  yield* ensure(
    fresh.state === "open" && !fresh.draft && fresh.base.sha === base,
    "PR or base moved",
  );
  if (!(yield* intakes(db, api, pr, head, required))) return;
  const main = yield* github<{ commit: { sha: string } }>(`${root}/branches/main`);
  yield* ensure(main.commit.sha === base, "main moved since the reviewed diff");
  // Retain exact-head authorization across lost merge responses, never infer it from a closed PR.
  db.prepare(`UPDATE ${table} SET authorized_head=? WHERE branch=?`).run(head, branch);
  yield* run(
    "canix-toolbelt",
    [
      "merge",
      "--pr",
      `${url}/pull/${pr}`,
      "--expected-head",
      head,
      "--timeout-seconds",
      "0",
      "--apply",
    ],
    { cwd: yield* Config.String("CANICODE_CHECKOUT") },
  );
  yield* record(db, job, current, yield* github<Pull>(`${root}/pulls/${pr}`));
});

export const integrate = Effect.fn("Integration.run")(function* (
  db: Ledger,
  api: Board,
  path: string,
  dry: boolean,
) {
  if (!dry) yield* lockPublisher(path);
  const routineId = yield* setting("CANICODE_REVIEW_ROUTINE");
  const project = yield* setting("CANICODE_REVIEW_PROJECT");
  const lead = yield* setting("CANICODE_REVIEW_LEAD");
  const engineer = yield* setting("CANICODE_REVIEW_ENGINEER");
  yield* ensure(routineId && project && lead && engineer, "missing Canicode review routing");
  const found = yield* identities(api);
  yield* ensure(
    found.project === project && found.lead === lead && found.engineer === engineer,
    "unexpected Paperclip routing",
  );
  const routine = yield* api.request<Routine>(`/api/routines/${routineId}`);
  const workspace = routine.project.executionWorkspacePolicy;
  yield* ensure(
    routine.status === "active" &&
      routine.project.id === project &&
      routine.assigneeAgentId === lead &&
      !routine.project.pausedAt &&
      !routine.project.archivedAt &&
      workspace.enabled &&
      workspace.defaultMode === "isolated_workspace",
    "Canicode routine paused or isolation unavailable",
  );
  const job =
    one<Cycle>(db, "SELECT * FROM cycle_runs WHERE state='active'") ??
    one<Wave>(db, "SELECT * FROM waves WHERE state='active'");
  if (!job || !job.issue) return;
  if (dry) return yield* Console.log("active", job.branch, job.pr, job.head);
  yield* protection();
  if (job.pr && job.head && job.base) {
    const pull = yield* github<Pull>(`${root}/pulls/${job.pr}`);
    if (pull.merged)
      return yield* record(
        db,
        job,
        { branch: job.branch, pr: job.pr, head: job.head, base: job.base },
        pull,
      );
  }
  yield* fetchOrigin("main");
  const base = yield* oid("rev-parse", "refs/remotes/origin/main");
  const { policy } = yield* inventory(db, base, yield* Clock.currentTimeMillis);
  yield* advance({ db, api, ...found }, job, base, policy);
});

import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import policyFile from "../../docs/internals/upstream-watch.json" with { type: "json" };
import type { WatchConfig } from "../upstream-watch.ts";
import { board, candidate, type Fixture, output, path, save, testCase, upstream, when } from "./fixtures.ts";
import { checks, checksStatus, codexStatus, publish, type Pull, url } from "./forge.ts";
import { advance, approved, type Controller, inFlight, integrate, reconcile, record, select } from "./integrate.ts";
import { one, rows } from "./ledger.ts";
import { classify, correctedTree, git, oid, pending, prepare, queue, sources, type SavedPort } from "./ports.ts";
import { review } from "./review.ts";
import { failure, repo, root, run } from "./runtime.ts";

const policy: WatchConfig = { ...policyFile as WatchConfig, policyVersion: 7,
  hunkExclusions: [{ id: "shared", reason: "shared", pathGlobs: [], sharedFileGlobs: ["**/shared.ts"], hunkPatterns: [] }] };
const makeCommit = Effect.fn("Test.makeCommit")(function* (dir: string, text: string, parents: string[], extra = false) {
  const store = (args: string[], input: string) => run("git", args, { cwd: dir, input }).pipe(Effect.map((b) => b.toString().trim()));
  const blob = yield* store(["hash-object", "-w", "--stdin"], text);
  let tree = yield* store(["mktree"], `100644 blob ${blob}\tadapter.ts\n` + (extra ? `100644 blob ${blob}\tChart.ios.tsx\n` : ""));
  for (const part of ["src", "server", "apps"]) tree = yield* store(["mktree"], `040000 tree ${tree}\t${part}\n`);
  const links = parents.map((p) => `parent ${p}\n`).join("");
  const identity = "fixture <fixture@example.invalid> 1700000000 +0000";
  return yield* store(["hash-object", "-w", "-t", "commit", "--stdin"], `tree ${tree}\n${links}author ${identity}\ncommitter ${identity}\n\n${text}\n`);
});
const setup = Effect.fn("Test.setup")(function* (f: Fixture) {
  const { dir, db } = f;
  yield* git("init", "--quiet", "--bare");
  const base = yield* makeCommit(dir, "initial", []);
  const source = yield* makeCommit(dir, "changed", [base]);
  const members = [upstream, "MiaAI-Lab/m3code", "shuv1337/s2code"].map((name) => ({ ...candidate(source, name), issue: null }));
  yield* save(db, members);
  for (const r of members) yield* git("update-ref", `refs/canicode-watch/${sources.get(r.repo)}/main`, source);
  const writes: object[] = [];
  const ctrl: Controller = { db, lead: "lead", engineer: "engineer", project: "project", issues: "/issues", api: board((_, body) => {
    if (!body) return { status: "in_progress" };
    writes.push(body);
    return { id: writes.length === 1 ? "review" : "late", identifier: "SOF-review" };
  }) };
  const late = candidate(source, "zt-hky/k-code");
  return { base, source, members, ctrl, writes, late };
});
const selected = Effect.fn("Test.selected")(function* (f: Fixture) {
  const state = yield* setup(f);
  const { ctrl, source, base } = state;
  yield* select(ctrl, base, when, policy, false);
  const row = one<SavedPort>(f.db, "SELECT * FROM integration_ports")!;
  f.db.prepare("UPDATE integration_ports SET head=?,pr=19").run(source);
  const port = { ...row, head: source, pr: 19, candidates: JSON.parse(row.candidates) as string[] };
  const fixed = yield* makeCommit(f.dir, "fixed", [source]);
  const pull: Pull = { number: 19, head: { repo: { full_name: repo }, ref: port.branch, sha: fixed },
    base: { repo: { full_name: repo }, ref: "main", sha: base }, user: { login: "caniko" }, state: "open", draft: false,
    merged: false, merged_at: null, merge_commit_sha: "", created_at: when };
  f.respond = () => output(pull);
  const correction = { author: { login: "caniko" }, committer: { login: "web-flow" }, parents: [{ sha: source }], commit: { verification: { verified: true } } };
  return { ...state, port, fixed, pull, correction };
});
function approval(description: string) {
  return { id: "review", identifier: "SOF-review", description, updatedAt: when, projectId: "project", status: "done",
    executionPolicy: { stages: [{ id: "lead", type: "approval", participants: [{ agentId: "lead" }] }] },
    executionState: { status: "completed", lastDecisionOutcome: "approved", lastDecisionId: "decision", completedStageIds: ["lead"] } };
}
const green = (head: string) => checks.map((name, id) => ({ name, id, head_sha: head, status: "completed", conclusion: "success", app: { id: 15368 }, html_url: url }));
const bot = { login: "chatgpt-codex-connector[bot]" };
const receipt = (head: string) => ({ user: bot, body: `<!-- codex-review-state:v1 ${JSON.stringify({ code_review: { status: "completed", commit_sha: head } })} -->` });

it("requires all routing identities before starting integration", () => testCase((f) => Effect.gen(function* () {
  const api = board(() => { throw new Error("unexpected API access"); });
  const error = yield* Effect.flip(integrate(f.db, api, f.dir, true));
  assert.match(error.message, /missing Canicode review routing/);
})));
it("queues one cross-fork port at the cutoff and never reapplies a reachable commit", () => testCase((f) => Effect.gen(function* () {
  const { base, source, members } = yield* setup(f);
  assert.deepEqual(yield* queue(f.db, "2026-11-30", base, policy, false), []);
  const groups = yield* queue(f.db, when, base, policy, false);
  assert.deepEqual(groups, [members]);
  assert.isNull(classify(members, policy));
  const prepared = yield* prepare(base, members);
  if (typeof prepared === "string") return assert.fail(prepared);
  assert.equal(prepared.tree, yield* oid("rev-parse", `${source}^{tree}`));
  assert.deepEqual(prepared.files.additions, [{ path, contents: Buffer.from("changed").toString("base64") }]);
  assert.deepEqual(yield* queue(f.db, when, source, policy, false), []);
  assert.deepEqual(rows(f.db, "SELECT DISTINCT disposition FROM candidates"), [{ disposition: "pending" }]);
})));
it("hands off a conflict and its later fork once each without republishing", () => testCase((f) => Effect.gen(function* () {
  const { base, ctrl, late, writes } = yield* setup(f);
  const other = yield* makeCommit(f.dir, "incompatible", [base]);
  yield* select(ctrl, other, when, policy, false);
  yield* select(ctrl, other, when, policy, false);
  assert.deepEqual(rows(f.db, "SELECT state,detail FROM integration_ports"), [{ state: "held", detail: "three-way conflict" }]);
  assert.deepEqual(rows(f.db, "SELECT DISTINCT paperclip_issue_id FROM candidates"), [{ paperclip_issue_id: "review" }]);
  yield* save(f.db, [late]);
  yield* select(ctrl, other, when, policy, false);
  yield* select(ctrl, other, when, policy, false);
  assert.lengthOf(writes, 2);
  assert.deepEqual(one(f.db, "SELECT disposition,paperclip_issue_id FROM candidates WHERE candidate_id=?", late.candidateId),
    { disposition: "pending", paperclip_issue_id: "late" });
})));
it("blocks a shared port on any protected observation or scope mismatch", () => testCase((f) => Effect.gen(function* () {
  const { members, base } = yield* setup(f);
  for (const changes of [{ securityReviewRequired: true }, { platformReviewRequired: true }, { issue: "prior" }, { severity: "P0" as const },
    { excludedPaths: ["excluded"] }, { hasMergeConflictHunks: true }, { isMergeCommit: true }, ...["apps/web/src/auth/session.ts",
      "apps/mobile/src/usage/Chart.ios.tsx", "apps/mobile/src/ios/Chart.tsx", "apps/web/src/shared.ts", ".github/ci.yml"].map((name) => ({ relevantPaths: [name] }))]) {
    assert.isString(classify([members[0]!, { ...members[1]!, ...changes }], policy));
  }
  assert.match(String(yield* prepare(base, [{ ...members[0]!, relevantPaths: ["apps/web/src/other.ts"] }])), /scope differs/);
})));
it("recovers an existing signed PR without writes and rejects movement or unsigned publication", () => testCase((f) => Effect.gen(function* () {
  const { base, source, port, pull } = yield* selected(f);
  const commit = { parents: [{ sha: base }], tree: { sha: port.tree }, verification: { verified: true }, message: `title\n\nUpstream: ${port.candidates[0]}` };
  f.respond = (args, input) => {
    assert.isUndefined(input);
    return output(args[3]!.includes("matching-refs") ? [{ ref: `refs/heads/${port.branch}`, object: { sha: source } }] :
      args.includes("--paginate") ? [[pull]] : commit);
  };
  const files = { additions: [], deletions: [] };
  assert.deepEqual(yield* publish({ ...port, head: null }, files), { head: source, pull });
  assert.match((yield* Effect.flip(publish({ ...port, head: "a".repeat(40) }, files))).message, /moved/);
  commit.verification.verified = false;
  assert.match((yield* Effect.flip(publish(port, files))).message, /signed port/);
})));
it("requires signed maintainer lineage and reclassifies the corrected tree", () => testCase((f) => Effect.gen(function* () {
  const { base, port, fixed, source, correction } = yield* selected(f);
  f.db.exec("UPDATE candidates SET paperclip_issue_id='review'");
  f.respond = () => output(correction);
  const verify = (head: string) => correctedTree(port, base, head, pending(f.db, port), policy, "review");
  assert.equal(yield* verify(fixed), yield* oid("rev-parse", `${fixed}^{tree}`));
  assert.isNull(yield* verify(yield* makeCommit(f.dir, "extra", [source], true)));
  correction.commit.verification.verified = false;
  assert.isNull(yield* verify(fixed));
  correction.commit.verification.verified = true;
  correction.committer.login = "other";
  assert.isNull(yield* verify(fixed));
  correction.committer.login = "caniko";
  correction.parents.push({ sha: "another-fork" });
  assert.isNull(yield* verify(fixed));
})));
it("holds a changed head before review, excludes late IDs and frees the active slot", () => testCase((f) => Effect.gen(function* () {
  const { port, ctrl, writes, fixed, source, pull, base, late } = yield* selected(f);
  yield* save(f.db, [late]);
  pull.head.ref = "different";
  assert.match((yield* Effect.flip(advance(ctrl, port, base, policy, false))).message, /identity changed/);
  assert.isEmpty(writes);
  pull.head.ref = port.branch;
  yield* advance(ctrl, port, base, policy, false);
  assert.deepEqual(one(f.db, "SELECT state,head,pr FROM integration_ports"), { state: "held", head: source, pr: 19 });
  assert.deepEqual(rows(f.db, "SELECT * FROM integration_requests"), [{ request_key: `correction:${source}`, issue: "review" }]);
  const body = writes[0] as { description: string; executionPolicy: { stages: { type: string }[] } };
  assert.deepEqual(body.description.split("\n").slice(0, 5), [`${url}/pull/19 @ ${fixed}`, ...port.candidates, ""]);
  assert.equal(body.executionPolicy.stages[0]!.type, "approval");
  assert.isNull(pending(f.db, port).late[0]!.issue);
  assert.isFalse(yield* reconcile(ctrl, base, policy));
  const other = yield* makeCommit(f.dir, "other", [base]);
  yield* save(f.db, [candidate(other)]);
  yield* git("update-ref", "refs/canicode-watch/upstream/main", other);
  yield* select(ctrl, base, when, policy, false);
  assert.deepEqual(rows(f.db, "SELECT source FROM integration_ports WHERE state='active'"), [{ source: other }]);
  assert.equal(pending(f.db, port).late[0]!.issue, "late");
})));
it("recovers a lost corrected merge independently of late fork linkage, without ignoring late policy", () => testCase((f) => Effect.gen(function* () {
  const { db } = f;
  const { ctrl, port, source, fixed, base, pull, late, correction, writes } = yield* selected(f);
  const merged = yield* makeCommit(f.dir, "fixed", [base, fixed]);
  const tree = yield* oid("rev-parse", `${fixed}^{tree}`);
  db.prepare("INSERT INTO integration_requests VALUES (?, 'original')").run(`review:${source}`);
  yield* advance(ctrl, port, base, policy, false);
  assert.deepEqual(one(db, "SELECT state,head FROM integration_ports"), { state: "held", head: source });
  assert.deepEqual(rows(db, "SELECT DISTINCT paperclip_issue_id FROM candidates"), [{ paperclip_issue_id: "review" }]);
  yield* git("update-ref", `refs/remotes/origin/${port.branch}`, fixed);
  const handoff = writes[0] as { description: string; executionPolicy: { stages: { type: string }[] } };
  assert.deepEqual(handoff.description.split("\n").slice(0, 5), [`${url}/pull/19 @ ${fixed}`, ...port.candidates, ""]);
  assert.equal(handoff.executionPolicy.stages[0]!.type, "approval");
  assert.deepEqual(one(db, "SELECT issue FROM integration_requests WHERE request_key=?", `review:${source}`), { issue: "original" });
  const issue = approval(handoff.description);
  const lead = { agentId: "lead", runId: "run", environment: { id: "env" }, status: "succeeded" };
  const comment = { authorAgentId: "lead", createdByRunId: "run", body: `Approved: ${source}` };
  const lease = { heartbeatRunId: "run", issueId: "review", status: "released", metadata: { stopVerified: true } };
  const responses: Record<string, unknown> = { review: issue, "live-runs": [], runs: [lead], leases: [lease], "comments?order=desc&limit=100": [comment] };
  ctrl.api = board((p) => responses[p.split("/").at(-1)!]);
  const forge: Record<string, unknown> = {
    [`${root}/pulls/19`]: pull, [`${root}/commits/${fixed}`]: correction,
    [`${root}/git/commits/${merged}`]: { parents: [{ sha: base }, { sha: fixed }], tree: { sha: tree } },
    [`${root}/branches/main`]: { commit: { sha: base } }, [`${root}/issues/19/comments`]: [[receipt(fixed)]],
    [`${root}/pulls/19/comments`]: [[]], [`${root}/commits/${fixed}/check-runs?filter=latest&per_page=100`]: { total_count: checks.length, check_runs: green(fixed) },
  };
  f.respond = (args) => output(forge[args[3]!]);
  let submissions = 0;
  f.merge = (args) => {
    assert.equal(args[args.indexOf("--expected-head") + 1], fixed);
    submissions++;
    return failure("lost merge reply");
  };
  assert.isFalse(yield* reconcile(ctrl, base, policy));
  comment.body = `Approved: ${fixed}`;
  lease.metadata.stopVerified = false;
  assert.isFalse(yield* reconcile(ctrl, base, policy));
  lease.metadata.stopVerified = true;
  responses["live-runs"] = [lead];
  assert.isFalse(yield* reconcile(ctrl, base, policy));
  responses["live-runs"] = [];
  for (const fields of [{ securityReviewRequired: true }, { platformReviewRequired: true }, { excludedPaths: [path] }, { relevantPaths: ["apps/server/src/other.ts"] }]) {
    yield* save(db, [{ ...late, ...fields }]);
    assert.isFalse(yield* reconcile(ctrl, base, policy));
  }
  yield* save(db, [late]);
  assert.match((yield* Effect.flip(reconcile(ctrl, base, policy))).message, /lost merge reply/);
  Object.assign(pull, { merged: true, merged_at: when, merge_commit_sha: merged });
  yield* git("update-ref", "refs/remotes/origin/main", merged);
  db.prepare("INSERT INTO integration_requests VALUES (?, 'hold')").run(`hold:${source}:${base}`);
  db.prepare("UPDATE candidates SET paperclip_issue_id=CASE WHEN candidate_id=? THEN 'separate' ELSE 'hold' END").run(late.candidateId);
  responses.hold = { status: "in_progress" };
  assert.isFalse(yield* reconcile(ctrl, merged, policy));
  responses.hold = { status: "cancelled" };
  assert.isTrue(yield* reconcile(ctrl, merged, policy));
  assert.isFalse(yield* reconcile(ctrl, merged, policy));
  assert.equal(submissions, 1);
  assert.deepEqual(one(db, "SELECT state,base,head,tree,merged FROM integration_ports"), { state: "merged", base, head: fixed, tree, merged });
  assert.deepEqual(rows(db, "SELECT candidate_id FROM candidates WHERE canicode_merge_sha=? AND disposition='accepted'", merged), port.candidates.map((candidate_id) => ({ candidate_id })));
  assert.deepEqual(one(db, "SELECT disposition,paperclip_issue_id,canicode_merge_sha FROM candidates WHERE candidate_id=?", late.candidateId),
    { disposition: "pending", paperclip_issue_id: "separate", canicode_merge_sha: null });
  assert.deepEqual(one(db, "SELECT issue FROM integration_requests WHERE request_key=?", `review:${fixed}`), { issue: "review" });
})));
it("requires main ancestry, commits receipts atomically, and checks an unlinked late fork separately", () => testCase((f) => Effect.gen(function* () {
  const { ctrl, port, late, pull, writes } = yield* selected(f);
  const merged = yield* makeCommit(f.dir, "changed", [port.base, port.head]);
  pull.head.sha = port.head;
  Object.assign(pull, { merged: true, merged_at: when, merge_commit_sha: merged });
  f.respond = () => output({ parents: [{ sha: port.base }, { sha: port.head }], tree: { sha: port.tree } });
  yield* git("update-ref", "refs/remotes/origin/main", port.base);
  yield* Effect.flip(record(f.db, port, pull));
  yield* git("update-ref", "refs/remotes/origin/main", merged);
  yield* Effect.flip(record(f.db, { ...port, candidates: [...port.candidates, "stale"] }, pull));
  assert.lengthOf(pending(f.db, port).members, 3);
  yield* record(f.db, port, pull);
  assert.deepEqual(rows(f.db, "SELECT DISTINCT disposition,canicode_merge_sha FROM candidates"), [{ disposition: "accepted", canicode_merge_sha: merged }]);
  yield* save(f.db, [late]);
  yield* select(ctrl, merged, when, policy, false);
  assert.deepEqual(one(f.db, "SELECT disposition,canicode_merge_sha,decision_detail FROM candidates WHERE candidate_id=?", late.candidateId),
    { disposition: "accepted", canicode_merge_sha: merged, decision_detail: `${url}/pull/19` });
  assert.isEmpty(writes);
})));
it("runs the isolated review on the three-day UTC cadence across New Year", () => testCase((f) => Effect.gen(function* () {
  const payloads: string[] = [];
  const state = { title: "Canicode upstream review", project: { name: "canicode", executionWorkspacePolicy: { enabled: true, defaultMode: "isolated_workspace" } },
    status: "active", assignee: { name: "Engineering lead" }, triggers: [{ kind: "schedule", enabled: false }] };
  f.respond = (args) => {
    if (args[1] === "get") return output(state);
    if (args[0] === "instance") return output({ enableIsolatedWorkspaces: true });
    payloads.push(JSON.parse(args[4]!).idempotencyKey);
    return output({ status: "issue_created" });
  };
  for (const day of ["2026-12-11", "2026-12-29", "2026-12-31", "2027-01-01"]) yield* review(Date.parse(day), "routine", "paperclip");
  assert.deepEqual(payloads, ["canicode-upstream:2026-12-29", "canicode-upstream:2027-01-01"]);
  state.triggers[0]!.enabled = true;
  assert.match((yield* Effect.flip(review(Date.parse("2027-01-01"), "routine", "paperclip"))).message, /policy/);
})));
it("requires successful CI and completed Codex without P0/P1 for this exact head", () => testCase(() => Effect.gen(function* () {
  const items = green("new");
  assert.equal(yield* checksStatus(items, "new", false), "passed");
  assert.equal(yield* checksStatus(items, "old", false), "waiting");
  for (const conclusion of ["skipped", "cancelled", "failure"]) assert.equal(yield* checksStatus([...items, { ...items[0]!, conclusion }], "new", false), "failed");
  assert.equal(codexStatus([receipt("new")], [], "old"), "missing");
  assert.equal(codexStatus([receipt("new")], [], "new"), "passed");
  assert.equal(codexStatus([receipt("new")], [{ user: bot, body: "P1 Badge", commit_id: "new" }], "new"), "findings");
})));
it("only retries unassigned capacity cancellations, never treating a rerun as success", () => testCase((f) => Effect.gen(function* () {
  const job = { ...green("head")[0]!, conclusion: "cancelled", run_id: 12, run_attempt: 1, steps: [], runner_name: "" };
  for (const [status, attempt, current, steps, result, calls] of [
    ["completed", 1, 1, [], "waiting", 1], ["queued", 1, 1, [], "waiting", 0], ["completed", 1, 2, [], "waiting", 0],
    ["completed", 1, 1, ["Build"], "failed", 0], ["completed", 3, 3, [], "failed", 0],
  ] as const) {
    let submits = 0;
    f.respond = (args) => {
      if (args.includes("POST")) submits++;
      if (args[3]!.endsWith("annotations")) return output([{ message: "not acquired by Runner of type hosted" }]);
      return output(args[3]!.includes("/runs/") ? { head_sha: "head", status, run_attempt: current } : { ...job, run_attempt: attempt, steps });
    };
    assert.equal(yield* checksStatus([job], "head", true), result);
    assert.equal(submits, calls);
  }
})));
it("keeps recovery and retries in flight; requires the lead's completed stage and exact comment", () => testCase((f) => Effect.gen(function* () {
  const { ctrl } = yield* setup(f);
  const issue = approval("approved");
  const blocked = { ...issue, status: "blocked" };
  assert.isTrue(inFlight({ ...blocked, activeRecoveryAction: {} }));
  assert.isTrue(inFlight({ ...blocked, scheduledRetry: {} }));
  assert.isFalse(inFlight(blocked));
  const replies = [{ authorAgentId: "lead", body: "Approved: head" }];
  assert.isTrue(approved(ctrl, issue, replies, "head"));
  assert.isFalse(approved(ctrl, issue, replies, "moved"));
  assert.isFalse(approved(ctrl, { ...issue, executionRunId: "running" }, replies, "head"));
  assert.isFalse(approved(ctrl, { ...issue, executionState: { ...issue.executionState, completedStageIds: [] } }, replies, "head"));
  assert.isFalse(approved(ctrl, issue, [{ authorAgentId: "engineer", body: "Approved: head" }], "head"));
})));

import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import policyFile from "../../docs/internals/upstream-watch.json" with { type: "json" };
import type { WatchConfig } from "../upstream-watch.ts";
import { board, candidate, output, paperclip, save, testCase, when } from "./fixtures.ts";
import { checks, checksStatus, codexStatus, type Pull, url } from "./forge.ts";
import { advance, approved, type Controller, inFlight, integrate, settle } from "./integrate.ts";
import { one, rows } from "./ledger.ts";
import { deliver, intakes, type Cycle } from "./paperclip.ts";
import { git, oid } from "./ports.ts";
import { review } from "./review.ts";
import { repo, root } from "./runtime.ts";

const policy = policyFile as WatchConfig;
function approval(description: string) {
  return {
    id: "review",
    identifier: "SOF-review",
    description,
    updatedAt: when,
    projectId: "project",
    status: "done",
    executionPolicy: {
      stages: [{ id: "lead", type: "approval", participants: [{ agentId: "lead" }] }],
    },
    executionState: {
      status: "completed",
      lastDecisionOutcome: "approved",
      lastDecisionId: "decision",
      completedStageIds: ["lead"],
    },
  };
}
const green = (head: string) =>
  checks.map((name, id) => ({
    name,
    id,
    head_sha: head,
    status: "completed",
    conclusion: "success",
    app: { id: 15368 },
    html_url: url,
  }));
const bot = { login: "chatgpt-codex-connector[bot]" };
const receipt = (head: string) => ({
  user: bot,
  body: `<!-- codex-review-state:v1 ${JSON.stringify({ code_review: { status: "completed", commit_sha: head } })} -->`,
});

it("requires all routing identities before starting integration", () =>
  testCase((f) =>
    Effect.gen(function* () {
      const api = board(() => {
        throw new Error("unexpected API access");
      });
      const error = yield* Effect.flip(integrate(f.db, api, f.dir, true));
      assert.match(error.message, /missing Canicode review routing/);
    }),
  ));
it("requires both head-specific clearances, superseding stale intake on a changed diff", () =>
  testCase(({ db }) =>
    Effect.gen(function* () {
      const { api, issues } = paperclip();
      const head = "b".repeat(40);
      const old = "a".repeat(40);
      const required = { SEC: ["auth/a", "auth/b"], CAN: ["flake.nix"] };
      assert.isFalse(yield* intakes(db, api, 19, old, required));
      assert.isFalse(yield* intakes(db, api, 19, old, required));
      assert.lengthOf(issues, 2);
      issues[0]!.status = "done";
      assert.isFalse(yield* intakes(db, api, 19, old, required));
      assert.isFalse(yield* intakes(db, api, 19, head, { ...required, CAN: [] }));
      assert.deepEqual(
        issues.map((i) => i.status),
        ["done", "cancelled", "todo"],
      );
      assert.equal(issues[2]!.idempotencyKey, `intake:19:${head}`);
      issues[2]!.status = "done";
      assert.isTrue(yield* intakes(db, api, 19, head, { ...required, CAN: [] }));
      assert.deepEqual(
        rows(db, "SELECT company FROM pr_intakes WHERE state='superseded' ORDER BY company"),
        [{ company: "CAN" }, { company: "SEC" }],
      );
    }),
  ));

it("publishes a single signed cycle and settles only its frozen ranges after every gate passes", () =>
  testCase((f) =>
    Effect.gen(function* () {
      const { db, fs, dir } = f;
      const { api, issues, replies, leases } = paperclip();
      const ctrl: Controller = { db, api, lead: "lead", engineer: "engineer", project: "project" };
      yield* git("init", "--quiet", "-b", "main");
      for (const file of [
        ".github/workflows/canicode-guardrails.yml",
        ".github/workflows/nix-builds.yaml",
        "nix/checks.nix",
      ]) {
        yield* fs.makeDirectory(`${dir}/${file.slice(0, file.lastIndexOf("/"))}`, {
          recursive: true,
        });
        yield* fs.copyFile(`${import.meta.dirname}/../../${file}`, `${dir}/${file}`);
      }
      const commit = Effect.fn("Test.commit")(function* (...parents: string[]) {
        yield* git("add", "--all", ".github", "nix", "packages");
        const tree = yield* oid("write-tree");
        return yield* oid(
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=fixture@example.invalid",
          "commit-tree",
          tree,
          ...parents.flatMap((p) => ["-p", p]),
          "-m",
          "Consolidated branch",
        );
      });
      yield* fs.makeDirectory(`${dir}/packages/contracts`, { recursive: true });
      const base = yield* commit();
      yield* fs.writeFileString(`${dir}/packages/contracts/rpc.ts`, "change");
      yield* fs.writeFileString(`${dir}/nix/platform.nix`, "change");
      const head = yield* commit(base);
      const merged = yield* commit(base, head);
      const tree = yield* oid("rev-parse", `${head}^{tree}`);
      const first = candidate();
      const second = candidate("b".repeat(40), "zt-hky/k-code");
      yield* save(db, [first, second]);
      db.prepare("UPDATE fork_cursors SET observed_tip=?").run(head);
      yield* deliver(db, Effect.succeed(api), dir);
      const cycle = one<Cycle>(db, "SELECT * FROM cycle_runs")!;
      Object.assign(issues[0]!, approval("review"), { id: cycle.issue });
      yield* save(db, [candidate("c".repeat(40))]);
      db.prepare("UPDATE fork_cursors SET observed_tip=?").run(merged);
      db.prepare(
        "UPDATE fork_candidates SET disposition='deferred:needs-t3-v0.1.17' WHERE sha=?",
      ).run(second.sha);
      yield* git("update-ref", `refs/remotes/origin/${cycle.branch}`, head);
      const pull: Pull = {
        number: 19,
        head: { repo: { full_name: repo }, ref: cycle.branch, sha: head },
        base: { repo: { full_name: repo }, ref: "main", sha: base },
        user: { login: "caniko" },
        state: "open",
        draft: false,
        merged: false,
        merged_at: null,
        merge_commit_sha: "",
        created_at: when,
      };
      let published = 0;
      let merges = 0;
      let verified = false;
      let comments = [receipt(head)];
      const runs = green(head);
      let main = base;
      f.respond = (args, input) => {
        if (args.includes("ls-remote"))
          return output(Buffer.from(`${head}\trefs/heads/${cycle.branch}\n`));
        const path = args[3]!;
        if (path === `${root}/git/commits/${head}`) return output({ verification: { verified } });
        if (path.includes("/pulls?")) return output([published ? [pull] : []]);
        if (path === `${root}/pulls`) {
          assert.equal(JSON.parse(input!).head, cycle.branch);
          published++;
          return output(pull);
        }
        if (path === `${root}/pulls/19`) return output(pull);
        if (path === `${root}/branches/main`) return output({ commit: { sha: main } });
        if (path.endsWith("issues/19/comments")) return output(input ? {} : [comments]);
        if (path.endsWith("pulls/19/comments")) return output([[]]);
        if (path.includes("/check-runs?"))
          return output({ total_count: runs.length, check_runs: runs });
        if (path === `${root}/git/commits/${merged}`)
          return output({ parents: [{ sha: base }, { sha: head }], tree: { sha: tree } });
        return Effect.die(path);
      };
      f.merge = (args) => {
        assert.equal(args[args.indexOf("--expected-head") + 1], head);
        merges++;
        Object.assign(pull, { merged: true, merged_at: when, merge_commit_sha: merged });
        return output("");
      };
      const step = () => advance(ctrl, cycle, base, policy);
      yield* step();
      assert.equal(published, 0);
      const lead = {
        authorAgentId: "lead",
        createdByRunId: "review-run",
        body: `Approved: ${head}`,
      };
      const lease = {
        heartbeatRunId: "review-run",
        issueId: cycle.issue!,
        status: "released",
        metadata: { stopVerified: true },
      };
      leases.push(lease);
      replies.push({ authorAgentId: "engineer", body: `Ready: ${cycle.branch} ${head}` }, lead);
      assert.match((yield* Effect.flip(step())).message, /unsigned/);
      verified = true;
      yield* step();
      assert.deepEqual(
        issues.slice(1).map((i) => i.projectId),
        ["Security", "Platform"],
      );
      issues[1]!.status = "done";
      yield* step();
      issues[2]!.status = "done";
      lead.body = `Approved: ${base}`;
      yield* step();
      lead.body = `Approved: ${head}`;
      runs[1]!.conclusion = "failure";
      yield* step();
      runs[1]!.conclusion = "success";
      comments = [receipt(base)];
      yield* step();
      comments = [receipt(head)];
      runs[0]!.conclusion = "skipped";
      yield* step();
      assert.equal(merges, 0);
      assert.isEmpty(rows(db, "SELECT * FROM range_receipts"));
      runs[0]!.conclusion = "success";
      runs.at(-1)!.conclusion = "failure";
      yield* step();
      assert.equal(merges, 0);
      runs.at(-1)!.conclusion = "success";
      lease.metadata.stopVerified = false;
      yield* step();
      assert.equal(merges, 0);
      lease.metadata.stopVerified = true;
      main = "d".repeat(40);
      assert.match((yield* Effect.flip(step())).message, /main moved/);
      assert.equal(merges, 0);
      main = base;
      yield* git("update-ref", "refs/remotes/origin/main", merged);
      yield* step();
      assert.equal(merges, 1);
      assert.equal(published, 1);
      assert.deepEqual(
        rows(db, "SELECT repo,cursor_after,canicode_merge_sha FROM range_receipts ORDER BY repo"),
        [first, second].map((c) => ({
          repo: c.repo,
          cursor_after: head,
          canicode_merge_sha: merged,
        })),
      );
      assert.deepEqual(rows(db, "SELECT cursor FROM fork_cursors WHERE stage<3"), [
        { cursor: head },
        { cursor: head },
      ]);
      assert.deepEqual(rows(db, "SELECT disposition FROM fork_candidates ORDER BY rowid"), [
        { disposition: "merged" },
        { disposition: "deferred:needs-t3-v0.1.17" },
        { disposition: "pending" },
      ]);
      yield* Effect.flip(
        settle(db, cycle, { head, branch: cycle.branch, base, pr: 19 }, merged, []),
      );
      assert.lengthOf(rows(db, "SELECT * FROM range_receipts"), 2);
    }),
  ));
it("attests workspace isolation without running a separate periodic ticket routine", () =>
  testCase((f) =>
    Effect.gen(function* () {
      const state = {
        title: "Canicode upstream review",
        project: {
          name: "canicode",
          executionWorkspacePolicy: { enabled: true, defaultMode: "isolated_workspace" },
        },
        status: "active",
        assignee: { name: "Engineering lead" },
        triggers: [{ kind: "schedule", enabled: false }],
      };
      f.respond = (args) => {
        if (args[1] === "get") return output(state);
        if (args[0] === "instance") return output({ enableIsolatedWorkspaces: true });
        return Effect.die("unexpected routine execution");
      };
      yield* review("routine", "paperclip");
      state.triggers[0]!.enabled = true;
      assert.match((yield* Effect.flip(review("routine", "paperclip"))).message, /policy/);
    }),
  ));
it("requires successful CI and completed Codex without P0/P1 for this exact head", () =>
  testCase(() =>
    Effect.gen(function* () {
      const items = green("new");
      assert.equal(yield* checksStatus(items, "new", false), "passed");
      assert.equal(yield* checksStatus(items, "old", false), "waiting");
      for (const conclusion of ["skipped", "cancelled", "failure"])
        assert.equal(
          yield* checksStatus([...items, { ...items[0]!, conclusion }], "new", false),
          "failed",
        );
      assert.equal(codexStatus([receipt("new")], [], "old"), "missing");
      assert.equal(codexStatus([receipt("new")], [], "new"), "passed");
      assert.equal(
        codexStatus([receipt("new")], [{ user: bot, body: "P1 Badge", commit_id: "new" }], "new"),
        "findings",
      );
    }),
  ));
it("only retries unassigned capacity cancellations, never treating a rerun as success", () =>
  testCase((f) =>
    Effect.gen(function* () {
      const job = {
        ...green("head")[0]!,
        conclusion: "cancelled",
        run_id: 12,
        run_attempt: 1,
        steps: [],
        runner_name: "",
      };
      for (const [status, attempt, current, steps, result, calls] of [
        ["completed", 1, 1, [], "waiting", 1],
        ["queued", 1, 1, [], "waiting", 0],
        ["completed", 1, 2, [], "waiting", 0],
        ["completed", 1, 1, ["Build"], "failed", 0],
        ["completed", 3, 3, [], "failed", 0],
      ] as const) {
        let submits = 0;
        f.respond = (args) => {
          if (args.includes("POST")) submits++;
          if (args[3]!.endsWith("annotations"))
            return output([{ message: "not acquired by Runner of type hosted" }]);
          return output(
            args[3]!.includes("/runs/")
              ? { head_sha: "head", status, run_attempt: current }
              : { ...job, run_attempt: attempt, steps },
          );
        };
        assert.equal(yield* checksStatus([job], "head", true), result);
        assert.equal(submits, calls);
      }
    }),
  ));
it("keeps recovery and retries in flight; requires the lead's completed stage and exact comment", () =>
  testCase((f) =>
    Effect.sync(() => {
      const ctrl = {
        db: f.db,
        api: board(() => null),
        project: "project",
        lead: "lead",
        engineer: "engineer",
      };
      const issue = approval("approved");
      const blocked = { ...issue, status: "blocked" };
      assert.isTrue(inFlight({ ...blocked, activeRecoveryAction: {} }));
      assert.isTrue(inFlight({ ...blocked, scheduledRetry: {} }));
      assert.isFalse(inFlight(blocked));
      const replies = [{ authorAgentId: "lead", body: "Approved: head" }];
      assert.isTrue(approved(ctrl, issue, replies, "head"));
      assert.isFalse(approved(ctrl, issue, replies, "moved"));
      assert.isFalse(approved(ctrl, { ...issue, executionRunId: "running" }, replies, "head"));
      assert.isFalse(
        approved(
          ctrl,
          { ...issue, executionState: { ...issue.executionState, completedStageIds: [] } },
          replies,
          "head",
        ),
      );
      assert.isFalse(
        approved(ctrl, issue, [{ authorAgentId: "engineer", body: "Approved: head" }], "head"),
      );
    }),
  ));

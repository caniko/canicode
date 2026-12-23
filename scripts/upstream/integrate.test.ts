// @effect-diagnostics nodeBuiltinImport:off -- Exercise real linked worktrees and ephemeral GPG signing.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { assert, it } from "@effect/vitest";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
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
      const leadOwned = {
        id: "review",
        updatedAt: when,
        projectId: "project",
        assigneeAgentId: "lead",
        status: "done",
      };
      assert.isTrue(approved(ctrl, leadOwned, replies, "head"));
      assert.isFalse(
        approved(ctrl, { ...leadOwned, assigneeAgentId: "engineer" }, replies, "head"),
      );
    }),
  ));

it("packages and signs tested edits from an isolated linked worktree without mutating canonical checkout", () =>
  testCase((f) =>
    Effect.gen(function* () {
      const { db, fs, dir } = f;
      const gpgHome = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "canicode-gpg-"));
      const worktreeRoot = NodePath.join(dir, "worktrees");
      const wtPath = NodePath.join(worktreeRoot, "paperclip-SOF-test");
      const escapeWt = NodePath.join(dir, "outside-wt");
      try {
        NodeFS.chmodSync(gpgHome, 0o700);
        NodeFS.mkdirSync(worktreeRoot, { recursive: true });
        const gpgEnv = { ...process.env, GNUPGHOME: gpgHome };
        const gen = NodeChildProcess.spawnSync(
          "gpg",
          [
            "--batch",
            "--passphrase",
            "",
            "--quick-generate-key",
            "Fixture Agent <fixture@example.invalid>",
            "default",
            "default",
            "never",
          ],
          { env: gpgEnv, encoding: "utf8" },
        );
        assert.equal(gen.status, 0, gen.stderr);
        const fprList = NodeChildProcess.execFileSync(
          "gpg",
          ["--list-secret-keys", "--with-colons"],
          { env: gpgEnv, encoding: "utf8" },
        );
        const signingKey = fprList
          .split("\n")
          .find((line) => line.startsWith("fpr:"))
          ?.split(":")[9];
        assert.match(signingKey ?? "", /^[A-F0-9]{40}$/i);

        const { api, issues, replies } = paperclip();
        const ctrl: Controller = {
          db,
          api,
          lead: "lead",
          engineer: "engineer",
          project: "project",
        };
        yield* git("init", "--quiet", "-b", "main");
        yield* fs.makeDirectory(`${dir}/packages/contracts`, { recursive: true });
        yield* fs.writeFileString(`${dir}/packages/contracts/rpc.ts`, "base\n");
        yield* git("add", "--all");
        const baseTree = yield* oid("write-tree");
        const base = yield* oid(
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=fixture@example.invalid",
          "commit-tree",
          baseTree,
          "-m",
          "Base",
        );
        yield* git("update-ref", "refs/heads/main", base);
        yield* git("worktree", "add", "--detach", wtPath, base);
        yield* git("worktree", "add", "--detach", escapeWt, base);
        yield* fs.writeFileString(`${wtPath}/packages/contracts/rpc.ts`, "updated in sandbox\n");
        yield* fs.writeFileString(`${escapeWt}/packages/contracts/rpc.ts`, "outside\n");

        const first = candidate();
        yield* save(db, [first]);
        db.prepare("UPDATE fork_cursors SET observed_tip=?").run(base);
        yield* deliver(db, Effect.succeed(api), dir);
        const cycle = one<Cycle>(db, "SELECT * FROM cycle_runs")!;
        assert.equal(issues[0]!.assigneeAgentId, "lead");
        assert.isUndefined(issues[0]!.executionPolicy);

        let hostedHead: string | undefined;
        let pushes = 0;
        let published = 0;
        const makePull = (head: string): Pull => ({
          number: 42,
          head: { repo: { full_name: repo }, ref: cycle.branch, sha: head },
          base: { repo: { full_name: repo }, ref: "main", sha: base },
          user: { login: "caniko" },
          state: "open",
          draft: false,
          merged: false,
          merged_at: null,
          merge_commit_sha: "",
          created_at: when,
        });
        f.respond = (args, input) => {
          if (args.includes("ls-remote")) {
            return output(
              Buffer.from(hostedHead ? `${hostedHead}\trefs/heads/${cycle.branch}\n` : ""),
            );
          }
          if (args.includes("push")) {
            const refspec = args.at(-1)!;
            const [pushedHead] = refspec.split(":");
            assert.isFalse(args.includes("--force"));
            hostedHead = pushedHead;
            pushes++;
            NodeChildProcess.execFileSync(
              "git",
              ["update-ref", `refs/remotes/origin/${cycle.branch}`, pushedHead!],
              { cwd: dir },
            );
            return output("");
          }
          const path = args[3]!;
          if (path === `${root}/git/commits/${hostedHead}`)
            return output({ verification: { verified: true } });
          if (path.includes("/pulls?"))
            return output([published && hostedHead ? [makePull(hostedHead)] : []]);
          if (path === `${root}/pulls`) {
            assert.equal(JSON.parse(input!).head, cycle.branch);
            published++;
            return output(makePull(hostedHead!));
          }
          if (path === `${root}/pulls/42`) return output(makePull(hostedHead!));
          if (path.endsWith("issues/42/comments")) return output(input ? {} : [[]]);
          if (path.endsWith("pulls/42/comments")) return output([[]]);
          if (path.includes("/check-runs?")) return output({ total_count: 0, check_runs: [] });
          return Effect.die(path);
        };

        const pathEnv = yield* Config.String("PATH");
        const runAdvance = () =>
          advance(ctrl, one<Cycle>(db, "SELECT * FROM cycle_runs")!, base, policy).pipe(
            Effect.provide(
              ConfigProvider.layer(
                ConfigProvider.fromEnvRecord({
                  PATH: pathEnv,
                  CANICODE_CHECKOUT: dir,
                  CANICODE_WORKTREE_ROOT: worktreeRoot,
                  CANICODE_AGENT_GNUPGHOME: gpgHome,
                  CANICODE_AGENT_SIGNING_KEY: signingKey!,
                  CANICODE_SIGNING_NAME: "Fixture Agent",
                  CANICODE_SIGNING_EMAIL: "fixture@example.invalid",
                }),
              ),
            ),
          );

        // Never accept Ready-Worktree from software-junior (ctrl.engineer).
        replies.unshift({
          authorAgentId: "engineer",
          body: `Ready-Worktree: ${cycle.branch} ${base} ${wtPath}`,
        });
        yield* runAdvance();
        assert.equal(pushes, 0);
        assert.equal(published, 0);

        replies.unshift({
          authorAgentId: "lead",
          body: `Ready-Worktree: ${cycle.branch} ${base} ${escapeWt}`,
        });
        assert.match((yield* Effect.flip(runAdvance())).message, /outside the isolated worktree/);

        // Reject worktree push when an executionPolicy approval stage has not been approved by lead.
        issues[0]!.executionPolicy = approval("review").executionPolicy;
        issues[0]!.executionState = {
          status: "pending",
          lastDecisionOutcome: null,
          lastDecisionId: null,
          completedStageIds: [],
        };
        replies.unshift({
          authorAgentId: "lead",
          body: `Ready-Worktree: ${cycle.branch} ${base} ${wtPath}`,
        });
        assert.match((yield* Effect.flip(runAdvance())).message, /lead authorization/);
        assert.equal(pushes, 0);
        delete issues[0]!.executionPolicy;
        delete issues[0]!.executionState;

        // Reject worktree push when issue is not assigned to lead without an approved policy.
        issues[0]!.assigneeAgentId = "engineer";
        assert.match((yield* Effect.flip(runAdvance())).message, /lead authorization/);
        assert.equal(pushes, 0);
        issues[0]!.assigneeAgentId = "lead";

        // Wait while lead's turn is still in flight.
        issues[0]!.executionRunId = "run-lead-1";
        yield* runAdvance();
        assert.equal(pushes, 0);
        delete issues[0]!.executionRunId;

        // Reject workflow and guardrail changes before signing or pushing.
        yield* fs.makeDirectory(`${wtPath}/.github/workflows`, { recursive: true });
        yield* fs.writeFileString(
          `${wtPath}/.github/workflows/evil.yml`,
          "on: [push]\npermissions: write-all\n",
        );
        assert.match((yield* Effect.flip(runAdvance())).message, /GitHub workflows/);
        assert.equal(pushes, 0);
        NodeFS.rmSync(`${wtPath}/.github`, { recursive: true, force: true });

        yield* fs.makeDirectory(`${wtPath}/nix`, { recursive: true });
        yield* fs.writeFileString(`${wtPath}/nix/checks.nix`, "{}\n");
        assert.match((yield* Effect.flip(runAdvance())).message, /pinned guardrail/);
        assert.equal(pushes, 0);
        NodeFS.rmSync(`${wtPath}/nix`, { recursive: true, force: true });

        yield* fs.makeDirectory(`${wtPath}/apps/mobile-nitro/src`, { recursive: true });
        yield* fs.writeFileString(`${wtPath}/apps/mobile-nitro/src/App.tsx`, "excluded\n");
        assert.match((yield* Effect.flip(runAdvance())).message, /excluded files/);
        assert.equal(pushes, 0);
        NodeFS.rmSync(`${wtPath}/apps`, { recursive: true, force: true });

        yield* runAdvance();
        const firstHead = hostedHead!;
        assert.match(firstHead, /^[a-f0-9]{40}$/);
        assert.equal(pushes, 1);
        assert.equal(published, 1);
        assert.isTrue(
          replies.some((r) => r.body.includes(`Custody published: ${cycle.branch} ${firstHead}`)),
        );
        assert.equal(NodeFS.readFileSync(`${dir}/packages/contracts/rpc.ts`, "utf8"), "base\n");

        // Simulate missed custody notification: retry posts it even when job.head === head.
        const noticeIndex = replies.findIndex((r) =>
          r.body.includes(`Custody published: ${cycle.branch} ${firstHead}`),
        );
        assert.isAtLeast(noticeIndex, 0);
        replies.splice(noticeIndex, 1);
        yield* runAdvance();
        assert.equal(hostedHead, firstHead);
        assert.equal(pushes, 1);
        assert.isTrue(
          replies.some((r) => r.body.includes(`Custody published: ${cycle.branch} ${firstHead}`)),
        );

        // Replace tracked file with directory of the same path and ensure custody packages it cleanly.
        NodeFS.rmSync(`${wtPath}/packages/contracts/rpc.ts`);
        yield* fs.makeDirectory(`${wtPath}/packages/contracts/rpc.ts`, { recursive: true });
        yield* fs.writeFileString(`${wtPath}/packages/contracts/rpc.ts/index.ts`, "dir module\n");
        yield* runAdvance();
        const secondHead = hostedHead!;
        assert.notEqual(secondHead, firstHead);
        assert.equal(pushes, 2);
        assert.equal(
          NodeChildProcess.execFileSync("git", ["rev-parse", `${secondHead}^`], {
            cwd: dir,
            encoding: "utf8",
          }).trim(),
          firstHead,
        );

        // Verify attached worktree on target branch keeps HEAD === base and incorporates advanced origin/main.
        const attachedWt = NodePath.join(worktreeRoot, "paperclip-SOF-attached");
        yield* fs.writeFileString(`${dir}/packages/contracts/other.ts`, "main advanced\n");
        yield* git("add", "--all");
        const advancedTree = yield* oid("write-tree");
        const advancedBase = yield* oid(
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=fixture@example.invalid",
          "commit-tree",
          advancedTree,
          "-p",
          base,
          "-m",
          "Advance main",
        );
        yield* git("update-ref", "refs/heads/main", advancedBase);
        yield* git("worktree", "add", "-b", cycle.branch, attachedWt, advancedBase);
        yield* fs.writeFileString(`${attachedWt}/packages/contracts/rpc.ts`, "rebased edit\n");
        const runAdvanced = () =>
          advance(ctrl, one<Cycle>(db, "SELECT * FROM cycle_runs")!, advancedBase, policy).pipe(
            Effect.provide(
              ConfigProvider.layer(
                ConfigProvider.fromEnvRecord({
                  PATH: pathEnv,
                  CANICODE_CHECKOUT: dir,
                  CANICODE_WORKTREE_ROOT: worktreeRoot,
                  CANICODE_AGENT_GNUPGHOME: gpgHome,
                  CANICODE_AGENT_SIGNING_KEY: signingKey!,
                  CANICODE_SIGNING_NAME: "Fixture Agent",
                  CANICODE_SIGNING_EMAIL: "fixture@example.invalid",
                }),
              ),
            ),
          );
        replies.unshift({
          authorAgentId: "lead",
          body: `Ready-Worktree: ${cycle.branch} ${advancedBase} ${attachedWt}`,
        });
        const origRespond = f.respond;
        f.respond = (args, input) => {
          if (args[3] === `${root}/pulls/42` || args[3]?.includes("/pulls?")) {
            const currentPull = makePull(hostedHead!);
            currentPull.base.sha = advancedBase;
            return output(args[3]!.includes("/pulls?") ? [[currentPull]] : currentPull);
          }
          return origRespond(args, input);
        };
        yield* runAdvanced();
        const thirdHead = hostedHead!;
        assert.equal(pushes, 3);
        assert.equal(
          NodeChildProcess.execFileSync("git", ["-C", attachedWt, "rev-parse", "HEAD"], {
            encoding: "utf8",
          }).trim(),
          advancedBase,
        );
        assert.deepEqual(
          NodeChildProcess.execFileSync("git", ["show", "-s", "--format=%P", thirdHead], {
            cwd: dir,
            encoding: "utf8",
          })
            .trim()
            .split(" "),
          [secondHead, advancedBase],
        );
        yield* runAdvanced();
        assert.equal(hostedHead, thirdHead);
        assert.equal(pushes, 3);

        // Linked CANICODE_CHECKOUT (where .git is a pointer file) still validates sibling linked handoff worktrees.
        const linkedCustody = NodePath.join(dir, "linked-custody");
        yield* git("worktree", "add", "--detach", linkedCustody, advancedBase);
        yield* advance(
          ctrl,
          one<Cycle>(db, "SELECT * FROM cycle_runs")!,
          advancedBase,
          policy,
        ).pipe(
          Effect.provide(
            ConfigProvider.layer(
              ConfigProvider.fromEnvRecord({
                PATH: pathEnv,
                CANICODE_CHECKOUT: linkedCustody,
                CANICODE_WORKTREE_ROOT: worktreeRoot,
                CANICODE_AGENT_GNUPGHOME: gpgHome,
                CANICODE_AGENT_SIGNING_KEY: signingKey!,
                CANICODE_SIGNING_NAME: "Fixture Agent",
                CANICODE_SIGNING_EMAIL: "fixture@example.invalid",
              }),
            ),
          ),
        );
        assert.equal(hostedHead, thirdHead);
        assert.equal(pushes, 3);
      } finally {
        NodeFS.rmSync(gpgHome, { recursive: true, force: true });
      }
    }),
  ));

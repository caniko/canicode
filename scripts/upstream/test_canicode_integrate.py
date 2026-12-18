import base64
import json
import sqlite3
import subprocess
import unittest
from contextlib import chdir, closing
from datetime import UTC, datetime
from tempfile import TemporaryDirectory
from unittest.mock import Mock, patch

import canicode_integrate as ports
from test_canicode_upstream_watch import UPSTREAM, WHEN, candidate, watch

PATH = "apps/server/src/adapter.ts"
POLICY = {
    "policyVersion": 7, "hunkExclusions": [{"pathGlobs": [], "sharedFileGlobs": ["**/shared.ts"]}],
    "classificationRules": {"securityMandatoryPathGlobs": ["**/auth/**"],
                            "platformCoordinationPathGlobs": ["nix/**"], "p0PathRules": ["**/Omp*"]},
    "repositories": {repo: {"watchedBranchPatterns": ["main"]} for repo in ports.SOURCES},
}


def setUpModule():
    unittest.enterModuleContext(patch.multiple(
        ports, ROUTINE="routine", PROJECT="project", LEAD="lead", ENGINEER="engineer"))


class PortTest(unittest.TestCase):
    def setUp(self):
        self.enterContext(chdir(self.enterContext(TemporaryDirectory())))
        ports.git("init", "--quiet", "--bare")
        self.db = self.enterContext(closing(sqlite3.connect(":memory:")))
        self.db.executescript(watch.SCHEMA + ports.SCHEMA)
        self.api = Mock()
        self.api.identities.return_value = ("/issues", ports.PROJECT, ports.LEAD)
        self.controller = ports.Controller(self.db, self.api, False)
        self.base = self.commit("initial")
        self.source = self.commit("changed", self.base)
        self.rows = [candidate("commit", self.source, repo=repo, relevantPaths=[PATH], issue=None)
                     for repo in (UPSTREAM, "MiaAI-Lab/m3code", "shuv1337/s2code")]
        for row in self.rows:
            watch.insert_candidate(self.db, row, WHEN)
            ports.git("update-ref", f"refs/canicode-watch/{ports.SOURCES[row['repo']]}/main", self.source)
        self.db.commit()

    def test_incomplete_routing_cannot_start_integration(self):
        with patch.object(ports, "ENGINEER", None), self.assertRaisesRegex(ports.Stop, "missing"):
            ports.Controller(self.db, self.api, False)

    def commit(self, text, *parents):
        def store(kind, data):
            return subprocess.check_output(["git", "hash-object", "-w", "-t", kind, "--stdin"],
                                           input=data).decode().strip()

        obj = store("blob", text.encode())
        mode = "100644"
        for part in reversed(PATH.split("/")):
            obj = store("tree", f"{mode} {part}\0".encode() + bytes.fromhex(obj))
            mode = "40000"
        links = "".join(f"parent {sha}\n" for sha in parents)
        identity = "fixture <fixture@example.invalid> 1700000000 +0000"
        return store("commit", f"tree {obj}\n{links}author {identity}\ncommitter {identity}\n\n{text}\n".encode())

    def test_snapshot_and_cross_fork_port(self):
        self.assertEqual(list(ports.queue(self.db, "2026-11-30", self.base, POLICY)), [])
        rows, = ports.queue(self.db, WHEN, self.base, POLICY)
        self.assertCountEqual([row["repo"] for row in rows], [r["repo"] for r in self.rows])
        self.assertIsNone(ports.classify(rows, POLICY))
        tree, files = ports.prepare(self.base, rows)
        self.assertEqual(tree, ports.oid("rev-parse", self.source + "^{tree}"))
        self.assertEqual(base64.b64decode(files["additions"][0]["contents"]), b"changed")
        self.assertEqual(list(ports.queue(self.db, WHEN, self.source, POLICY)), [])
        self.assertEqual(self.db.execute("SELECT DISTINCT disposition FROM candidates").fetchall(), [("pending",)])

    def test_conflict_handoff_not_published_or_duplicated(self):
        base = self.commit("incompatible", self.base)
        self.api.request.return_value = ({"id": "issue", "identifier": "SOF-test"}, {})
        self.controller.select(base, WHEN, POLICY)
        self.controller.select(base, WHEN, POLICY)
        self.api.request.assert_called_once()
        self.assertEqual(self.db.execute("SELECT state,detail FROM integration_ports").fetchall(),
                         [("held", "three-way conflict")])
        self.assertEqual(self.db.execute("SELECT DISTINCT paperclip_issue_id FROM candidates").fetchall(),
                         [("issue",)])
        late = candidate("commit", self.source, repo="zt-hky/k-code", relevantPaths=[PATH])
        watch.insert_candidate(self.db, late, WHEN)
        self.api.request.return_value = ({"id": "late", "identifier": "SOF-late"}, {})
        self.controller.select(base, WHEN, POLICY)
        self.controller.select(base, WHEN, POLICY)
        self.assertEqual(self.api.request.call_count, 2)
        self.assertEqual(self.db.execute("SELECT disposition,paperclip_issue_id FROM candidates WHERE candidate_id=?",
                                         (late["candidateId"],)).fetchone(), ("pending", "late"))

    def test_protected_or_mixed_evidence_on_one_fork_holds_whole_patch(self):
        for fields in ({"securityReviewRequired": True}, {"platformReviewRequired": True}, {"issue": "prior"},
                       {"severity": "P0"}, {"excludedPaths": ["excluded"]}, {"hasMergeConflictHunks": True},
                       {"isMergeCommit": True}, {"relevantPaths": ["apps/web/src/auth/session.ts"]},
                       {"relevantPaths": ["apps/mobile/src/usage/Chart.ios.tsx"]},
                       {"relevantPaths": ["apps/mobile/src/ios/Chart.tsx"]},
                       {"relevantPaths": ["apps/web/src/shared.ts"]}, {"relevantPaths": [".github/ci.yml"]}):
            with self.subTest(fields=fields):
                self.assertIsNotNone(ports.classify([self.rows[0], self.rows[1] | fields], POLICY))
        tree, _ = ports.prepare(self.base, [self.rows[0] | {"relevantPaths": ["apps/web/src/other.ts"]}])
        self.assertIsNone(tree)

    def test_published_pr_recovers_without_a_second_write_and_rejects_movement(self):
        tree, files = ports.prepare(self.base, self.rows)
        source = self.rows[0]["candidateId"]
        port = {"branch": "auto/port", "base": self.base, "source": self.source, "head": None,
                "tree": tree, "candidates": [source]}
        commit = {"parents": [{"sha": self.base}], "tree": {"sha": tree}, "verification": {"verified": True},
                  "message": f"title\n\nUpstream: {source}"}
        refs = [{"ref": "refs/heads/auto/port", "object": {"sha": self.source}}]
        with patch.object(ports, "github", side_effect=[refs, commit, [{"number": 19}]]) as forge:
            self.assertEqual(ports.publish(port, files), (self.source, {"number": 19}))
            self.assertTrue(all(len(call.args) == 1 for call in forge.call_args_list))
        with patch.object(ports, "github", return_value=refs), self.assertRaises(ports.Stop):
            ports.publish(port | {"head": "a" * 40}, files)
        with self.assertRaises(ports.Stop):
            ports.verify_commit(commit | {"verification": {"verified": False}}, self.base, tree, source)

    def test_corrected_port_requires_signed_lineage_and_current_scope(self):
        fixed = self.commit("fixed", self.source)
        rows = [r | {"issue": "review"} for r in self.rows]
        port = {"head": self.source, "candidates": [r["candidateId"] for r in rows]}
        commit = {"author": {"login": "caniko"}, "parents": [{"sha": self.source}],
                  "committer": {"login": "web-flow"},
                  "commit": {"verification": {"verified": True}}}

        def verify():
            return ports.corrected_tree(port, self.base, fixed, rows, POLICY, "review")

        with patch.object(ports, "github", return_value=commit):
            self.assertEqual(verify(), ports.oid("rev-parse", fixed + "^{tree}"))
            with patch.object(ports, "changes", return_value={"additions": [
                    {"path": PATH}, {"path": "apps/server/src/auth/login.ts"}]}):
                self.assertIsNone(verify())
            commit["commit"]["verification"]["verified"] = False
            self.assertIsNone(verify())
            commit["commit"]["verification"]["verified"] = True
            commit["committer"]["login"] = "other"
            self.assertIsNone(verify())
            commit["committer"]["login"] = "caniko"
            commit["parents"] = [{"sha": self.source}, {"sha": "another-fork"}]
            self.assertIsNone(verify())

    def test_correction_before_review_frees_active_slot_without_accepting_the_new_head(self):
        self.controller.select(self.base, WHEN, POLICY)
        branch, ids = self.db.execute("SELECT branch,candidates FROM integration_ports").fetchone()
        port = {"branch": branch, "source": self.source, "base": self.base, "head": self.source,
                "pr": 19, "candidates": json.loads(ids)}
        self.db.execute("UPDATE integration_ports SET head=?,pr=19", (self.source,))
        head = self.commit("fixed", self.source)
        repo = {"full_name": ports.REPO}
        pr = {"number": 19, "head": {"repo": repo, "ref": "different", "sha": head},
              "base": {"repo": repo, "ref": "main", "sha": self.base}, "user": {"login": "caniko"}}
        self.api.request.return_value = ({"id": "review", "identifier": "SOF-review"}, {})
        with patch.object(ports, "github", return_value=pr):
            with self.assertRaisesRegex(ports.Stop, "PR identity changed"):
                self.controller.advance(port, self.base, POLICY)
            self.api.request.assert_not_called()
            pr["head"]["ref"] = branch
            self.controller.advance(port, self.base, POLICY)
        self.assertEqual(self.db.execute("SELECT state,head,pr FROM integration_ports").fetchone(),
                         ("held", self.source, 19))
        self.assertEqual(self.db.execute("SELECT * FROM integration_requests").fetchall(),
                         [("review:" + self.source, "review")])
        request = self.api.request.call_args.args[1]
        self.assertEqual(request["description"].splitlines()[:4], [f"{ports.URL}/pull/19 @ {head}", *json.loads(ids)])
        self.assertEqual(request["executionPolicy"]["stages"][-1]["type"], "approval")
        self.api.request.return_value = ({"status": "in_progress"}, {})
        self.assertFalse(self.controller.reconcile(self.base, POLICY))
        other = self.commit("other change", self.base)
        watch.insert_candidate(self.db, candidate("commit", other, repo=UPSTREAM, relevantPaths=[PATH]), WHEN)
        ports.git("update-ref", "refs/canicode-watch/upstream/main", other)
        self.controller.select(self.base, WHEN, POLICY)
        self.assertEqual(self.db.execute("SELECT source FROM integration_ports WHERE state='active'").fetchall(),
                         [(other,)])

    def test_corrected_hold_resumes_same_review_and_recovers_lost_merge_reply(self):
        self.controller.select(self.base, WHEN, POLICY)
        head = self.commit("fixed", self.source)
        merge = self.commit("fixed", self.base, head)
        tree = ports.oid("rev-parse", head + "^{tree}")
        branch, ids = self.db.execute("SELECT branch,candidates FROM integration_ports").fetchone()
        self.db.execute("UPDATE integration_ports SET head=?,pr=19", (self.source,))
        self.db.execute("INSERT INTO integration_requests VALUES (?, 'review')", ("review:" + self.source,))
        port = {"branch": branch, "source": self.source, "base": self.base, "head": self.source,
                "pr": 19, "candidates": json.loads(ids)}
        repo = {"full_name": ports.REPO}
        pr = {"number": 19, "head": {"repo": repo, "ref": branch, "sha": head},
              "base": {"repo": repo, "ref": "main", "sha": self.base}, "user": {"login": "caniko"},
              "state": "open", "draft": False, "merged_at": None}
        with patch.object(ports, "github", return_value=pr):
            self.controller.advance(port, self.base, POLICY)
        self.assertEqual(self.db.execute("SELECT state,head FROM integration_ports").fetchone(), ("held", self.source))
        self.assertEqual(self.db.execute("SELECT DISTINCT paperclip_issue_id FROM candidates").fetchall(),
                         [("review",)])
        self.assertEqual(self.db.execute("SELECT count(*) FROM integration_requests").fetchone(), (1,))
        ports.git("update-ref", "refs/remotes/origin/" + branch, head)
        description = "\n".join([f"{ports.URL}/pull/19 @ {head}", *json.loads(ids), self.base])
        stage = {"id": "lead", "type": "approval", "participants": [{"agentId": ports.LEAD}]}
        issue = {"description": description, "updatedAt": WHEN, "projectId": ports.PROJECT, "status": "done",
                 "executionPolicy": {"stages": [stage]}, "executionState": {"status": "completed",
                 "lastDecisionOutcome": "approved", "lastDecisionId": "decision", "completedStageIds": ["lead"]}}
        lead = {"agentId": ports.LEAD, "runId": "run", "environment": {"id": "env"}, "status": "succeeded"}
        approval = {"authorAgentId": ports.LEAD, "createdByRunId": "run", "body": "Approved: " + self.source}
        lease = {"heartbeatRunId": "run", "issueId": "review", "status": "released", "metadata": {"stopVerified": True}}
        responses = {"review": issue, "live-runs": [], "runs": [lead]}
        self.api.request.side_effect = lambda path: (responses[path.split("/")[-1]], {})
        self.api.list.side_effect = lambda path: ([lease if path.endswith("/leases") else approval], {})
        receipt = {"parents": [{"sha": self.base}, {"sha": head}], "tree": {"sha": tree}}
        commit = {"author": {"login": "caniko"}, "committer": {"login": "web-flow"},
                  "parents": [{"sha": self.source}], "commit": {"verification": {"verified": True}}}
        forge = {f"{ports.ROOT}/pulls/19": pr, f"{ports.ROOT}/commits/{head}": commit,
                 f"{ports.ROOT}/git/commits/{merge}": receipt}
        with patch.object(ports, "github", side_effect=forge.__getitem__), patch.object(ports, "fetch"), \
                patch.object(ports, "hosted_gates", return_value=("passed", "passed")), \
                patch.object(self.controller, "merge", side_effect=TimeoutError) as submit:
            self.assertFalse(self.controller.reconcile(self.base, POLICY))
            approval["body"] = "Approved: " + head
            lease["metadata"]["stopVerified"] = False
            self.assertFalse(self.controller.reconcile(self.base, POLICY))
            lease["metadata"]["stopVerified"] = True
            responses["live-runs"] = [lead]
            self.assertFalse(self.controller.reconcile(self.base, POLICY))
            responses["live-runs"] = []
            with self.assertRaises(TimeoutError):
                self.controller.reconcile(self.base, POLICY)
            self.assertEqual(submit.call_args.args[0]["head"], head)
            pr.update(merged=True, merged_at=WHEN, merge_commit_sha=merge)
            ports.git("update-ref", "refs/remotes/origin/main", merge)
            # A legacy handoff must finish before the receipt can be reconciled.
            self.db.execute("INSERT INTO integration_requests VALUES (?, 'hold')",
                            (f"hold:{self.source}:{self.base}",))
            self.db.execute("UPDATE candidates SET paperclip_issue_id='hold'")
            self.db.commit()
            responses["hold"] = {"status": "in_progress"}
            self.assertFalse(self.controller.reconcile(merge, POLICY))
            responses["hold"] = {"status": "cancelled"}
            self.assertTrue(self.controller.reconcile(merge, POLICY))
            self.assertFalse(self.controller.reconcile(merge, POLICY))
            submit.assert_called_once()
        self.assertEqual(self.db.execute("SELECT state,base,head,tree,merged FROM integration_ports").fetchone(),
                         ("merged", self.base, head, tree, merge))
        self.assertEqual(self.db.execute("SELECT DISTINCT disposition,canicode_merge_sha FROM candidates").fetchall(),
                         [("accepted", merge)])
        self.assertEqual(self.db.execute("SELECT issue FROM integration_requests WHERE request_key=?",
                                         ("review:" + head,)).fetchone(), ("review",))

    def test_merge_receipt_is_atomic_and_requires_main_ancestry(self):
        self.controller.select(self.base, WHEN, POLICY)
        head = self.commit("changed", self.base)
        merge = self.commit("changed", self.base, head)
        tree = ports.oid("rev-parse", head + "^{tree}")
        receipt = {"parents": [{"sha": self.base}, {"sha": head}], "tree": {"sha": tree}}
        pr = {"merged": True, "merged_at": WHEN, "merge_commit_sha": merge}
        port = {"base": self.base, "head": head, "source": self.source, "pr": 19, "tree": tree,
                "candidates": [r["candidateId"] for r in self.rows]}
        ports.git("update-ref", "refs/remotes/origin/main", self.base)
        with patch.object(ports, "github", return_value=receipt), patch.object(ports, "fetch"):
            with self.assertRaises(subprocess.CalledProcessError):
                self.controller.record(port, pr)
            ports.git("update-ref", "refs/remotes/origin/main", merge)
            with self.assertRaises(ports.Stop):
                self.controller.record(port | {"candidates": [*port["candidates"], "stale"]}, pr)
            self.assertEqual(self.db.execute("SELECT count(*) FROM candidates WHERE disposition='pending'").fetchone()[0], 3)
            self.controller.record(port, pr)
            self.assertEqual(self.db.execute("SELECT DISTINCT disposition,canicode_merge_sha FROM candidates").fetchall(),
                             [("accepted", merge)])
        late = candidate("commit", self.source, repo="zt-hky/k-code", relevantPaths=[PATH])
        watch.insert_candidate(self.db, late, WHEN)
        self.controller.select(merge, WHEN, POLICY)
        self.assertEqual(self.db.execute("""SELECT disposition,canicode_merge_sha,decision_detail
            FROM candidates WHERE candidate_id=?""", (late["candidateId"],)).fetchone(),
                         ("accepted", merge, f"{ports.URL}/pull/19"))
        self.api.request.assert_not_called()


class GateTest(unittest.TestCase):
    def test_three_days_across_new_year(self):
        self.assertEqual([ports.cycle_number(datetime(2027, 1, 1, hour, tzinfo=UTC)) for hour in (6, 7)], [5, 6])

    def test_ci_and_codex_require_exact_head(self):
        checks = [{"head_sha": "new", "app": {"id": 15368}, "status": "completed", "conclusion": "success",
                   "name": name} for name in ports.CHECKS | ports.FORMATTING]
        self.assertEqual(ports.checks_status(checks, "new"), "passed")
        self.assertEqual(ports.checks_status(checks, "old"), "waiting")
        for result in ("skipped", "cancelled", "failure"):
            self.assertEqual(ports.checks_status([*checks, checks[0] | {"conclusion": result}], "new"), "failed")
        state = json.dumps({"code_review": {"commit_sha": "new", "status": "completed"}})
        comments = [{"user": {"login": ports.BOT}, "body": f"<!-- codex-review-state:v1 {state} -->"}]
        self.assertEqual(ports.codex_status(comments, [], "old"), "missing")
        self.assertEqual(ports.codex_status(comments, [], "new"), "passed")
        finding = {"user": {"login": ports.BOT}, "body": "P1 Badge", "commit_id": "new"}
        self.assertEqual(ports.codex_status(comments, [finding], "new"), "findings")

    def test_capacity_retry_never_counts_as_success_or_replays_a_running_job(self):
        job = {"id": 10, "run_id": 12, "head_sha": "head", "conclusion": "cancelled",
               "steps": [], "runner_name": "", "run_attempt": 1}
        check = job | {"name": "guardrails", "app": {"id": 15368}}
        notes = [{"message": "The job was not acquired by Runner of type hosted even after multiple attempts"}]
        run = {"head_sha": "head", "status": "completed", "run_attempt": 1}
        for attempt, current, expected, calls in (
                (job, run, "waiting", 1),
                (job, run | {"status": "queued"}, "waiting", 0),
                (job, run | {"run_attempt": 2}, "waiting", 0),
                (job | {"steps": [{"name": "Build"}]}, run, "failed", 0),
                (job | {"run_attempt": 3}, run | {"run_attempt": 3}, "failed", 0)):
            with self.subTest(current=current), patch.object(ports, "github", side_effect=[attempt, notes, current]), \
                    patch.object(subprocess, "run") as submit:
                self.assertEqual(ports.checks_status([check], "head", retry_capacity=True), expected)
                self.assertEqual(submit.call_count, calls)

    def test_setup_failure_preserves_existing_review_until_recovery_finishes(self):
        blocked = {"status": "blocked", "executionRunId": None}
        self.assertTrue(ports.review_in_flight(blocked | {"activeRecoveryAction": {"status": "active"}}))
        self.assertTrue(ports.review_in_flight(blocked | {"scheduledRetry": {"attempt": 1}}))
        self.assertFalse(ports.review_in_flight(blocked))

    def test_lead_approval_requires_both_stage_and_exact_comment(self):
        stage = {"id": "lead", "type": "approval", "participants": [{"agentId": ports.LEAD}]}
        state = {"status": "completed", "lastDecisionOutcome": "approved", "lastDecisionId": "decision",
                 "completedStageIds": ["lead"]}
        issue = {"projectId": ports.PROJECT, "status": "done", "executionPolicy": {"stages": [stage]},
                 "executionState": state}
        comments = [{"authorAgentId": ports.LEAD, "body": "Approved: head"}]
        self.assertTrue(ports.approved(issue, comments, "head"))
        self.assertFalse(ports.approved(issue, comments, "moved"))
        self.assertFalse(ports.approved(issue | {"executionRunId": "running"}, comments, "head"))
        self.assertFalse(ports.approved(issue | {"executionState": {}}, comments, "head"))
        self.assertFalse(ports.approved(issue, [comments[0] | {"authorAgentId": ports.ENGINEER}], "head"))

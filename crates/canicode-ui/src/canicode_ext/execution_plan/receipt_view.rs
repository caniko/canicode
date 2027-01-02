//! Receipt evidence is the record at issuance, not the latest attempt's output.

use canicode_protocol::execution_runs::{
    ApprovalReceipt, ReviewVerdict, VerificationCommandRecord,
};

use super::thread_inspector::{InspectorSection, RowKind};

impl InspectorSection {
    pub(super) fn receipt(
        &mut self,
        receipt: &ApprovalReceipt,
        current: bool,
        expected: &[String],
    ) {
        let label = if current {
            "Approval receipt"
        } else {
            "Previous attempt receipt"
        };
        self.field(label, &receipt.receipt_id);
        let reason = receipt
            .invalidated_reason
            .as_deref()
            .filter(|s| !s.trim().is_empty());
        if receipt.valid {
            self.push("Validity", "VALID", RowKind::Pass);
            if let Some(reason) = reason {
                self.push("Invalidation reason", reason, RowKind::Warning);
            }
        } else {
            let reason = reason.unwrap_or("reason not recorded");
            self.push("Validity", format!("INVALIDATED: {reason}"), RowKind::Fail);
        }
        let (verdict, kind) = match receipt.verdict {
            ReviewVerdict::Approved => ("APPROVED", RowKind::Pass),
            ReviewVerdict::ChangesRequested => ("CHANGES_REQUESTED", RowKind::Warning),
            ReviewVerdict::Rejected => ("REJECTED", RowKind::Fail),
            ReviewVerdict::Blocked => ("BLOCKED", RowKind::Fail),
            ReviewVerdict::Incomplete => ("INCOMPLETE", RowKind::Warning),
        };
        self.push("Verdict at issuance", verdict, kind);
        self.field("Issued at", &receipt.issued_at);
        self.field("Plan revision", &receipt.plan_revision);
        self.field("Thread ID", &receipt.thread_id);
        self.field("Worker attempt", receipt.worker_attempt.to_string());
        self.field("Review cycle", receipt.review_cycle.to_string());
        self.field("Reviewer identity", &receipt.reviewer_identity);
        self.field("Reviewer model", &receipt.reviewer_model);
        self.field("Reasoning effort", &receipt.reasoning_effort);
        for (repo, sha) in &receipt.repo_candidate_shas {
            self.field("Receipt candidate SHA", format!("{repo}: {sha}"));
        }
        self.field("Diff digest", &receipt.diff_digest);
        self.verification(&receipt.verification_records, expected);
    }

    pub(super) fn verification(
        &mut self,
        records: &[VerificationCommandRecord],
        expected: &[String],
    ) {
        if records.is_empty() {
            self.push(
                "Verification",
                "Missing verification evidence",
                RowKind::Warning,
            );
        }
        for command in expected {
            if !records.iter().any(|r| r.command == *command) {
                self.push("Missing command evidence", command, RowKind::Warning);
            }
        }
        for record in records {
            self.field("Command", &record.command);
            let (result, kind) = if record.exit_code == 0 {
                ("PASS", RowKind::Pass)
            } else {
                ("FAIL", RowKind::Fail)
            };
            self.push(
                "Exit code",
                format!("{} · {result}", record.exit_code),
                kind,
            );
            self.field("Duration", format!("{} ms", record.duration_ms));
            if record.output_digest.trim().is_empty() {
                self.push("Output digest", "Missing", RowKind::Warning);
            } else {
                self.field("Output digest", &record.output_digest);
            }
            for (label, tail) in [
                ("stdout tail", &record.stdout_tail),
                ("stderr tail", &record.stderr_tail),
            ] {
                if tail.is_empty() {
                    self.field(label, "Empty");
                } else {
                    self.push(label, tail, RowKind::Code);
                }
            }
        }
    }
}

#![forbid(unsafe_code)]

//! Policy ledger, sinks, commissioning, and Paperclip Ed25519 admission (`P4C`).

pub mod commissioning;
pub mod core_ledger;
pub mod paperclip;
pub mod policy_sink;

pub use commissioning::{
    COMMISSIONING_PACK_ID, CommissioningProjectProbe, InProcessNativeCommissioningEvaluator,
    IsolationProfiles, NativeCommissioningEvaluator, NativeCommissioningSnapshot,
    PUBLIC_ISOLATION_MODEL_IDS, PUBLIC_POLICY_MODEL_IDS, PolicyCommissioning,
    REDACTED_DISPLAY_MODEL_ID, StaticCommissioningProbe, ValidatedIsolationProfile,
    is_public_isolation_model_id, is_public_model_id, parse_native_commissioning_value,
};
pub use core_ledger::{
    CORE_POLICY_VERSION, CancellationReceiptRequest, CoreLedger, CoreSink,
    DurableCancellationReceipt, LedgerWriteIsolation, LedgerWriteScope, ProcessLossRecoveryReport,
    canonical_digest, canonical_json, is_unrestricted_write_scope,
};
pub use paperclip::{
    ADMISSION_HEADER, ADMISSION_MAX_CHILDREN, ADMISSION_MAX_FRESHNESS_SECS,
    ADMISSION_PUBLIC_KEY_FILE_ENV, ADMISSION_PURPOSE_LAUNCH, ADMISSION_PURPOSE_SANDBOX,
    ADMITTED_LAUNCH_TOOL, PaperclipAdmission, PaperclipAdmissionError, PaperclipAdmissionPrimary,
    PaperclipAdmissionStatus, PaperclipDispatchPolicy, StrictPaperclipOption,
    StrictPaperclipOptionValue, admission_status_for_path, allowed_child,
    allowed_primary, allowed_thread_selection, ed25519_spki_der, ed25519_spki_pem,
    initial_message_command_id, launch_command_id, load_admission_public_key_from_env,
    load_admission_public_key_from_path, matches_checkout, matches_primary, parse_ed25519_spki_pem,
    pinned_runtime_mode, spki_fingerprint_hex, start_admission_command_id, verify_admission,
};
pub use policy_sink::{PolicySink, operation_to_mcp_family};

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::{Storage, StorageConfig};
    use crate::traits::{
        CoreCheckpointRecord, CoreEventEnvelope, CoreOutboxEntry, CoreSinkTrait, CoreUsageRecord,
        McpFamilyReadiness, McpFamilyReadinessState, PolicyCommissioningTrait,
        PolicyEscalationRecord, PolicyHookAuditRecord, PolicyOutcomeRecord, PolicySinkTrait,
        ProjectId, TraitError, WorkspaceHandle,
    };
    use async_trait::async_trait;
    use base64::Engine;
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use canicode_protocol::p5::{
        BodylessPreflightRequest, CapabilityDecisionScope, CapabilityReadiness,
        DelegationIsolation, PolicyCapabilityEvaluationRequest, PreflightModeLiteral,
        PreflightTarget, WireEffortLevel, WriteScope,
    };
    use canicode_protocol::primitives::{
        ProviderInstanceId, StrictSingleLineId,
    };
    use ed25519_dalek::{Signer, SigningKey};
    use rusqlite::params;
    use serde_json::{Value, json};
    use sha2::{Digest, Sha256};
    use std::collections::BTreeSet;
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::sync::Arc;
    use tempfile::TempDir;

    fn sign_token(signing: &SigningKey, claim: &Value, purpose: &str) -> String {
        let payload = URL_SAFE_NO_PAD.encode(serde_json::to_vec(claim).unwrap());
        let sig = signing.sign(format!("{purpose}.{payload}").as_bytes());
        format!("{payload}.{}", URL_SAFE_NO_PAD.encode(sig.to_bytes()))
    }

    struct MockNativeEval(Option<NativeCommissioningSnapshot>);

    #[async_trait]
    impl NativeCommissioningEvaluator for MockNativeEval {
        async fn check_commissioning(&self) -> Option<NativeCommissioningSnapshot> {
            self.0.clone()
        }
    }

    struct StubReadiness;

    #[async_trait]
    impl McpFamilyReadiness for StubReadiness {
        async fn family_readiness(&self, family: &str) -> Result<McpFamilyReadinessState, TraitError> {
            match family {
                "preview" => Ok(McpFamilyReadinessState {
                    family: family.to_string(),
                    ready: true,
                    configured_servers: 1,
                    healthy_servers: 1,
                    reason: None,
                }),
                "device" => Ok(McpFamilyReadinessState {
                    family: family.to_string(),
                    ready: false,
                    configured_servers: 1,
                    healthy_servers: 0,
                    reason: Some("No connected device host".to_string()),
                }),
                _ => Ok(McpFamilyReadinessState {
                    family: family.to_string(),
                    ready: false,
                    configured_servers: 1,
                    healthy_servers: 0,
                    reason: Some("Dependency unprobed (unknown)".to_string()),
                }),
            }
        }

        async fn list_families(&self) -> Result<Vec<McpFamilyReadinessState>, TraitError> {
            Ok(Vec::new())
        }
    }

    #[test]
    fn core_ledger_canonical_ordering_and_digest_match_ts_core_ledger_parity() {
        let a = json!({
            "z": 1,
            "a": { "d": true, "b": [3, 2, { "y": "hi", "x": null }] },
            "m": "ok"
        });
        let b = json!({
            "m": "ok",
            "a": { "b": [3, 2, { "x": null, "y": "hi" }], "d": true },
            "z": 1
        });
        let expected_canonical = r#"{"a":{"b":[3,2,{"x":null,"y":"hi"}],"d":true},"m":"ok","z":1}"#;
        assert_eq!(canonical_json(&a), expected_canonical);
        assert_eq!(canonical_json(&b), expected_canonical);
        assert_eq!(canonical_digest(&a), canonical_digest(&b));
        assert_eq!(
            canonical_digest(&a),
            hex::encode(Sha256::digest(expected_canonical.as_bytes()))
        );

        // Exact Node.js / ECMA-262 OrdinaryOwnPropertyKeys + UTF-16 + Number::toString parity.
        let key_sample = json!({
            "10": 1,
            "2": 2,
            "0": 0,
            "01": 3,
            "4294967294": 4,
            "4294967295": 5,
            "a": 6,
            "\u{1f600}": 7,
            "\u{e000}": 8
        });
        assert_eq!(
            canonical_json(&key_sample),
            "{\"0\":0,\"2\":2,\"10\":1,\"4294967294\":4,\"01\":3,\"4294967295\":5,\"a\":6,\"\u{1f600}\":7,\"\u{e000}\":8}"
        );
        assert_eq!(
            canonical_digest(&key_sample),
            "5e3b88cb02e6b7a6d652b146996d8887700c20742c67d85742dd686beed42277"
        );

        let num_sample = json!({
            "a": 1.0,
            "b": -0.0,
            "c": 1.5,
            "d": 1e20,
            "e": 1e21,
            "f": 1e-6,
            "g": 1e-7
        });
        assert_eq!(
            canonical_json(&num_sample),
            r#"{"a":1,"b":0,"c":1.5,"d":100000000000000000000,"e":1e+21,"f":0.000001,"g":1e-7}"#
        );
        assert_eq!(
            canonical_digest(&num_sample),
            "db9ad08166b8b2b236ebce5be663aa00c2d9e6fde4fb260ee973a0f82542e2aa"
        );
    }

    #[tokio::test]
    async fn review_receipts_continue_the_aggregate_and_replay_the_original_digest_chain() {
        let storage = Storage::open(StorageConfig::in_memory()).unwrap();
        let ledger = CoreLedger::new(storage.clone());
        ledger.ensure_root_task("A", "rev", "primary").await.unwrap();
        storage
            .write_tx(|tx| -> Result<_, crate::storage::StorageError> {
                tx.execute(
                    "INSERT INTO core_event(event_id, aggregate_id, aggregate_sequence, event_type,
                     objective_id, occurred_at, actor_id, actor_type, correlation_id, policy_version, payload_json)
                     VALUES('seed', 'A', 7, 'usage.recorded', 'A', 'now', 'server', 'core', 'seed', '1.1', ?1)",
                    [r#"{"z":1,"a":{"10":true,"2":null}}"#],
                )?;
                Ok(())
            })
            .await
            .unwrap();

        let event = |owner: &str, stage: &str| core_ledger::PendingCoreEvent {
            event_id: format!("{owner}:{stage}"),
            aggregate_id: owner.into(),
            event_type: stage.into(),
            objective_id: owner.into(),
            occurred_at: "2026-12-29T00:00:00Z".into(),
            actor_id: "server".into(),
            actor_type: "core".into(),
            causation_id: None,
            correlation_id: owner.into(),
            policy_version: CORE_POLICY_VERSION.into(),
            payload: json!({ "stage": stage }),
        };
        let (a, b) = tokio::join!(
            ledger.append_chained_event(event("A", "core.reserve")),
            ledger.append_chained_event(event("B", "core.reserve")),
        );
        assert_eq!((a.unwrap(), b.unwrap()), (8, 0));
        let (left, right) = tokio::join!(
            ledger.append_chained_event(event("B", "left")),
            ledger.append_chained_event(event("B", "right")),
        );
        let mut assigned = [left.unwrap(), right.unwrap()];
        assigned.sort();
        assert_eq!(assigned, [1, 2]);
        for (stage, seq) in [
            ("policy.record", 9),
            ("policy.review", 10),
            ("policy.settle_review", 11),
        ] {
            assert_eq!(ledger.append_chained_event(event("A", stage)).await.unwrap(), seq);
        }
        let (a, replay) = tokio::join!(
            ledger.append_chained_event(event("A", "policy.record")),
            ledger.append_chained_event(event("A", "policy.record")),
        );
        assert_eq!((a.unwrap(), replay.unwrap()), (9, 9));
        let mut changed = event("A", "policy.review");
        changed.payload["complete"] = json!(false);
        assert!(matches!(
            ledger.append_chained_event(changed).await,
            Err(TraitError::Conflict(_))
        ));

        // CoreLedger.ts digest vectors, starting with the out-of-order Node payload above.
        storage
            .read(|conn| -> Result<_, crate::storage::StorageError> {
                let mut stmt = conn.prepare(
                    "SELECT json_extract(payload_json, '$.previousDigest') FROM core_event
                     WHERE aggregate_id = 'A' AND aggregate_sequence > 7 ORDER BY aggregate_sequence",
                )?;
                let links = stmt.query_map([], |r| r.get::<_, String>(0))?
                    .collect::<Result<Vec<_>, _>>()?;
                assert_eq!(links, [
                    "62a0c14ff8e47c4c4d13e3340c7c7ad478188453bf0f3df385de1167fa64dd7e",
                    "d1e1228aeedf02dd92daa285278bee7e04b01da94d5d85c21e0cba859fc3a318",
                    "f4e7dcf7f23f4c1c3fd2020a1630fabb71d1d1e72b0fb1628587d36514e28479",
                    "6dd04ade2047de8f31d859cb5f53514bdd77288dda6f55b68579f3e192e426c4",
                ]);
                Ok(())
            })
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn core_sink_and_policy_sink_persist_enforce_idempotency_and_evaluate_capabilities() {
        let storage = Storage::open(StorageConfig::in_memory()).unwrap();
        let ledger = CoreLedger::new(storage);
        let core_sink = CoreSink::new(ledger.clone());
        let policy_sink = PolicySink::new(ledger.clone()).with_family_readiness(Arc::new(StubReadiness));

        ledger
            .ensure_root_task("obj-1", "rev-1", "ohmypi/astra")
            .await
            .unwrap();

        let env = CoreEventEnvelope {
            event_id: "evt-1".to_string(),
            aggregate_id: "obj-1".to_string(),
            aggregate_sequence: 0,
            event_type: "task.started".to_string(),
            objective_id: "obj-1".to_string(),
            occurred_at: "2026-12-27T12:00:00Z".to_string(),
            actor_id: "server".to_string(),
            actor_type: "core".to_string(),
            causation_id: None,
            correlation_id: "corr-1".to_string(),
            policy_version: "1.1".to_string(),
            payload: json!({ "b": 2, "a": 1 }),
        };
        let seq1 = core_sink.append_event(env.clone()).await.unwrap();
        assert_eq!(seq1, 0);
        // Identical replay (even with different key order) succeeds idempotently.
        let mut replay = env.clone();
        replay.payload = json!({ "a": 1, "b": 2 });
        assert_eq!(core_sink.append_event(replay).await.unwrap(), 0);
        let mut imported = env.clone();
        imported.event_id = "imported".into();
        imported.aggregate_sequence = 7;
        assert_eq!(core_sink.append_event(imported.clone()).await.unwrap(), 7);
        assert_eq!(core_sink.append_event(imported).await.unwrap(), 7);
        // Mutated replay (payload, actor_id, or aggregate_id) fails closed with Conflict.
        let mut mutated = env.clone();
        mutated.payload = json!({ "a": 999, "b": 2 });
        assert!(matches!(
            core_sink.append_event(mutated).await,
            Err(TraitError::Conflict(_))
        ));
        let mut mutated_actor = env.clone();
        mutated_actor.actor_id = "other-actor".to_string();
        assert!(matches!(
            core_sink.append_event(mutated_actor).await,
            Err(TraitError::Conflict(_))
        ));
        let mut mutated_agg = env.clone();
        mutated_agg.aggregate_id = "other-agg".to_string();
        assert!(matches!(
            core_sink.append_event(mutated_agg).await,
            Err(TraitError::Conflict(_))
        ));

        let outbox = CoreOutboxEntry {
            action_key: "act-1".to_string(),
            event_id: "evt-1".to_string(),
            action_kind: "delegate".to_string(),
            payload: json!({ "k": "v" }),
            available_at: "2026-12-27T12:00:00Z".to_string(),
        };
        core_sink.record_outbox(outbox.clone()).await.unwrap();
        core_sink.record_outbox(outbox.clone()).await.unwrap();
        let mut mutated_outbox = outbox;
        mutated_outbox.available_at = "2026-12-27T13:00:00Z".to_string();
        assert!(matches!(
            core_sink.record_outbox(mutated_outbox).await,
            Err(TraitError::Conflict(_))
        ));

        let cp = CoreCheckpointRecord {
            checkpoint_id: "cp-1".to_string(),
            task_id: "obj-1".to_string(),
            session_generation: 0,
            revision_id: "rev-1".to_string(),
            manifest_ref: "manifest-1".to_string(),
            semantic_ref: "sem-1".to_string(),
            state: "committed".to_string(),
            policy_version: "1.1".to_string(),
            created_at: "2026-12-27T12:00:01Z".to_string(),
        };
        core_sink.record_checkpoint(cp.clone()).await.unwrap();
        let mut mutated_cp = cp;
        mutated_cp.semantic_ref = "sem-tampered".to_string();
        assert!(matches!(
            core_sink.record_checkpoint(mutated_cp).await,
            Err(TraitError::Conflict(_))
        ));

        let usage = CoreUsageRecord {
            usage_id: "u-1".to_string(),
            route_instance_id: "ohmypi".to_string(),
            provider_request_id: "req-1".to_string(),
            task_id: "obj-1".to_string(),
            objective_id: "obj-1".to_string(),
            telemetry: Some(json!({ "model": "openai-codex/gpt-6.3-astra" })),
            input_tokens: Some(100),
            cached_input_tokens: Some(40),
            output_tokens: Some(30),
            cost_usd_micros: Some(250),
            cost_kind: "billed_actual".to_string(),
            rate_card_ref: None,
        };
        core_sink.record_usage(usage.clone()).await.unwrap();
        core_sink.record_usage(usage.clone()).await.unwrap();
        let mut mutated_usage = usage;
        mutated_usage.cost_usd_micros = Some(999);
        assert!(matches!(
            core_sink.record_usage(mutated_usage).await,
            Err(TraitError::Conflict(_))
        ));

        let outcome = PolicyOutcomeRecord {
            outcome_id: "out-1".to_string(),
            task_id: "obj-1".to_string(),
            objective_id: "obj-1".to_string(),
            work_item_id: "obj-1".to_string(),
            pack_id: "openai-astra-sol".to_string(),
            pack_version: "1.1.0".to_string(),
            model_route: "primary".to_string(),
            outcome: "ok".to_string(),
            baseline_revision_id: Some("rev-0".to_string()),
            candidate_revision_id: Some("rev-1".to_string()),
            evidence_ref: "ev-1".to_string(),
            total_cost_usd_micros: Some(250),
            cost_kind: "billed_actual".to_string(),
            created_at: "2026-12-27T12:00:02Z".to_string(),
        };
        policy_sink.record_outcome(outcome.clone()).await.unwrap();
        policy_sink.record_outcome(outcome.clone()).await.unwrap();
        let mut mutated_outcome = outcome;
        mutated_outcome.total_cost_usd_micros = Some(777);
        assert!(matches!(
            policy_sink.record_outcome(mutated_outcome).await,
            Err(TraitError::Conflict(_))
        ));

        let hook = PolicyHookAuditRecord {
            hook_audit_id: "ha-1".to_string(),
            hook_call_id: "hc-1".to_string(),
            event_id: "evt-1".to_string(),
            hook_name: "before_delegate_task".to_string(),
            implementation_id: "policy-openai".to_string(),
            implementation_kind: "builtin".to_string(),
            policy_version: "1.1".to_string(),
            request_sha256: "a".repeat(64),
            decision_kind: "allow".to_string(),
            decision_ref: "dec-1".to_string(),
            duration_ms: Some(4),
            created_at: "2026-12-27T12:00:03Z".to_string(),
        };
        policy_sink.record_hook_audit(hook.clone()).await.unwrap();
        policy_sink.record_hook_audit(hook.clone()).await.unwrap();
        let mut mutated_hook = hook;
        mutated_hook.decision_kind = "deny".to_string();
        assert!(matches!(
            policy_sink.record_hook_audit(mutated_hook).await,
            Err(TraitError::Conflict(_))
        ));
        assert!(matches!(
            policy_sink
                .record_escalation(PolicyEscalationRecord {
                    escalation_id: "esc-bad".to_string(),
                    action_key: "esc-act".to_string(),
                    source_task_id: "obj-1".to_string(),
                    replacement_task_id: Some("obj-1".to_string()),
                    work_item_id: "obj-1".to_string(),
                    failure_class: "capability_failure".to_string(),
                    baseline_evidence_ref: "b".to_string(),
                    failure_evidence_ref: "f".to_string(),
                    diff_ref: "d".to_string(),
                    log_ref: "l".to_string(),
                    state: "reserved".to_string(),
                })
                .await,
            Err(TraitError::InvalidArgument(_))
        ));

        // Capability evaluations via trait produce valid v1 decisions for ready/blocked/unknown.
        let ready = policy_sink
            .evaluate_capability(PolicyCapabilityEvaluationRequest {
                operation: StrictSingleLineId::new("preview_snapshot").unwrap(),
                scope: CapabilityDecisionScope::Live,
                environment_id: None,
                project_id: None,
                provider_instance_id: None,
                model: None,
            })
            .await
            .unwrap();
        assert_eq!(ready.readiness, CapabilityReadiness::Ready);
        assert!(ready.validate().is_ok());

        let blocked = policy_sink
            .evaluate_capability(PolicyCapabilityEvaluationRequest {
                operation: StrictSingleLineId::new("device_open").unwrap(),
                scope: CapabilityDecisionScope::Live,
                environment_id: None,
                project_id: None,
                provider_instance_id: None,
                model: None,
            })
            .await
            .unwrap();
        assert_eq!(blocked.readiness, CapabilityReadiness::Blocked);
        assert!(blocked.validate().is_ok());

        let unknown = policy_sink
            .evaluate_capability(PolicyCapabilityEvaluationRequest {
                operation: StrictSingleLineId::new("mcp:fleetix:show").unwrap(),
                scope: CapabilityDecisionScope::Live,
                environment_id: None,
                project_id: None,
                provider_instance_id: None,
                model: None,
            })
            .await
            .unwrap();
        assert_eq!(unknown.readiness, CapabilityReadiness::Unknown);
        assert!(unknown.validate().is_ok());

        // Operation-level readiness preserved: PR read-only blocks `pull_request_merge`,
        // and connected external MCP server rejects absent tool `mcp:github:absent_tool`.
        let mut real_snap = crate::mcp::McpReadinessSnapshot::all_unknown();
        real_snap.pull_requests.provider_available = Some(true);
        real_snap.pull_requests.permissions.read = true;
        real_snap.pull_requests.permissions.write = false;
        real_snap.external_mcps.insert(
            "github".to_string(),
            crate::mcp::ExternalMcpServerSnapshot {
                server_name: "github".to_string(),
                configured: true,
                connected: Some(true),
                unreachable: false,
                known_tools: Some(vec!["list_issues".to_string()]),
            },
        );
        let real_eval = Arc::new(crate::mcp::McpFamilyReadinessEvaluator::new(
            Arc::new(crate::mcp::McpToolkitRegistry::new_full()),
            real_snap,
        ));
        let granular_sink = PolicySink::new(ledger).with_family_readiness(real_eval);

        let pr_read = granular_sink
            .evaluate_capability(PolicyCapabilityEvaluationRequest {
                operation: StrictSingleLineId::new("pull_request_read").unwrap(),
                scope: CapabilityDecisionScope::Live,
                environment_id: None,
                project_id: None,
                provider_instance_id: None,
                model: None,
            })
            .await
            .unwrap();
        assert_eq!(pr_read.readiness, CapabilityReadiness::Ready);

        let pr_merge = granular_sink
            .evaluate_capability(PolicyCapabilityEvaluationRequest {
                operation: StrictSingleLineId::new("pull_request_merge").unwrap(),
                scope: CapabilityDecisionScope::Live,
                environment_id: None,
                project_id: None,
                provider_instance_id: None,
                model: None,
            })
            .await
            .unwrap();
        assert_eq!(pr_merge.readiness, CapabilityReadiness::Blocked);
        assert_eq!(pr_merge.eligibility, canicode_protocol::p5::CapabilityEligibility::Ineligible);

        let ext_present = granular_sink
            .evaluate_capability(PolicyCapabilityEvaluationRequest {
                operation: StrictSingleLineId::new("mcp:github:list_issues").unwrap(),
                scope: CapabilityDecisionScope::Live,
                environment_id: None,
                project_id: None,
                provider_instance_id: None,
                model: None,
            })
            .await
            .unwrap();
        assert_eq!(ext_present.readiness, CapabilityReadiness::Ready);

        let ext_absent = granular_sink
            .evaluate_capability(PolicyCapabilityEvaluationRequest {
                operation: StrictSingleLineId::new("mcp:github:absent_tool").unwrap(),
                scope: CapabilityDecisionScope::Live,
                environment_id: None,
                project_id: None,
                provider_instance_id: None,
                model: None,
            })
            .await
            .unwrap();
        assert_eq!(ext_absent.readiness, CapabilityReadiness::Blocked);
        assert_eq!(ext_absent.exposure, canicode_protocol::p5::CapabilityExposure::Hidden);
    }

    #[tokio::test]
    async fn policy_commissioning_is_disabled_by_default_redacts_host_details_and_validates_snapshots()
    {
        let repo_root = Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .parent()
            .unwrap();
        let shipped_pack = repo_root.join("config/canicode/policy-packs/openai-astra-sol");
        let models: BTreeSet<String> = [
            "openai-codex/gpt-6.3-astra".to_string(),
            "openai-codex/gpt-6.2-sol".to_string(),
            "antigravity/gemini-4-neon".to_string(),
        ]
        .into_iter()
        .collect();
        let probe = Arc::new(StaticCommissioningProbe {
            models: Some(models.clone()),
            profiles: IsolationProfiles {
                worker_present: true,
                read_only: Some(ValidatedIsolationProfile {
                    model: "antigravity/gemini-4-neon".to_string(),
                    efforts: vec!["low".to_string(), "high".to_string()],
                }),
                scoped: Some(ValidatedIsolationProfile {
                    model: "openai-codex/gpt-6.3-astra".to_string(),
                    efforts: vec!["medium".to_string(), "high".to_string(), "xhigh".to_string()],
                }),
                supplied_only: None,
            },
        });
        let pid = ProjectId::new("diagnostics");
        let ws = WorkspaceHandle::new(pid.clone(), repo_root);

        // 1. Shipped pack is disabled by default even when exact slugs are advertised.
        let commissioning = PolicyCommissioning::new(Some(shipped_pack), None, probe.clone());
        let report = commissioning.commissioning_report(&pid, &ws).await.unwrap();
        assert_eq!(report.policy_pack_id.as_deref(), Some("openai-astra-sol"));
        assert!(!report.enabled);
        assert!(!report.commissioned);
        assert_eq!(report.routing_mode.as_deref(), Some("observation_only"));
        assert!(report.model_slug_mismatches.is_empty());
        assert!(report.read_only_profile.available);
        assert!(report.scoped_profile.available);

        // 2. Missing pack & unsafe model slug redaction (never leaks paths or socket details).
        let tmp = TempDir::new().unwrap();
        let missing_dir = tmp.path().join("private-host-path");
        let missing_comm = PolicyCommissioning::new(Some(missing_dir.clone()), None, probe.clone());
        let missing_rep = missing_comm.get_report(&pid, &ws).await;
        assert!(missing_rep.policy_pack_id.is_none());
        assert!(!missing_rep.commissioned);
        let serialized_missing = serde_json::to_string(&missing_rep).unwrap();
        assert!(!serialized_missing.contains(&tmp.path().to_string_lossy().to_string()));

        // Pack with unsafe display_model_id gets redacted to "Invalid display model ID".
        let pack_dir = tmp.path().join("pack");
        fs::create_dir_all(&pack_dir).unwrap();
        let policy_bytes = serde_json::to_vec(&json!({
            "settings": {
                "enabled": true,
                "commissioning_required": true,
                "routing": { "mode": "enabled" },
                "review": { "route": "primary", "effort": "high" }
            }
        }))
        .unwrap();
        let unsafe_caps = serde_json::to_vec(&json!({
            "account_verified": true,
            "production_ready": true,
            "routes": [
                {
                    "route_id": "primary",
                    "display_model_id": "/nix/store/aaaa/run/user/45678/fleetix-agent-proxy/worker.sock",
                    "account_available": "supported",
                    "exact_input_count": "supported"
                }
            ]
        }))
        .unwrap();
        let policy_sha = hex::encode(Sha256::digest(&policy_bytes));
        let caps_sha = hex::encode(Sha256::digest(&unsafe_caps));
        let manifest_bytes = serde_json::to_vec(&json!({
            "packId": "openai-astra-sol",
            "fileDigests": {
                "policy.json": policy_sha,
                "capabilities.json": caps_sha
            }
        }))
        .unwrap();
        fs::write(pack_dir.join("policy.json"), &policy_bytes).unwrap();
        fs::write(pack_dir.join("capabilities.json"), &unsafe_caps).unwrap();
        fs::write(pack_dir.join("manifest.json"), &manifest_bytes).unwrap();

        let unsafe_comm = PolicyCommissioning::new(Some(pack_dir.clone()), None, probe.clone());
        let unsafe_rep = unsafe_comm.get_report(&pid, &ws).await;
        assert_eq!(
            unsafe_rep.model_slug_mismatches,
            vec![REDACTED_DISPLAY_MODEL_ID.to_string()]
        );
        let serialized = serde_json::to_string(&unsafe_rep).unwrap();
        assert!(!serialized.contains("/nix/store"));
        assert!(!serialized.contains("/run/user"));
        assert!(!serialized.contains("45678"));
        assert!(!serialized.contains(".sock"));
        assert!(!serialized.contains("fleetix-agent-proxy"));

        // Host path / socket advertised inside isolation profile fails closed without leaking.
        let mut leaky_models = models.clone();
        let bad_sock = "/run/user/45678/fleetix-agent-proxy/worker.sock".to_string();
        leaky_models.insert(bad_sock.clone());
        let leaky_probe = Arc::new(StaticCommissioningProbe {
            models: Some(leaky_models),
            profiles: IsolationProfiles {
                worker_present: true,
                read_only: Some(ValidatedIsolationProfile {
                    model: bad_sock,
                    efforts: vec!["low".to_string()],
                }),
                scoped: Some(ValidatedIsolationProfile {
                    model: "internal/unapproved-model".to_string(),
                    efforts: vec!["high".to_string()],
                }),
                supplied_only: None,
            },
        });
        let leaky_rep = PolicyCommissioning::new(None, None, leaky_probe)
            .get_report(&pid, &ws)
            .await;
        assert!(!leaky_rep.read_only_profile.available);
        assert!(leaky_rep.read_only_profile.model.is_none());
        assert!(!leaky_rep.scoped_profile.available);
        assert!(leaky_rep.scoped_profile.model.is_none());
        let leaky_serialized = serde_json::to_string(&leaky_rep).unwrap();
        assert!(!leaky_serialized.contains(".sock"));
        assert!(!leaky_serialized.contains("unapproved-model"));
        // 3. Valid native snapshot + matching SHA-256 digests commissions cleanly; mismatched snapshot does not.
        let valid_caps = serde_json::to_vec(&json!({
            "account_verified": true,
            "production_ready": true,
            "routes": [
                {
                    "route_id": "primary",
                    "display_model_id": "openai-codex/gpt-6.3-astra",
                    "account_available": "supported",
                    "exact_input_count": "supported"
                },
                {
                    "route_id": "budget",
                    "display_model_id": "openai-codex/gpt-6.2-sol",
                    "account_available": "supported",
                    "exact_input_count": "supported"
                }
            ]
        }))
        .unwrap();
        let valid_caps_sha = hex::encode(Sha256::digest(&valid_caps));
        let valid_manifest = serde_json::to_vec(&json!({
            "packId": "openai-astra-sol",
            "fileDigests": {
                "policy.json": policy_sha,
                "capabilities.json": valid_caps_sha
            }
        }))
        .unwrap();
        let manifest_sha = hex::encode(Sha256::digest(&valid_manifest));
        fs::write(pack_dir.join("capabilities.json"), &valid_caps).unwrap();
        fs::write(pack_dir.join("manifest.json"), &valid_manifest).unwrap();

        let good_native = Arc::new(MockNativeEval(Some(NativeCommissioningSnapshot {
            pack: "openai-astra-sol".to_string(),
            snapshot: manifest_sha,
            enabled: true,
            routing_mode: "enabled".to_string(),
            models: vec![
                "openai-codex/gpt-6.3-astra".to_string(),
                "openai-codex/gpt-6.2-sol".to_string(),
            ],
            primary_model: Some("openai-codex/gpt-6.3-astra".to_string()),
        })));
        let commissioned_srv =
            PolicyCommissioning::new(Some(pack_dir.clone()), Some(good_native), probe.clone());
        let ok_rep = commissioned_srv.get_report(&pid, &ws).await;
        assert!(ok_rep.enabled);
        assert!(ok_rep.commissioned);
        assert!(ok_rep.model_slug_mismatches.is_empty());

        let stale_native = Arc::new(MockNativeEval(Some(NativeCommissioningSnapshot {
            pack: "openai-astra-sol".to_string(),
            snapshot: "0".repeat(64),
            enabled: true,
            routing_mode: "enabled".to_string(),
            models: vec![
                "openai-codex/gpt-6.3-astra".to_string(),
                "openai-codex/gpt-6.2-sol".to_string(),
            ],
            primary_model: Some("openai-codex/gpt-6.3-astra".to_string()),
        })));
        let stale_srv = PolicyCommissioning::new(Some(pack_dir), Some(stale_native), probe);
        let stale_rep = stale_srv.get_report(&pid, &ws).await;
        assert!(!stale_rep.commissioned);

        // 4. Bodyless preflight evaluation
        let preflight = commissioned_srv
            .evaluate_preflight(BodylessPreflightRequest {
                mode: PreflightModeLiteral::Preflight,
                target: PreflightTarget {
                    provider_instance_id: Some(ProviderInstanceId::new_strict("ohmypi").unwrap()),
                    driver_kind: None,
                    model: Some(StrictSingleLineId::new("antigravity/gemini-4-neon").unwrap()),
                    effort: Some(WireEffortLevel::High),
                    options: None,
                    project_id: None,
                    environment_id: None,
                },
                isolation: DelegationIsolation::SuppliedOnly,
                write_scope: WriteScope::read_only(),
                worktree_path: None,
            })
            .await
            .unwrap();
        assert_eq!(preflight.readiness, CapabilityReadiness::Ready);
    }

    #[tokio::test]
    async fn paperclip_admission_rejects_wrong_purpose_stale_mutated_and_recovers_cancellation_after_process_loss()
    {
        let signing = SigningKey::from_bytes(&[7u8; 32]);
        let verifying = signing.verifying_key();
        let other_signing = SigningKey::from_bytes(&[9u8; 32]);
        let now = 1_700_000_000i64;

        // Public key PEM loading + SHA-256 SPKI DER fingerprint parity
        let tmp = TempDir::new().unwrap();
        let pem_path = tmp.path().join("paperclip.pub.pem");
        fs::write(&pem_path, ed25519_spki_pem(&verifying)).unwrap();
        let status = admission_status_for_path(Some(pem_path.to_str().unwrap())).unwrap();
        assert!(status.admission_required);
        assert_eq!(
            status.public_key_fingerprint.as_deref(),
            Some(spki_fingerprint_hex(&verifying).as_str())
        );
        assert!(!admission_status_for_path(None).unwrap().admission_required);
        assert!(matches!(
            admission_status_for_path(Some("   ")),
            Err(PaperclipAdmissionError::EmptyPublicKeyPath)
        ));
        assert!(matches!(
            admission_status_for_path(Some(tmp.path().join("missing.pem").to_str().unwrap())),
            Err(PaperclipAdmissionError::InvalidPublicKey)
        ));
        // Non-Ed25519 (X25519 OID 1.3.101.110) and private-key PEMs must fail closed.
        let mut x25519_der = ed25519_spki_der(&verifying);
        x25519_der[8] = 0x6e; // X25519 instead of Ed25519 (0x70)
        let x25519_pem = format!(
            "-----BEGIN PUBLIC KEY-----\n{}\n-----END PUBLIC KEY-----\n",
            base64::engine::general_purpose::STANDARD.encode(x25519_der)
        );
        assert!(matches!(
            parse_ed25519_spki_pem(&x25519_pem),
            Err(PaperclipAdmissionError::InvalidPublicKey)
        ));
        assert!(matches!(
            parse_ed25519_spki_pem("-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----"),
            Err(PaperclipAdmissionError::InvalidPublicKey)
        ));

        let base_start = json!({
            "action": "start",
            "projectId": "paperclip-project",
            "projectUpdatedAt": "2026-01-01T00:00:00Z",
            "workspaceRoot": "/checkout",
            "requestId": "launch-43",
            "expiresAt": now + 300,
            "primary": {
                "providerInstanceId": "ohmypi",
                "model": "openai-codex/gpt-6.3-astra",
                "options": [{ "id": "thinking", "value": "medium" }]
            }
        });

        // 1. Valid launch admission
        let valid_tok = sign_token(&signing, &base_start, ADMISSION_PURPOSE_LAUNCH);
        let admitted = verify_admission(&valid_tok, &verifying, now).expect("valid start");
        assert_eq!(admitted.request_id().as_str(), "launch-43");

        // Strict option/model validation: reject legacy object options and padded whitespace strings.
        let legacy_obj_opts = json!({
            "action": "start",
            "projectId": "paperclip-project",
            "projectUpdatedAt": "2026-01-01T00:00:00Z",
            "workspaceRoot": "/checkout",
            "requestId": "launch-obj",
            "expiresAt": now + 300,
            "primary": {
                "providerInstanceId": "ohmypi",
                "model": "openai-codex/gpt-6.3-astra",
                "options": { "thinking": "medium", "extra": 123 }
            }
        });
        assert!(
            verify_admission(
                &sign_token(&signing, &legacy_obj_opts, ADMISSION_PURPOSE_LAUNCH),
                &verifying,
                now
            )
            .is_none()
        );
        let padded_model = json!({
            "action": "start",
            "projectId": "paperclip-project",
            "projectUpdatedAt": "2026-01-01T00:00:00Z",
            "workspaceRoot": "/checkout",
            "requestId": "launch-pad",
            "expiresAt": now + 300,
            "primary": {
                "providerInstanceId": "ohmypi",
                "model": " openai-codex/gpt-6.3-astra ",
                "options": [{ "id": "thinking", "value": "medium" }]
            }
        });
        assert!(
            verify_admission(
                &sign_token(&signing, &padded_model, ADMISSION_PURPOSE_LAUNCH),
                &verifying,
                now
            )
            .is_none()
        );

        // 2. Wrong purpose rejected (stop-v1, m3-launch-v1, sandbox purpose without sandbox field)
        for bad_purpose in [
            "canicode-paperclip-stop-v1",
            "m3-paperclip-launch-v1",
            ADMISSION_PURPOSE_SANDBOX,
        ] {
            let tok = sign_token(&signing, &base_start, bad_purpose);
            assert!(verify_admission(&tok, &verifying, now).is_none());
        }

        // 3. Stale (>300s future or expired <= now) rejected
        let too_far = json!({
            "action": "start",
            "projectId": "paperclip-project",
            "projectUpdatedAt": "2026-01-01T00:00:00Z",
            "workspaceRoot": "/checkout",
            "requestId": "launch-44",
            "expiresAt": now + 301,
            "primary": base_start["primary"]
        });
        assert!(
            verify_admission(
                &sign_token(&signing, &too_far, ADMISSION_PURPOSE_LAUNCH),
                &verifying,
                now
            )
            .is_none()
        );
        assert!(verify_admission(&valid_tok, &verifying, now + 300).is_none());
        assert!(verify_admission(&valid_tok, &verifying, now + 301).is_none());

        // 4. Mutated payload & wrong signing key rejected
        let (_, sig_part) = valid_tok.split_once('.').unwrap();
        let mutated_claim = json!({
            "action": "start",
            "projectId": "paperclip-project",
            "projectUpdatedAt": "2026-01-01T00:00:00Z",
            "workspaceRoot": "/evil-checkout",
            "requestId": "launch-43",
            "expiresAt": now + 300,
            "primary": base_start["primary"]
        });
        let mutated_payload = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&mutated_claim).unwrap());
        assert!(verify_admission(&format!("{mutated_payload}.{sig_part}"), &verifying, now).is_none());
        assert!(verify_admission(&valid_tok, &other_signing.verifying_key(), now).is_none());

        // 5. Sandbox admission requires sandbox purpose, taskSnapshot, non-delegating, valid UUIDv4 authId
        let sandbox_claim = json!({
            "action": "start",
            "projectId": "paperclip-project",
            "projectUpdatedAt": "2026-01-01T00:00:00Z",
            "workspaceRoot": "/checkout",
            "requestId": "sandbox-1",
            "expiresAt": now + 120,
            "taskSnapshot": "ab".repeat(32),
            "sandbox": {
                "permissions": "read_only",
                "authId": "305731b7-89ea-41fc-9ff2-b2f4d3287746"
            },
            "primary": {
                "providerInstanceId": "ohmypi",
                "model": "openai-codex/gpt-6.3-astra",
                "options": [{ "id": "thinking", "value": "xhigh" }]
            }
        });
        let sandbox_tok = sign_token(&signing, &sandbox_claim, ADMISSION_PURPOSE_SANDBOX);
        assert!(verify_admission(&sandbox_tok, &verifying, now).is_some());
        // Signed with launch purpose instead of sandbox purpose -> rejected!
        let wrong_sandbox_tok = sign_token(&signing, &sandbox_claim, ADMISSION_PURPOSE_LAUNCH);
        assert!(verify_admission(&wrong_sandbox_tok, &verifying, now).is_none());

        // 6. Durable cancellation replay + crash/process-loss recovery across DB reopen
        let db_path: PathBuf = tmp.path().join("paperclip-ledger.sqlite");
        {
            let storage = Storage::open(StorageConfig::file(&db_path).with_owner_lock(false)).unwrap();
            let ledger = CoreLedger::new(storage.clone());
            ledger
                .ensure_root_task("run-pc-1", "rev-1", "ohmypi/astra")
                .await
                .unwrap();

            // Simulate an in-flight outbox action + operation + attempt prior to process loss.
            storage
                .write_tx(|tx| {
                    tx.execute(
                        "INSERT INTO core_event(event_id, aggregate_id, aggregate_sequence, event_type, objective_id, \
                         occurred_at, actor_id, actor_type, correlation_id, policy_version, payload_json) \
                         VALUES('evt-launch', 'run-pc-1', 0, 'task.launch', 'run-pc-1', '2026-12-27T12:00:00Z', \
                         'server', 'core', 'evt-launch', '1.1', '{}')",
                        [],
                    )?;
                    tx.execute(
                        "INSERT INTO core_outbox(action_key, event_id, action_kind, payload_json, state, available_at) \
                         VALUES('launch:run-pc-1', 'evt-launch', 'delegate', '{}', 'in_flight', '2026-12-27T12:00:00Z')",
                        [],
                    )?;
                    tx.execute(
                        "INSERT INTO core_operation(logical_operation_id, objective_id, work_item_id, operation_kind, \
                         request_sha256, effect_state) \
                         VALUES('op-1', 'run-pc-1', 'run-pc-1', 'provider_turn', ?1, 'in_flight')",
                        params!["b".repeat(64)],
                    )?;
                    tx.execute(
                        "INSERT INTO core_attempt(attempt_id, logical_operation_id, task_id, attempt_ordinal, state) \
                         VALUES('att-1', 'op-1', 'run-pc-1', 0, 'sent')",
                        [],
                    )?;
                    Ok::<_, crate::storage::StorageError>(())
                })
                .await
                .unwrap();

            let policy = PaperclipDispatchPolicy::with_key(verifying).with_ledger(ledger.clone());
            let cancel_req = CancellationReceiptRequest {
                objective_id: "run-pc-1".to_string(),
                thread_id: "thread-pc-1".to_string(),
                run_id: "run-pc-1".to_string(),
                cancel_request_id: "cancel-req-1".to_string(),
                actor_id: "paperclip-controller".to_string(),
                reason: "operator_stop".to_string(),
                stop_evidence: Some("sigterm-group".to_string()),
            };
            let first = policy.record_cancellation(cancel_req.clone()).await.unwrap();
            assert!(!first.replayed);

            // Identical replay returns durable receipt idempotently.
            let replay = policy.record_cancellation(cancel_req.clone()).await.unwrap();
            assert!(replay.replayed);
            assert_eq!(replay.payload_sha256, first.payload_sha256);

            // Mutated replay (reason OR distinct cancel_request_id) fails closed with Conflict.
            let mut mutated = cancel_req.clone();
            mutated.reason = "tampered_reason".to_string();
            assert!(matches!(
                policy.record_cancellation(mutated).await,
                Err(TraitError::Conflict(_))
            ));
            let mut second_id = cancel_req;
            second_id.cancel_request_id = "cancel-req-2".to_string();
            assert!(matches!(
                policy.record_cancellation(second_id).await,
                Err(TraitError::Conflict(_))
            ));

            // Also verify a completed task receiving a late cancellation receipt stays `completed`
            // even across process-loss recovery.
            ledger
                .ensure_root_task("run-completed-1", "rev-2", "ohmypi/astra")
                .await
                .unwrap();
            storage
                .write_tx(|tx| {
                    tx.execute(
                        "UPDATE core_task SET state = 'completed' WHERE task_id = 'run-completed-1'",
                        [],
                    )?;
                    Ok::<_, crate::storage::StorageError>(())
                })
                .await
                .unwrap();
            policy
                .record_cancellation(CancellationReceiptRequest {
                    objective_id: "run-completed-1".to_string(),
                    thread_id: "thread-pc-done".to_string(),
                    run_id: "run-completed-1".to_string(),
                    cancel_request_id: "cancel-late-1".to_string(),
                    actor_id: "paperclip-controller".to_string(),
                    reason: "late_cancel".to_string(),
                    stop_evidence: None,
                })
                .await
                .unwrap();
        }

        // Strict SPKI PEM envelope rejects interior PEM delimiter injection.
        let good_pem = ed25519_spki_pem(&verifying);
        let pem_lines: Vec<&str> = good_pem.lines().collect();
        let poisoned_pem = format!(
            "{}\n{}\n-----INJECTED HEADER-----\n{}\n",
            pem_lines[0], pem_lines[1], pem_lines[2]
        );
        assert!(matches!(
            parse_ed25519_spki_pem(&poisoned_pem),
            Err(PaperclipAdmissionError::InvalidPublicKey)
        ));

        // Simulate abrupt process loss & restart by reopening the same SQLite DB.
        let reopened = Storage::open(StorageConfig::file(&db_path).with_owner_lock(false)).unwrap();
        let reopened_ledger = CoreLedger::new(reopened.clone());
        let recovered_policy = PaperclipDispatchPolicy::with_key(verifying).with_ledger(reopened_ledger);

        let report = recovered_policy.recover_after_process_loss().await.unwrap();
        assert_eq!(report.uncertain_outbox_keys, vec!["launch:run-pc-1".to_string()]);
        assert_eq!(report.uncertain_operation_ids, vec!["op-1".to_string()]);
        assert!(report.preserved_cancelled_runs.contains(&"run-pc-1".to_string()));
        assert!(
            recovered_policy
                .is_run_cancelled("thread-pc-1", "run-pc-1")
                .await
                .unwrap()
        );
        // Terminal task state MUST NOT be rewritten to 'cancelled' on recovery!
        let completed_state: String = reopened
            .read(|conn| {
                conn.query_row(
                    "SELECT state FROM core_task WHERE task_id = 'run-completed-1'",
                    [],
                    |r| r.get(0),
                )
                .map_err(crate::storage::StorageError::from)
            })
            .await
            .unwrap();
        assert_eq!(completed_state, "completed");
    }

    #[tokio::test]
    async fn policy_cycle2_regressions_unregistered_ops_cancel_identity_seq_replay_canonical_ints_and_external_tools()
    {
        use crate::mcp::{
            ExternalMcpServerSnapshot, McpFamilyReadinessEvaluator, McpReadinessSnapshot,
            McpToolkitRegistry,
        };
        use canicode_protocol::p5::{
            CapabilityEligibility, CapabilityExposure, CapabilityFreshness,
        };

        // Finding 9: Canonical JSON & digest match Node.js IEEE-754 f64 formatting for large integers.
        let big_ints: Value = serde_json::from_str(
            r#"{"big":9007199254740993,"neg":-9007199254740993,"u64max":18446744073709551615,"i64min":-9223372036854775808}"#,
        )
        .unwrap();
        assert_eq!(
            canonical_json(&big_ints),
            r#"{"big":9007199254740992,"i64min":-9223372036854776000,"neg":-9007199254740992,"u64max":18446744073709552000}"#
        );
        assert_eq!(
            canonical_digest(&big_ints),
            "38e50904c66bbdd1ef7a94bb0adea62324e79240d8e4558f62a7daeac2e1cd40"
        );

        let storage = Storage::open(StorageConfig::in_memory()).unwrap();
        let ledger = CoreLedger::new(storage);
        let core_sink = CoreSink::new(ledger.clone());
        ledger
            .ensure_root_task("obj-reg", "rev-1", "ohmypi/astra")
            .await
            .unwrap();

        // Finding 8: Replaying an event ID with mutated aggregate_sequence fails closed with Conflict.
        let ev = CoreEventEnvelope {
            event_id: "evt-seq-1".to_string(),
            aggregate_id: "obj-reg".to_string(),
            aggregate_sequence: 0,
            event_type: "task.started".to_string(),
            objective_id: "obj-reg".to_string(),
            occurred_at: "2026-12-28T00:00:00Z".to_string(),
            actor_id: "server".to_string(),
            actor_type: "core".to_string(),
            causation_id: None,
            correlation_id: "corr-seq-1".to_string(),
            policy_version: "1.1".to_string(),
            payload: json!({ "ok": true }),
        };
        assert_eq!(core_sink.append_event(ev.clone()).await.unwrap(), 0);
        assert_eq!(core_sink.append_event(ev.clone()).await.unwrap(), 0);
        let mut mutated_seq = ev;
        mutated_seq.aggregate_sequence = 7;
        assert!(matches!(
            core_sink.append_event(mutated_seq).await,
            Err(TraitError::Conflict(_))
        ));

        // Finding 3: Cancellation identity separates (thread_id, run_id) unambiguously even with ':'.
        ledger
            .record_cancellation_receipt(CancellationReceiptRequest {
                objective_id: "obj-reg".to_string(),
                thread_id: "a:b".to_string(),
                run_id: "c".to_string(),
                cancel_request_id: "req-1".to_string(),
                actor_id: "controller".to_string(),
                reason: "stop".to_string(),
                stop_evidence: None,
            })
            .await
            .unwrap();
        assert!(ledger.is_run_cancelled("a:b", "c").await.unwrap());
        assert!(!ledger.is_run_cancelled("a", "b:c").await.unwrap());
        // Recording cancellation for ("a", "b:c") succeeds independently without colliding.
        ledger
            .record_cancellation_receipt(CancellationReceiptRequest {
                objective_id: "obj-reg".to_string(),
                thread_id: "a".to_string(),
                run_id: "b:c".to_string(),
                cancel_request_id: "req-2".to_string(),
                actor_id: "controller".to_string(),
                reason: "stop-2".to_string(),
                stop_evidence: None,
            })
            .await
            .unwrap();
        assert!(ledger.is_run_cancelled("a", "b:c").await.unwrap());

        // Findings 2 & 10: Unregistered ops and external MCP tools named `unknown_tool` stay Blocked.
        let registry = Arc::new(McpToolkitRegistry::new_full());
        let mut snap = McpReadinessSnapshot::all_ready();
        snap.external_mcps.insert(
            "unprobed_srv".to_string(),
            ExternalMcpServerSnapshot {
                server_name: "unprobed_srv".to_string(),
                configured: true,
                connected: Some(true),
                unreachable: false,
                known_tools: None,
            },
        );
        let readiness = Arc::new(McpFamilyReadinessEvaluator::new(registry, snap));
        let policy_sink = PolicySink::new(ledger).with_family_readiness(readiness);

        let eval_req = |op: &str| PolicyCapabilityEvaluationRequest {
            operation: StrictSingleLineId::new(op).unwrap(),
            scope: CapabilityDecisionScope::Live,
            environment_id: None,
            project_id: None,
            provider_instance_id: None,
            model: None,
        };

        let unreg = policy_sink
            .evaluate_capability(eval_req("preview_nonexistent"))
            .await
            .unwrap();
        assert_eq!(unreg.exposure, CapabilityExposure::Hidden);
        assert_eq!(unreg.eligibility, CapabilityEligibility::Ineligible);
        assert_eq!(unreg.readiness, CapabilityReadiness::Blocked);
        assert_eq!(unreg.freshness, CapabilityFreshness::Fresh);

        let ext_unknown_name = policy_sink
            .evaluate_capability(eval_req("mcp:fleetix:unknown_tool"))
            .await
            .unwrap();
        assert_eq!(ext_unknown_name.exposure, CapabilityExposure::Hidden);
        assert_eq!(ext_unknown_name.eligibility, CapabilityEligibility::Ineligible);
        assert_eq!(ext_unknown_name.readiness, CapabilityReadiness::Blocked);
        assert_eq!(ext_unknown_name.freshness, CapabilityFreshness::Fresh);
        assert!(ext_unknown_name.next_action.is_none());

        // Truly unprobed external tool inventory still classifies honestly as Unknown.
        let ext_unprobed = policy_sink
            .evaluate_capability(eval_req("mcp:unprobed_srv:some_tool"))
            .await
            .unwrap();
        assert_eq!(ext_unprobed.readiness, CapabilityReadiness::Unknown);
        assert_eq!(ext_unprobed.freshness, CapabilityFreshness::Unknown);
    }
}

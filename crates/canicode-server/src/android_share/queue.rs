//! SQLite-backed FIFO 90 s claim wait queue and durable revoked-approval ledger
//! (`android_share_wait_queue` and `android_share_revoked_approvals`).
//!
//! Strictly isolated from `orchestration/` chat projection types.

use chrono::{DateTime, TimeZone, Utc};
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};
use thiserror::Error;
use uuid::Uuid;

use canicode_protocol::android_share::{ANDROID_SHARE_CLAIM_TIMEOUT_MS, AndroidSharePolicy};

use crate::storage::{Storage, StorageError};

pub const CLAIM_TIMEOUT_MS: i64 = ANDROID_SHARE_CLAIM_TIMEOUT_MS as i64;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ActiveShareApproval {
    pub approval_id: String,
    pub expires_at_ms: i64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QueueEntryStatus {
    Waiting,
    Claiming,
    Claimed,
    Expired,
    Cancelled,
    SkippedSettled,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AndroidShareCloseReason {
    Released,
    ThreadSettled,
    TransportClosed,
    SessionInvalidated,
    Expired,
    EligibilityLost,
    ServerShutdown,
    Revoked,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AndroidShareQueueEntry {
    pub entry_id: String,
    pub device_id: String,
    pub thread_id: String,
    pub project_root: String,
    pub reason: Option<String>,
    pub status: QueueEntryStatus,
    pub fifo_order: i64,
    pub position: Option<usize>,
    pub requested_at: String,
    pub claim_expires_at: Option<String>,
    pub resolved_at: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AndroidShareReservation {
    pub reservation_id: String,
    pub device_id: String,
    pub thread_id: String,
    pub project_root: String,
    pub claimed_at: String,
    pub expires_at: String,
    pub revoked_at: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum EnqueueOutcome {
    AlreadyOwner {
        reservation: AndroidShareReservation,
        queue_length: usize,
    },
    ReadyToClaim {
        entry: AndroidShareQueueEntry,
        position: usize,
        queue_length: usize,
        claim_expires_at: String,
    },
    AlreadyQueued {
        entry: AndroidShareQueueEntry,
        position: usize,
        queue_length: usize,
    },
    Queued {
        entry: AndroidShareQueueEntry,
        position: usize,
        queue_length: usize,
    },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PromotionResult {
    pub device_id: String,
    pub expired: Vec<AndroidShareQueueEntry>,
    pub skipped_settled: Vec<AndroidShareQueueEntry>,
    pub promoted: Option<AndroidShareQueueEntry>,
    pub reservation_id: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct QueueSnapshot {
    pub queue: Vec<AndroidShareQueueEntry>,
    pub reservation: Option<AndroidShareReservation>,
    pub offered_reservation_id: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RevokeResult {
    pub revoked_reservation: Option<AndroidShareReservation>,
    pub cleared_claim_entry: Option<AndroidShareQueueEntry>,
}

#[derive(Debug, Error)]
pub enum AndroidShareQueueError {
    #[error("policy mismatch for device {device_id} (expected project {expected_project_label}): {reason}")]
    PolicyMismatch {
        device_id: String,
        expected_project_label: String,
        reason: String,
    },
    #[error("reservation conflict for device {device_id}: {reason}")]
    ReservationConflict {
        device_id: String,
        owner_thread_id: Option<String>,
        reason: String,
    },
    #[error("device unavailable ({device_id}): {reason}")]
    DeviceUnavailable { device_id: String, reason: String },
    #[error("queue storage error: {0}")]
    Storage(#[from] StorageError),
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
}

#[derive(Clone, Debug)]
struct QueueRow {
    fifo_order: i64,
    entry_id: String,
    device_id: String,
    thread_id: String,
    project_root: String,
    reason: Option<String>,
    created_at: i64,
    status: String,
    reservation_id: Option<String>,
    approval_id: Option<String>,
    session_expires_at: Option<i64>,
    claim_expires_at: Option<i64>,
    claimed_at: Option<i64>,
}

fn fmt_ms(ms: i64) -> String {
    let dt: DateTime<Utc> = Utc
        .timestamp_millis_opt(ms)
        .single()
        .unwrap_or_else(Utc::now);
    dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn row_to_entry(row: &QueueRow, position: usize) -> AndroidShareQueueEntry {
    let status = match row.status.as_str() {
        "claiming" => QueueEntryStatus::Claiming,
        "claimed" => QueueEntryStatus::Claimed,
        _ => QueueEntryStatus::Waiting,
    };
    AndroidShareQueueEntry {
        entry_id: row.entry_id.clone(),
        device_id: row.device_id.clone(),
        thread_id: row.thread_id.clone(),
        project_root: row.project_root.clone(),
        reason: row.reason.clone(),
        status,
        fifo_order: row.fifo_order,
        position: Some(position),
        requested_at: fmt_ms(row.created_at),
        claim_expires_at: row.claim_expires_at.map(fmt_ms),
        resolved_at: None,
    }
}

fn row_to_resolved(
    row: &QueueRow,
    status: QueueEntryStatus,
    now_ms: i64,
) -> AndroidShareQueueEntry {
    let mut e = row_to_entry(row, 1);
    e.status = status;
    e.position = None;
    e.resolved_at = Some(fmt_ms(now_ms));
    e
}

fn row_to_reservation(row: &QueueRow, revoked_at: Option<String>) -> AndroidShareReservation {
    AndroidShareReservation {
        reservation_id: row.reservation_id.clone().unwrap_or_default(),
        device_id: row.device_id.clone(),
        thread_id: row.thread_id.clone(),
        project_root: row.project_root.clone(),
        claimed_at: fmt_ms(row.claimed_at.unwrap_or(row.created_at)),
        expires_at: fmt_ms(row.session_expires_at.unwrap_or(row.created_at)),
        revoked_at,
    }
}

fn map_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<QueueRow> {
    Ok(QueueRow {
        fifo_order: r.get(0)?,
        entry_id: r.get(1)?,
        device_id: r.get(2)?,
        thread_id: r.get(3)?,
        project_root: r.get(4)?,
        reason: r.get(5)?,
        created_at: r.get(6)?,
        status: r.get(7)?,
        reservation_id: r.get(8)?,
        approval_id: r.get(9)?,
        session_expires_at: r.get(10)?,
        claim_expires_at: r.get(11)?,
        claimed_at: r.get(12)?,
    })
}

const SELECT_COLS: &str = "fifo_order, entry_id, device_id, thread_id, project_root, reason, \
    created_at, status, reservation_id, approval_id, session_expires_at, claim_expires_at, claimed_at";

fn interrupt_tx(
    tx: &rusqlite::Transaction<'_>,
    now_ms: i64,
    device_id: Option<&str>,
) -> rusqlite::Result<()> {
    if let Some(dev) = device_id {
        tx.execute(
            "INSERT OR IGNORE INTO android_share_revoked_approvals (device_id, approval_id, expires_at)
             SELECT device_id, approval_id, session_expires_at FROM android_share_wait_queue
             WHERE device_id = ?1 AND status <> 'waiting' AND approval_id IS NOT NULL AND session_expires_at IS NOT NULL",
            params![dev],
        )?;
        tx.execute(
            "DELETE FROM android_share_wait_queue WHERE device_id = ?1 AND claim_expires_at <= ?2",
            params![dev, now_ms],
        )?;
        tx.execute(
            "UPDATE android_share_wait_queue
             SET status = 'waiting', reservation_id = NULL, approval_id = NULL,
                 session_expires_at = NULL, claimed_at = NULL, claim_expires_at = NULL
             WHERE device_id = ?1 AND status <> 'waiting'",
            params![dev],
        )?;
    } else {
        tx.execute(
            "INSERT OR IGNORE INTO android_share_revoked_approvals (device_id, approval_id, expires_at)
             SELECT device_id, approval_id, session_expires_at FROM android_share_wait_queue
             WHERE status <> 'waiting' AND approval_id IS NOT NULL AND session_expires_at IS NOT NULL",
            [],
        )?;
        tx.execute(
            "DELETE FROM android_share_wait_queue WHERE claim_expires_at <= ?1",
            params![now_ms],
        )?;
        tx.execute(
            "UPDATE android_share_wait_queue
             SET status = 'waiting', reservation_id = NULL, approval_id = NULL,
                 session_expires_at = NULL, claimed_at = NULL, claim_expires_at = NULL
             WHERE status <> 'waiting'",
            [],
        )?;
    }
    Ok(())
}

fn is_approval_revoked_tx(
    tx: &rusqlite::Transaction<'_>,
    device_id: &str,
    approval_id: &str,
) -> rusqlite::Result<bool> {
    let hit: Option<i64> = tx
        .query_row(
            "SELECT 1 FROM android_share_revoked_approvals WHERE device_id = ?1 AND approval_id = ?2",
            params![device_id, approval_id],
            |r| r.get(0),
        )
        .optional()?;
    Ok(hit.is_some())
}

fn interrupt_approval_tx(
    tx: &rusqlite::Transaction<'_>,
    now_ms: i64,
    device_id: &str,
    approval_id: &str,
    expires_at_ms: Option<i64>,
) -> rusqlite::Result<()> {
    if let Some(exp) = expires_at_ms {
        tx.execute(
            "INSERT OR IGNORE INTO android_share_revoked_approvals (device_id, approval_id, expires_at)
             VALUES (?1, ?2, ?3)",
            params![device_id, approval_id, exp],
        )?;
    } else {
        tx.execute(
            "INSERT OR IGNORE INTO android_share_revoked_approvals (device_id, approval_id, expires_at)
             SELECT device_id, approval_id, session_expires_at FROM android_share_wait_queue
             WHERE device_id = ?1 AND approval_id = ?2 AND status <> 'waiting' AND session_expires_at IS NOT NULL",
            params![device_id, approval_id],
        )?;
    }
    tx.execute(
        "DELETE FROM android_share_wait_queue
         WHERE device_id = ?1 AND approval_id = ?2 AND claim_expires_at <= ?3",
        params![device_id, approval_id, now_ms],
    )?;
    tx.execute(
        "UPDATE android_share_wait_queue
         SET status = 'waiting', reservation_id = NULL, approval_id = NULL,
             session_expires_at = NULL, claimed_at = NULL, claim_expires_at = NULL
         WHERE device_id = ?1 AND approval_id = ?2 AND status <> 'waiting'",
        params![device_id, approval_id],
    )?;
    Ok(())
}

/// Expires timed-out claims and interrupts head ONLY if its own approval is expired or
/// already durably revoked (does not compare against caller-supplied `active_share`).
fn load_base_state_tx(
    tx: &rusqlite::Transaction<'_>,
    device_id: &str,
    project_root: &str,
    now_ms: i64,
) -> rusqlite::Result<(Vec<QueueRow>, Vec<QueueRow>)> {
    let mut exp_stmt = tx.prepare(&format!(
        "DELETE FROM android_share_wait_queue
         WHERE device_id = ?1 AND project_root = ?2 AND claim_expires_at <= ?3
         RETURNING {SELECT_COLS}"
    ))?;
    let expired: Vec<QueueRow> = exp_stmt
        .query_map(params![device_id, project_root, now_ms], map_row)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    drop(exp_stmt);

    let mut stmt = tx.prepare(&format!(
        "SELECT {SELECT_COLS} FROM android_share_wait_queue
         WHERE device_id = ?1 AND project_root = ?2
         ORDER BY created_at ASC, fifo_order ASC"
    ))?;
    let mut rows: Vec<QueueRow> = stmt
        .query_map(params![device_id, project_root], map_row)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    drop(stmt);

    if let Some(head) = rows.first()
        && head.status != "waiting"
    {
        let expired_session = head.session_expires_at.is_none_or(|exp| exp <= now_ms);
        let revoked = match head.approval_id.as_deref() {
            Some(app) => is_approval_revoked_tx(tx, device_id, app)?,
            None => true,
        };
        if expired_session || revoked {
            if let Some(app) = head.approval_id.as_deref() {
                interrupt_approval_tx(tx, now_ms, device_id, app, head.session_expires_at)?;
            } else {
                interrupt_tx(tx, now_ms, Some(device_id))?;
            }
            if let Some(h) = rows.first_mut() {
                h.status = "waiting".to_string();
                h.reservation_id = None;
                h.approval_id = None;
                h.session_expires_at = None;
                h.claim_expires_at = None;
                h.claimed_at = None;
            }
        }
    }

    Ok((expired, rows))
}

fn load_reconciled_state(
    tx: &rusqlite::Transaction<'_>,
    device_id: &str,
    project_root: &str,
    active_share: Option<&ActiveShareApproval>,
    now_ms: i64,
) -> rusqlite::Result<(Vec<QueueRow>, Vec<QueueRow>)> {
    let (expired, mut rows) = load_base_state_tx(tx, device_id, project_root, now_ms)?;

    if let Some(head) = rows.first()
        && head.status != "waiting"
    {
        let matches_live = active_share.is_some_and(|share| {
            head.approval_id.as_deref() == Some(share.approval_id.as_str())
                && head.session_expires_at == Some(share.expires_at_ms)
                && share.expires_at_ms > now_ms
        });
        if !matches_live {
            if let Some(app) = head.approval_id.as_deref() {
                interrupt_approval_tx(tx, now_ms, device_id, app, head.session_expires_at)?;
            } else {
                interrupt_tx(tx, now_ms, Some(device_id))?;
            }
            if let Some(h) = rows.first_mut() {
                h.status = "waiting".to_string();
                h.reservation_id = None;
                h.approval_id = None;
                h.session_expires_at = None;
                h.claim_expires_at = None;
                h.claimed_at = None;
            }
        }
    }

    Ok((expired, rows))
}

/// Durable SQLite-backed FIFO 90 s claim queue & revocation ledger for one Android share policy.
#[derive(Clone)]
pub struct AndroidShareQueue {
    storage: Storage,
    policy: AndroidSharePolicy,
}

impl AndroidShareQueue {
    pub fn new(storage: Storage, policy: AndroidSharePolicy) -> Self {
        Self { storage, policy }
    }

    pub fn policy(&self) -> &AndroidSharePolicy {
        &self.policy
    }

    /// Startup crash recovery: durably revokes any in-flight offers/claims, returns
    /// unfinished work to `waiting`, and prunes expired revocations.
    pub async fn on_server_startup_recovery(
        &self,
        now_ms: i64,
    ) -> Result<(), AndroidShareQueueError> {
        self.storage
            .write::<_, StorageError, _>(move |conn| {
                let tx = conn.transaction()?;
                interrupt_tx(&tx, now_ms, None)?;
                tx.execute(
                    "DELETE FROM android_share_revoked_approvals WHERE expires_at <= ?1",
                    params![now_ms],
                )?;
                tx.commit()?;
                Ok(())
            })
            .await?;
        Ok(())
    }

    /// Records a durable revocation for `(device_id, approval_id)` even if no row is active yet.
    pub async fn record_revoked_approval(
        &self,
        device_id: &str,
        approval_id: &str,
        expires_at_ms: i64,
    ) -> Result<(), AndroidShareQueueError> {
        let dev = device_id.to_string();
        let app = approval_id.to_string();
        self.storage
            .write::<_, StorageError, _>(move |conn| {
                conn.execute(
                    "INSERT OR IGNORE INTO android_share_revoked_approvals (device_id, approval_id, expires_at)
                     VALUES (?1, ?2, ?3)",
                    params![dev, app, expires_at_ms],
                )?;
                Ok(())
            })
            .await?;
        Ok(())
    }

    pub async fn is_approval_revoked(
        &self,
        device_id: &str,
        approval_id: &str,
    ) -> Result<bool, AndroidShareQueueError> {
        let dev = device_id.to_string();
        let app = approval_id.to_string();
        let found: bool = self
            .storage
            .read::<_, StorageError, _>(move |conn| {
                let hit: Option<i64> = conn
                    .query_row(
                        "SELECT 1 FROM android_share_revoked_approvals WHERE device_id = ?1 AND approval_id = ?2",
                        params![dev, app],
                        |r| r.get(0),
                    )
                    .optional()?;
                Ok(hit.is_some())
            })
            .await?;
        Ok(found)
    }

    pub async fn get_snapshot(
        &self,
        device_id: &str,
        active_share: Option<ActiveShareApproval>,
        now_ms: i64,
    ) -> Result<QueueSnapshot, AndroidShareQueueError> {
        let dev = device_id.to_string();
        let root = self.policy.project_root.as_str().to_string();
        let snapshot = self
            .storage
            .write::<_, StorageError, _>(move |conn| {
                let tx = conn.transaction()?;
                let (_expired, rows) =
                    load_reconciled_state(&tx, &dev, &root, active_share.as_ref(), now_ms)?;
                tx.commit()?;
                let head = rows.first();
                let owner = head
                    .filter(|h| h.status == "claimed")
                    .map(|h| row_to_reservation(h, None));
                let offered_reservation_id = head
                    .filter(|h| h.status == "claiming")
                    .and_then(|h| h.reservation_id.clone());
                let slice = if owner.is_some() { &rows[1..] } else { &rows[..] };
                let queue = slice
                    .iter()
                    .enumerate()
                    .map(|(i, row)| row_to_entry(row, i + 1))
                    .collect();
                Ok(QueueSnapshot {
                    queue,
                    reservation: owner,
                    offered_reservation_id,
                })
            })
            .await?;
        Ok(snapshot)
    }

    pub async fn enqueue(
        &self,
        device_id: &str,
        thread_id: &str,
        project_root: &str,
        reason: Option<String>,
        active_share: Option<ActiveShareApproval>,
        now_ms: i64,
    ) -> Result<EnqueueOutcome, AndroidShareQueueError> {
        if project_root != self.policy.project_root.as_str() {
            return Err(AndroidShareQueueError::PolicyMismatch {
                device_id: device_id.to_string(),
                expected_project_label: self.policy.project_label.as_str().to_string(),
                reason: "The thread is not eligible for this project.".to_string(),
            });
        }
        let dev = device_id.to_string();
        let tid = thread_id.to_string();
        let root = self.policy.project_root.as_str().to_string();
        let outcome = self
            .storage
            .write::<_, StorageError, _>(move |conn| {
                let tx = conn.transaction()?;
                let (_expired, rows) =
                    load_reconciled_state(&tx, &dev, &root, active_share.as_ref(), now_ms)?;
                let owner = rows.first().filter(|r| r.status == "claimed");
                let len = rows.len() - usize::from(owner.is_some());
                if let Some(own) = owner
                    && own.thread_id == tid
                {
                    tx.commit()?;
                    return Ok(EnqueueOutcome::AlreadyOwner {
                        reservation: row_to_reservation(own, None),
                        queue_length: len,
                    });
                }
                if let Some((idx, existing)) = rows.iter().enumerate().find(|(_, r)| r.thread_id == tid)
                {
                    let position = idx + 1 - usize::from(owner.is_some());
                    tx.commit()?;
                    if existing.status == "claiming" {
                        return Ok(EnqueueOutcome::ReadyToClaim {
                            entry: row_to_entry(existing, 1),
                            position: 1,
                            queue_length: len,
                            claim_expires_at: fmt_ms(existing.claim_expires_at.unwrap_or(now_ms)),
                        });
                    }
                    return Ok(EnqueueOutcome::AlreadyQueued {
                        entry: row_to_entry(existing, position),
                        position,
                        queue_length: len,
                    });
                }

                // Never jump the line if wall clock moved backwards.
                let created_at = rows
                    .last()
                    .map(|r| r.created_at.max(now_ms))
                    .unwrap_or(now_ms);
                let entry_id = Uuid::new_v4().to_string();
                let inserted: QueueRow = tx.query_row(
                    &format!(
                        "INSERT INTO android_share_wait_queue (entry_id, device_id, thread_id, project_root, reason, created_at)
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6) RETURNING {SELECT_COLS}"
                    ),
                    params![entry_id, dev, tid, root, reason, created_at],
                    map_row,
                )?;
                tx.commit()?;
                Ok(EnqueueOutcome::Queued {
                    entry: row_to_entry(&inserted, len + 1),
                    position: len + 1,
                    queue_length: len + 1,
                })
            })
            .await?;
        Ok(outcome)
    }

    /// Promotes the next eligible FIFO waiter into a 90 s `claiming` window against
    /// `active_share` (never exceeding `active_share.expires_at_ms` and never offering a
    /// revoked approval).
    pub async fn promote_next<F>(
        &self,
        device_id: &str,
        active_share: Option<ActiveShareApproval>,
        mut is_thread_valid: F,
        now_ms: i64,
    ) -> Result<PromotionResult, AndroidShareQueueError>
    where
        F: FnMut(&str) -> bool,
    {
        let mut expired_entries = Vec::new();
        let mut skipped_settled = Vec::new();

        loop {
            let dev = device_id.to_string();
            let root = self.policy.project_root.as_str().to_string();
            let share_clone = active_share.clone();

            let (expired_batch, head_opt) = self
                .storage
                .write::<_, StorageError, _>(move |conn| {
                    let tx = conn.transaction()?;
                    let (expired, rows) =
                        load_reconciled_state(&tx, &dev, &root, share_clone.as_ref(), now_ms)?;
                    tx.commit()?;
                    Ok((expired, rows.into_iter().next()))
                })
                .await?;

            for row in expired_batch {
                expired_entries.push(row_to_resolved(&row, QueueEntryStatus::Expired, now_ms));
            }

            let Some(head) = head_opt else {
                return Ok(PromotionResult {
                    device_id: device_id.to_string(),
                    expired: expired_entries,
                    skipped_settled,
                    promoted: None,
                    reservation_id: None,
                });
            };

            if head.status == "claimed" {
                return Ok(PromotionResult {
                    device_id: device_id.to_string(),
                    expired: expired_entries,
                    skipped_settled,
                    promoted: None,
                    reservation_id: None,
                });
            }

            let valid = is_thread_valid(&head.thread_id);
            let dev = device_id.to_string();
            let root = self.policy.project_root.as_str().to_string();
            let share_clone = active_share.clone();
            let head_entry_id = head.entry_id.clone();
            let head_status = head.status.clone();
            let head_res_id = head.reservation_id.clone();

            enum Step {
                Retry(Vec<QueueRow>, Option<QueueRow>),
                Done(Vec<QueueRow>, Option<(QueueRow, String)>),
            }

            let step: Step = self
                .storage
                .write::<_, StorageError, _>(move |conn| {
                    let tx = conn.transaction()?;
                    let (timed_out, rows) =
                        load_reconciled_state(&tx, &dev, &root, share_clone.as_ref(), now_ms)?;
                    let Some(current) = rows.into_iter().next() else {
                        tx.commit()?;
                        return Ok(Step::Retry(timed_out, None));
                    };
                    if current.entry_id != head_entry_id
                        || current.status != head_status
                        || current.reservation_id != head_res_id
                    {
                        tx.commit()?;
                        return Ok(Step::Retry(timed_out, None));
                    }
                    if !valid {
                        tx.execute(
                            "DELETE FROM android_share_wait_queue WHERE entry_id = ?1",
                            params![current.entry_id],
                        )?;
                        tx.commit()?;
                        return Ok(Step::Retry(timed_out, Some(current)));
                    }
                    if current.status != "waiting" {
                        tx.commit()?;
                        return Ok(Step::Done(timed_out, None));
                    }
                    let Some(share) = share_clone else {
                        tx.commit()?;
                        return Ok(Step::Done(timed_out, None));
                    };
                    let deadline = (now_ms + CLAIM_TIMEOUT_MS).min(share.expires_at_ms);
                    if !(deadline > now_ms && deadline > current.created_at) {
                        tx.commit()?;
                        return Ok(Step::Done(timed_out, None));
                    }
                    let reservation_id = Uuid::new_v4().to_string();
                    let offered: Option<QueueRow> = tx
                        .query_row(
                            &format!(
                                "UPDATE android_share_wait_queue
                                 SET status = 'claiming', reservation_id = ?1,
                                     approval_id = ?2, session_expires_at = ?3, claim_expires_at = ?4
                                 WHERE entry_id = ?5 AND status = 'waiting' AND NOT EXISTS (
                                     SELECT 1 FROM android_share_revoked_approvals
                                     WHERE device_id = ?6 AND approval_id = ?2
                                 ) RETURNING {SELECT_COLS}"
                            ),
                            params![
                                reservation_id,
                                share.approval_id,
                                share.expires_at_ms,
                                deadline,
                                current.entry_id,
                                dev
                            ],
                            map_row,
                        )
                        .optional()?;
                    tx.commit()?;
                    Ok(Step::Done(
                        timed_out,
                        offered.map(|row| (row, reservation_id)),
                    ))
                })
                .await?;

            match step {
                Step::Retry(timed_out, skipped) => {
                    for row in timed_out {
                        expired_entries.push(row_to_resolved(
                            &row,
                            QueueEntryStatus::Expired,
                            now_ms,
                        ));
                    }
                    if let Some(sk) = skipped {
                        skipped_settled.push(row_to_resolved(
                            &sk,
                            QueueEntryStatus::SkippedSettled,
                            now_ms,
                        ));
                    }
                }
                Step::Done(timed_out, promoted) => {
                    for row in timed_out {
                        expired_entries.push(row_to_resolved(
                            &row,
                            QueueEntryStatus::Expired,
                            now_ms,
                        ));
                    }
                    let (promoted_entry, res_id) = match promoted {
                        Some((row, rid)) => (Some(row_to_entry(&row, 1)), Some(rid)),
                        None => (None, None),
                    };
                    return Ok(PromotionResult {
                        device_id: device_id.to_string(),
                        expired: expired_entries,
                        skipped_settled,
                        promoted: promoted_entry,
                        reservation_id: res_id,
                    });
                }
            }
        }
    }

    /// Claims an active 90 s offer. Rejects if expired, disconnected during claim,
    /// revoked, or mismatched `reservation_id`.
    pub async fn claim(
        &self,
        device_id: &str,
        thread_id: &str,
        reservation_id: &str,
        active_share: Option<ActiveShareApproval>,
        now_ms: i64,
    ) -> Result<AndroidShareReservation, AndroidShareQueueError> {
        let dev = device_id.to_string();
        let tid = thread_id.to_string();
        let rid = reservation_id.to_string();
        let root = self.policy.project_root.as_str().to_string();

        let res: Result<AndroidShareReservation, AndroidShareQueueError> = self
            .storage
            .write::<_, StorageError, _>(move |conn| {
                let tx = conn.transaction()?;
                // Reconcile expiry and durable revocations first WITHOUT revoking a newer head
                // if this callback carries a stale reservation_id or stale active_share.
                let (_expired, rows) = load_base_state_tx(&tx, &dev, &root, now_ms)?;
                let head = rows.first();
                let Some(head) = head else {
                    tx.commit()?;
                    return Ok(Err(AndroidShareQueueError::ReservationConflict {
                        device_id: dev,
                        owner_thread_id: None,
                        reason: "No matching outstanding offer.".to_string(),
                    }));
                };
                if head.status != "claiming"
                    || head.thread_id != tid
                    || head.reservation_id.as_deref() != Some(rid.as_str())
                {
                    let owner = if head.status != "waiting" {
                        Some(head.thread_id.clone())
                    } else {
                        None
                    };
                    tx.commit()?;
                    return Ok(Err(AndroidShareQueueError::ReservationConflict {
                        device_id: dev,
                        owner_thread_id: owner,
                        reason: "No matching outstanding offer.".to_string(),
                    }));
                }
                // Now that we know this claim targets the exact current offer, verify live share
                // continuity (disconnect during claim interrupts ONLY this approval).
                let matches_live = active_share.as_ref().is_some_and(|share| {
                    head.approval_id.as_deref() == Some(share.approval_id.as_str())
                        && head.session_expires_at == Some(share.expires_at_ms)
                        && share.expires_at_ms > now_ms
                });
                if !matches_live {
                    if let Some(app) = head.approval_id.as_deref() {
                        interrupt_approval_tx(&tx, now_ms, &dev, app, head.session_expires_at)?;
                    } else {
                        interrupt_tx(&tx, now_ms, Some(&dev))?;
                    }
                    tx.commit()?;
                    return Ok(Err(AndroidShareQueueError::ReservationConflict {
                        device_id: dev,
                        owner_thread_id: None,
                        reason: "Sharing session disconnected or changed before claim.".to_string(),
                    }));
                }
                let claimed: Option<QueueRow> = tx
                    .query_row(
                        &format!(
                            "UPDATE android_share_wait_queue
                             SET status = 'claimed', claimed_at = ?1, claim_expires_at = NULL
                             WHERE reservation_id = ?2 AND status = 'claiming' AND NOT EXISTS (
                                 SELECT 1 FROM android_share_revoked_approvals
                                 WHERE device_id = ?3 AND approval_id = android_share_wait_queue.approval_id
                             ) RETURNING {SELECT_COLS}"
                        ),
                        params![now_ms, rid, dev],
                        map_row,
                    )
                    .optional()?;
                let Some(claimed) = claimed else {
                    tx.commit()?;
                    return Ok(Err(AndroidShareQueueError::ReservationConflict {
                        device_id: dev,
                        owner_thread_id: None,
                        reason: "Offer was revoked before claim.".to_string(),
                    }));
                };
                tx.commit()?;
                Ok(Ok(row_to_reservation(&claimed, None)))
            })
            .await?;
        res
    }

    /// Releases a claimed reservation. Clean release/settlement deletes the row;
    /// interruption/disconnect/revocation records durable revocation and requeues at head.
    pub async fn release(
        &self,
        device_id: &str,
        thread_id: &str,
        reservation_id: Option<&str>,
        reason: AndroidShareCloseReason,
        active_share: Option<ActiveShareApproval>,
        now_ms: i64,
    ) -> Result<Option<AndroidShareReservation>, AndroidShareQueueError> {
        let dev = device_id.to_string();
        let tid = thread_id.to_string();
        let rid = reservation_id.map(str::to_string);
        let root = self.policy.project_root.as_str().to_string();

        let out = self
            .storage
            .write::<_, StorageError, _>(move |conn| {
                let tx = conn.transaction()?;
                let (_expired, rows) = load_base_state_tx(&tx, &dev, &root, now_ms)?;
                let Some(owner) = rows.first() else {
                    tx.commit()?;
                    return Ok(None);
                };
                if owner.status != "claimed"
                    || owner.thread_id != tid
                    || (rid.is_some() && owner.reservation_id != rid)
                {
                    tx.commit()?;
                    return Ok(None);
                }
                let _ = active_share;
                if matches!(
                    reason,
                    AndroidShareCloseReason::Released | AndroidShareCloseReason::ThreadSettled
                ) {
                    tx.execute(
                        "DELETE FROM android_share_wait_queue WHERE reservation_id = ?1",
                        params![owner.reservation_id],
                    )?;
                } else if let Some(app) = owner.approval_id.as_deref() {
                    interrupt_approval_tx(&tx, now_ms, &dev, app, owner.session_expires_at)?;
                } else {
                    interrupt_tx(&tx, now_ms, Some(&dev))?;
                }
                tx.commit()?;
                Ok(Some(row_to_reservation(owner, Some(fmt_ms(now_ms)))))
            })
            .await?;
        Ok(out)
    }

    /// Durably revokes any active claim or offer on `device_id`.
    pub async fn revoke_device(
        &self,
        device_id: &str,
        reservation_id: Option<&str>,
        now_ms: i64,
    ) -> Result<RevokeResult, AndroidShareQueueError> {
        let dev = device_id.to_string();
        let rid = reservation_id.map(str::to_string);
        let root = self.policy.project_root.as_str().to_string();

        let out = self
            .storage
            .write::<_, StorageError, _>(move |conn| {
                let tx = conn.transaction()?;
                let row: Option<QueueRow> = tx
                    .query_row(
                        &format!(
                            "SELECT {SELECT_COLS} FROM android_share_wait_queue
                             WHERE device_id = ?1 AND project_root = ?2 AND status <> 'waiting'"
                        ),
                        params![dev, root],
                        map_row,
                    )
                    .optional()?;
                let Some(row) = row else {
                    tx.commit()?;
                    return Ok(RevokeResult {
                        revoked_reservation: None,
                        cleared_claim_entry: None,
                    });
                };
                if rid.is_some() && row.reservation_id != rid {
                    tx.commit()?;
                    return Ok(RevokeResult {
                        revoked_reservation: None,
                        cleared_claim_entry: None,
                    });
                }
                interrupt_tx(&tx, now_ms, Some(&dev))?;
                tx.commit()?;

                let revoked_reservation = if row.status == "claimed" {
                    Some(row_to_reservation(&row, Some(fmt_ms(now_ms))))
                } else {
                    None
                };
                let cleared_claim_entry = if row.status == "claiming" {
                    if row.claim_expires_at.is_some_and(|exp| exp <= now_ms) {
                        Some(row_to_resolved(&row, QueueEntryStatus::Expired, now_ms))
                    } else {
                        let mut e = row_to_entry(&row, 1);
                        e.status = QueueEntryStatus::Waiting;
                        e.claim_expires_at = None;
                        Some(e)
                    }
                } else {
                    None
                };
                Ok(RevokeResult {
                    revoked_reservation,
                    cleared_claim_entry,
                })
            })
            .await?;
        Ok(out)
    }
    /// Atomically records `(device_id, approval_id)` in `android_share_revoked_approvals`
    /// and interrupts ONLY queue rows belonging to that exact `approval_id` (never touching
    /// a newer replacement approval on the same device).
    pub async fn revoke_approval(
        &self,
        device_id: &str,
        approval_id: &str,
        expires_at_ms: i64,
        now_ms: i64,
    ) -> Result<RevokeResult, AndroidShareQueueError> {
        let dev = device_id.to_string();
        let app = approval_id.to_string();
        let root = self.policy.project_root.as_str().to_string();

        let out = self
            .storage
            .write::<_, StorageError, _>(move |conn| {
                let tx = conn.transaction()?;
                let row: Option<QueueRow> = tx
                    .query_row(
                        &format!(
                            "SELECT {SELECT_COLS} FROM android_share_wait_queue
                             WHERE device_id = ?1 AND project_root = ?2
                               AND approval_id = ?3 AND status <> 'waiting'"
                        ),
                        params![dev, root, app],
                        map_row,
                    )
                    .optional()?;
                interrupt_approval_tx(&tx, now_ms, &dev, &app, Some(expires_at_ms))?;
                tx.commit()?;

                let Some(row) = row else {
                    return Ok(RevokeResult {
                        revoked_reservation: None,
                        cleared_claim_entry: None,
                    });
                };
                let revoked_reservation = if row.status == "claimed" {
                    Some(row_to_reservation(&row, Some(fmt_ms(now_ms))))
                } else {
                    None
                };
                let cleared_claim_entry = if row.status == "claiming" {
                    if row.claim_expires_at.is_some_and(|exp| exp <= now_ms) {
                        Some(row_to_resolved(&row, QueueEntryStatus::Expired, now_ms))
                    } else {
                        let mut e = row_to_entry(&row, 1);
                        e.status = QueueEntryStatus::Waiting;
                        e.claim_expires_at = None;
                        Some(e)
                    }
                } else {
                    None
                };
                Ok(RevokeResult {
                    revoked_reservation,
                    cleared_claim_entry,
                })
            })
            .await?;
        Ok(out)
    }
}

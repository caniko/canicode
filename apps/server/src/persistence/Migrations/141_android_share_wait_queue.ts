import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Only live requests are stored. Claiming and owning consume the same exclusive slot.
  yield* sql`
    CREATE TABLE android_share_wait_queue (
      fifo_order INTEGER PRIMARY KEY AUTOINCREMENT,
      entry_id TEXT NOT NULL UNIQUE,
      device_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      project_root TEXT NOT NULL,
      reason TEXT,
      created_at INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'claiming', 'claimed')),
      reservation_id TEXT UNIQUE,
      approval_id TEXT,
      session_expires_at INTEGER,
      claim_expires_at INTEGER,
      claimed_at INTEGER,
      UNIQUE (device_id, thread_id),
      CHECK (
        (status = 'waiting' AND reservation_id IS NULL AND approval_id IS NULL
          AND session_expires_at IS NULL AND claim_expires_at IS NULL AND claimed_at IS NULL)
        OR
        (status <> 'waiting' AND reservation_id IS NOT NULL AND approval_id IS NOT NULL
          AND session_expires_at IS NOT NULL AND (
            (status = 'claiming' AND claimed_at IS NULL AND claim_expires_at IS NOT NULL
              AND claim_expires_at > created_at AND claim_expires_at <= session_expires_at)
            OR
            (status = 'claimed' AND claimed_at IS NOT NULL AND claim_expires_at IS NULL
              AND claimed_at < session_expires_at)
          ))
      )
    )
  `;
  yield* sql`
    CREATE INDEX idx_android_share_fifo
      ON android_share_wait_queue (device_id, created_at, fifo_order)
  `;
  yield* sql`
    CREATE UNIQUE INDEX idx_android_share_exclusive
      ON android_share_wait_queue (device_id) WHERE status <> 'waiting'
  `;
  // A delayed callback must not re-offer a revoked approval, even after its waiter cancels.
  yield* sql`
    CREATE TABLE android_share_revoked_approvals (
      device_id TEXT NOT NULL,
      approval_id TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      PRIMARY KEY (device_id, approval_id)
    ) WITHOUT ROWID
  `;
});

import type { DeviceId, ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import { SecureRandom } from "effect/crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";

import {
  ANDROID_SHARE_CLAIM_TIMEOUT_MS,
  AndroidShareQueueEntryId,
  AndroidShareReservationId,
  type AndroidSharePolicy,
} from "../../../../packages/contracts/src/androidShare.ts";
import {
  AndroidShareDeviceUnavailableError,
  AndroidSharePolicyMismatchError,
  AndroidShareQueueService,
  AndroidShareQueueStoreError,
  AndroidShareReservationConflictError,
  type AndroidShareCloseReason,
  type AndroidShareEnqueueResult,
  type AndroidSharePromotionResult,
  type AndroidShareQueueEntry,
  type AndroidShareQueueServiceShape,
  type AndroidShareReservation,
  type AndroidShareThreadEligibilityCheck,
} from "./androidShareContracts.ts";

export interface Options {
  readonly policy: AndroidSharePolicy;
  /** Local live state only. Use a fresh, non-secret ID per user approval, not an auth token. */
  readonly activeShare: (deviceId: DeviceId) => { approvalId: string; expiresAt: string } | null;
  /** Resolve the actual thread, returning null for missing, archived or settled threads. */
  readonly threadProjectRoot: (threadId: ThreadId) => Effect.Effect<string | null>;
}

type Device = { deviceId: DeviceId; now?: number }; // UTC epoch milliseconds, defaults to Effect Clock
type ByReservation = Device & { reservationId: AndroidShareReservationId };
type Input<K extends keyof AndroidShareQueueServiceShape> = Parameters<
  AndroidShareQueueServiceShape[K]
>[0];
type Row = {
  fifo_order: number;
  entry_id: AndroidShareQueueEntryId;
  device_id: DeviceId;
  thread_id: ThreadId;
  project_root: string;
  reason: string | null;
  created_at: number;
} & (
  | { status: "waiting"; reservation_id: null; claim_expires_at: null }
  | {
      status: "claiming";
      reservation_id: AndroidShareReservationId;
      claim_expires_at: number;
      approval_id: string;
      session_expires_at: number;
    }
  | {
      status: "claimed";
      reservation_id: AndroidShareReservationId;
      claim_expires_at: null;
      approval_id: string;
      session_expires_at: number;
      claimed_at: number;
    }
);

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const entry = (row: Row, position: number): AndroidShareQueueEntry => ({
  entryId: row.entry_id,
  deviceId: row.device_id,
  threadId: row.thread_id,
  projectRoot: row.project_root,
  reason: row.reason,
  status: row.status,
  fifoOrder: row.fifo_order,
  position,
  requestedAt: iso(row.created_at),
  claimExpiresAt: row.claim_expires_at === null ? null : iso(row.claim_expires_at),
  resolvedAt: null,
});
const resolved = (
  row: Row,
  status: "expired" | "cancelled" | "skipped_settled",
  now: number,
): AndroidShareQueueEntry => ({
  ...entry(row, 1),
  status,
  position: null,
  resolvedAt: iso(now),
});
const reservation = (
  row: Row & { status: "claimed" },
  revokedAt: string | null = null,
): AndroidShareReservation => ({
  reservationId: row.reservation_id,
  deviceId: row.device_id,
  threadId: row.thread_id,
  projectRoot: row.project_root,
  claimedAt: iso(row.claimed_at),
  expiresAt: iso(row.session_expires_at),
  revokedAt,
});

/** Construct once per server, after migrations and before accepting device requests. */
export const make = Effect.fn("AndroidShareQueue.make")(function* ({
  policy,
  activeShare,
  threadProjectRoot,
}: Options) {
  const sql = yield* SqlClient.SqlClient;
  const store = <A>(operation: string, effect: Effect.Effect<A, SqlError>) =>
    sql
      .withTransaction(effect)
      .pipe(Effect.mapError((cause) => new AndroidShareQueueStoreError({ operation, cause })));
  const authorize = Effect.fnUntraced(function* ({
    deviceId,
    threadId,
    projectRoot,
  }: Input<"enqueue">) {
    if (
      projectRoot !== policy.projectRoot ||
      (yield* threadProjectRoot(threadId)) !== policy.projectRoot
    ) {
      return yield* new AndroidSharePolicyMismatchError({
        deviceId,
        expectedProjectLabel: policy.projectLabel,
        reason: "The thread is not eligible for this project.",
      });
    }
  });
  const interrupt = Effect.fnUntraced(function* (at: number, deviceId?: DeviceId) {
    const scope = deviceId === undefined ? sql`1` : sql`device_id = ${deviceId}`;
    yield* sql`
      INSERT OR IGNORE INTO android_share_revoked_approvals (device_id, approval_id, expires_at)
      SELECT device_id, approval_id, session_expires_at FROM android_share_wait_queue
      WHERE ${scope} AND status <> 'waiting'
    `;
    // A timeout consumes the offer; only unfinished work keeps its original place.
    yield* sql`DELETE FROM android_share_wait_queue WHERE ${scope} AND claim_expires_at <= ${at}`;
    yield* sql`
      UPDATE android_share_wait_queue SET status = 'waiting', reservation_id = NULL,
        approval_id = NULL, session_expires_at = NULL, claimed_at = NULL, claim_expires_at = NULL
      WHERE ${scope} AND status <> 'waiting'
    `;
  });
  const onServerStartupRecovery = ({ now }: { now?: number } = {}) =>
    store(
      "recover",
      Effect.gen(function* () {
        const at = now ?? (yield* Clock.currentTimeMillis);
        yield* interrupt(at);
        yield* sql`DELETE FROM android_share_revoked_approvals WHERE expires_at <= ${at}`;
      }),
    );
  yield* onServerStartupRecovery();

  // Read and mutate one device in a single SQLite transaction. No eligibility callbacks under lock.
  const state = Effect.fnUntraced(function* ({ deviceId, now }: Device, all = false) {
    const at = now ?? (yield* Clock.currentTimeMillis);
    const expired = yield* sql<Row>`
      DELETE FROM android_share_wait_queue WHERE device_id = ${deviceId}
        AND project_root = ${policy.projectRoot} AND claim_expires_at <= ${at} RETURNING *
    `;
    const rows = yield* sql<Row>`
      SELECT * FROM android_share_wait_queue WHERE device_id = ${deviceId} AND project_root = ${policy.projectRoot}
      ORDER BY created_at, fifo_order LIMIT ${all ? -1 : 1}
    `;
    const head = rows[0];
    if (!head || head.status === "waiting") return { at, expired, rows };
    const share = activeShare(deviceId);
    if (
      head.approval_id !== share?.approvalId ||
      head.session_expires_at !== Date.parse(share.expiresAt) ||
      head.session_expires_at <= at
    ) {
      yield* interrupt(at, deviceId);
      return {
        at,
        expired,
        rows: [
          { ...head, status: "waiting" as const, reservation_id: null, claim_expires_at: null },
          ...rows.slice(1),
        ],
      };
    }
    return { at, expired, rows };
  });
  const getSnapshot = (input: Device) =>
    store(
      "snapshot",
      Effect.gen(function* () {
        const { rows } = yield* state(input, true);
        const head = rows[0];
        const owner = head?.status === "claimed" ? reservation(head) : null;
        const queue = (owner ? rows.slice(1) : rows).map((row, i) => entry(row, i + 1));
        return {
          queue,
          reservation: owner,
          offeredReservationId: head?.status === "claiming" ? head.reservation_id : null,
        };
      }),
    );

  const enqueue = Effect.fn("AndroidShareQueue.enqueue")(function* (
    input: Input<"enqueue"> & Device,
  ) {
    yield* authorize(input);
    return yield* store(
      "enqueue",
      Effect.gen(function* (): Effect.fn.Return<AndroidShareEnqueueResult, SqlError> {
        const { at, rows } = yield* state(input, true);
        const owner = rows[0]?.status === "claimed" ? rows[0] : null;
        const length = rows.length - (owner ? 1 : 0);
        if (owner?.thread_id === input.threadId)
          return { status: "already_owner", reservation: reservation(owner), queueLength: length };
        const i = rows.findIndex((r) => r.thread_id === input.threadId);
        const existing = rows[i];
        if (existing) {
          const position = i + 1 - (owner ? 1 : 0);
          if (existing.status === "claiming")
            return {
              status: "ready_to_claim",
              entry: entry(existing, 1),
              position: 1,
              queueLength: length,
              claimExpiresAt: iso(existing.claim_expires_at),
            };
          return {
            status: "already_queued",
            entry: entry(existing, position),
            position,
            queueLength: length,
          };
        }
        // Do not jump the line if the wall clock moved backwards.
        const created = Math.max(at, rows.at(-1)?.created_at ?? at);
        const [row] = yield* sql<Row>`
          INSERT INTO android_share_wait_queue (entry_id, device_id, thread_id, project_root, reason, created_at)
          VALUES (${AndroidShareQueueEntryId.make(SecureRandom.uuidV4Unsafe())}, ${input.deviceId}, ${input.threadId},
            ${policy.projectRoot}, ${input.reason ?? null}, ${created}) RETURNING *
        `;
        return {
          status: "queued",
          entry: entry(row!, length + 1),
          position: length + 1,
          queueLength: length + 1,
        };
      }),
    );
  });
  const cancel = (input: Input<"cancel"> & Device) =>
    store(
      "cancel",
      Effect.gen(function* () {
        const { rows, at } = yield* state(input, true);
        const [row] = yield* sql<Row>`
          DELETE FROM android_share_wait_queue WHERE device_id = ${input.deviceId}
            AND thread_id = ${input.threadId} AND project_root = ${policy.projectRoot}
            AND status <> 'claimed' RETURNING *
        `;
        return {
          cancelled: !!row,
          entry: row ? resolved(row, "cancelled", at) : null,
          queueLength: rows.length - (rows[0]?.status === "claimed" ? 1 : 0) - (row ? 1 : 0),
        };
      }),
    );

  const schedule = Effect.fnUntraced(function* (
    input: Device & {
      isThreadValid: AndroidShareThreadEligibilityCheck;
      offer: boolean;
      entryId?: AndroidShareQueueEntryId;
      sessionExpiresAt?: string | null;
    },
  ) {
    const { deviceId, entryId } = input;
    const expired: AndroidShareQueueEntry[] = [];
    const skippedSettled: AndroidShareQueueEntry[] = [];
    const result = { deviceId, expired, skippedSettled, promoted: null, reservationId: null };
    while (true) {
      const before = yield* store("select", state(input));
      for (const row of before.expired) expired.push(resolved(row, "expired", before.at));
      const head = before.rows[0];
      if (!head || head.status === "claimed" || (entryId && head.entry_id !== entryId))
        return result;
      const valid =
        (yield* threadProjectRoot(head.thread_id)) === policy.projectRoot &&
        (yield* input.isThreadValid(head.thread_id));
      // Cancellation, re-enrollment, timeout or a competing promotion may win during the check.
      const next = yield* store(
        "promote",
        Effect.gen(function* () {
          const { rows, at, expired: timedOut } = yield* state(input);
          for (const row of timedOut) expired.push(resolved(row, "expired", at));
          const current = rows[0];
          if (
            current?.entry_id !== head.entry_id ||
            current.status !== head.status ||
            current.reservation_id !== head.reservation_id
          )
            return null;
          if (!valid) {
            yield* sql`DELETE FROM android_share_wait_queue WHERE entry_id = ${current.entry_id}`;
            skippedSettled.push(resolved(current, "skipped_settled", at));
            return null;
          }
          if (current.status !== "waiting") return result;
          if (!input.offer) return { ...result, promoted: entry(current, 1) };
          const share = activeShare(deviceId);
          if (!share) return result;
          const until = Date.parse(share.expiresAt);
          if (
            input.sessionExpiresAt !== undefined &&
            (!input.sessionExpiresAt || Date.parse(input.sessionExpiresAt) !== until)
          )
            return result;
          // Only the live share's own expiry can shorten the fixed claim window.
          const deadline = Math.min(at + ANDROID_SHARE_CLAIM_TIMEOUT_MS, until);
          if (!(deadline > at && deadline > current.created_at)) return result;
          const reservationId = AndroidShareReservationId.make(SecureRandom.uuidV4Unsafe());
          const [offered] = yield* sql<Row>`
            UPDATE android_share_wait_queue SET status = 'claiming', reservation_id = ${reservationId},
              approval_id = ${share.approvalId}, session_expires_at = ${until}, claim_expires_at = ${deadline}
            WHERE entry_id = ${current.entry_id} AND status = 'waiting' AND NOT EXISTS (
              SELECT 1 FROM android_share_revoked_approvals
              WHERE device_id = ${deviceId} AND approval_id = ${share.approvalId}
            ) RETURNING *
          `;
          return offered ? { ...result, promoted: entry(offered, 1), reservationId } : result;
        }),
      );
      if (next !== null) return next;
    }
  });
  const selectNextEligible = (
    input: Device & { isThreadValid: AndroidShareThreadEligibilityCheck },
  ) => schedule({ ...input, offer: false }).pipe(Effect.map((result) => result.promoted));
  const offerReservation = (input: Device & { entryId: AndroidShareQueueEntryId }) =>
    schedule({ ...input, offer: true, isThreadValid: () => Effect.succeed(true) }).pipe(
      Effect.map(({ promoted, reservationId }) =>
        promoted && reservationId ? { entry: promoted, reservationId } : null,
      ),
    );
  const promoteNext: AndroidShareQueueServiceShape["promoteNext"] = (input) =>
    schedule({ ...input, offer: true, isThreadValid: input.isThreadEligible });
  const sweepExpiredClaims = Effect.fn("AndroidShareQueue.sweep")(function* (
    input: Input<"sweepExpiredClaims">,
  ) {
    const devices = yield* store(
      "devices",
      sql<{
        device_id: DeviceId;
      }>`SELECT DISTINCT device_id FROM android_share_wait_queue WHERE project_root = ${policy.projectRoot}`,
    );
    const results: AndroidSharePromotionResult[] = [];
    for (const { device_id: deviceId } of devices) {
      const sessionExpiresAt = yield* input.getSessionExpiresAt(deviceId);
      const result = yield* schedule({
        deviceId,
        sessionExpiresAt,
        offer: true,
        isThreadValid: input.isThreadEligible,
      });
      if (result.promoted || result.expired.length || result.skippedSettled.length)
        results.push(result);
    }
    return results;
  });

  const claimReservation = Effect.fn("AndroidShareQueue.claim")(function* (
    input: (ByReservation & { threadId: ThreadId }) | Input<"claim">,
  ) {
    const { deviceId, threadId } = input;
    yield* authorize({
      deviceId,
      threadId,
      projectRoot: "projectRoot" in input ? input.projectRoot : policy.projectRoot,
    });
    const result = yield* store(
      "claim",
      Effect.gen(function* () {
        const { rows, at } = yield* state(input);
        const head = rows[0];
        if (
          head?.status !== "claiming" ||
          head.thread_id !== threadId ||
          ("reservationId" in input && input.reservationId !== head.reservation_id)
        ) {
          return new AndroidShareReservationConflictError({
            deviceId,
            ownerThreadId: head && head.status !== "waiting" ? head.thread_id : null,
            reason: "No matching outstanding offer.",
          });
        }
        if (
          "sessionExpiresAt" in input &&
          Date.parse(input.sessionExpiresAt) !== head.session_expires_at
        ) {
          return new AndroidShareDeviceUnavailableError({
            deviceId,
            lifecycleState: "interrupted",
            reason: "Sharing session changed.",
          });
        }
        const [claimed] = yield* sql<Row & { status: "claimed" }>`
          UPDATE android_share_wait_queue SET status = 'claimed', claimed_at = ${at}, claim_expires_at = NULL
          WHERE reservation_id = ${head.reservation_id} RETURNING *
        `;
        return reservation(claimed!);
      }),
    );
    if ("_tag" in result) return yield* result;
    return result;
  });
  const releaseReservation = (
    input: (ByReservation & { outcome: AndroidShareCloseReason }) | Input<"release">,
  ) =>
    store(
      "release",
      Effect.gen(function* () {
        const { rows, at } = yield* state(input);
        const owner = rows[0];
        if (
          owner?.status !== "claimed" ||
          ("threadId" in input && owner.thread_id !== input.threadId) ||
          (input.reservationId !== undefined && input.reservationId !== owner.reservation_id)
        )
          return null;
        const reason = "outcome" in input ? input.outcome : input.reason;
        if (reason === "released" || reason === "thread_settled") {
          yield* sql`DELETE FROM android_share_wait_queue WHERE reservation_id = ${owner.reservation_id}`;
        } else {
          yield* interrupt(at, input.deviceId);
        }
        return reservation(owner, iso(at));
      }),
    );
  const revoke = (input: Device & { reservationId?: AndroidShareReservationId }) =>
    store(
      "revoke",
      Effect.gen(function* () {
        const at = input.now ?? (yield* Clock.currentTimeMillis);
        const [row] = yield* sql<Row>`
          SELECT * FROM android_share_wait_queue WHERE device_id = ${input.deviceId}
            AND project_root = ${policy.projectRoot} AND status <> 'waiting'
        `;
        if (
          !row ||
          (input.reservationId !== undefined && row.reservation_id !== input.reservationId)
        ) {
          return { revokedReservation: null, clearedClaimEntry: null };
        }
        yield* interrupt(at, input.deviceId);
        return {
          revokedReservation: row.status === "claimed" ? reservation(row, iso(at)) : null,
          clearedClaimEntry:
            row.status === "claiming"
              ? row.claim_expires_at <= at
                ? resolved(row, "expired", at)
                : { ...entry(row, 1), status: "waiting" as const, claimExpiresAt: null }
              : null,
        };
      }),
    );
  return {
    enqueue,
    cancel,
    selectNextEligible,
    offerReservation,
    claimReservation: (input: ByReservation & { threadId: ThreadId }) => claimReservation(input),
    releaseReservation: (input: ByReservation & { outcome: AndroidShareCloseReason }) =>
      releaseReservation(input),
    requeueInterrupted: (input: ByReservation) => revoke(input),
    onServerStartupRecovery,
    getSnapshot,
    claim: (input: Input<"claim">) => claimReservation(input),
    release: (input: Input<"release">) => releaseReservation(input),
    revokeDevice: (input: Input<"revokeDevice">) => revoke(input),
    promoteNext,
    sweepExpiredClaims,
    getActiveReservation: (deviceId: DeviceId) =>
      store("getActiveReservation", state({ deviceId })).pipe(
        Effect.map(({ rows }) => (rows[0]?.status === "claimed" ? reservation(rows[0]) : null)),
      ),
    listQueue: (deviceId: DeviceId) => getSnapshot({ deviceId }).pipe(Effect.map((s) => s.queue)),
  };
});

export const layer = (options: Options) => Layer.effect(AndroidShareQueueService, make(options));

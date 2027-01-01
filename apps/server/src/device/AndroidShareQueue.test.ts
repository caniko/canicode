import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { DeviceId, ThreadId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import migrate from "../persistence/Migrations/141_android_share_wait_queue.ts";
import * as Queue from "./AndroidShareQueue.ts";

const deviceId = DeviceId.make("phone");
const second = DeviceId.make("second");
const a = ThreadId.make("a");
const b = ThreadId.make("b");
const c = ThreadId.make("c");
const projectRoot = "/projects/sample";
const expiresAt = "1970-01-01T00:30:00.000Z";
const eligible = () => Effect.succeed(true);
const promote = { deviceId, sessionExpiresAt: expiresAt, isThreadEligible: eligible };
const wait = (threadId: ThreadId, phone = deviceId) => ({ threadId, deviceId: phone, projectRoot });
const memory = NodeSqliteClient.layer({ filename: ":memory:" });

function fixture() {
  const share = { approvalId: "first", expiresAt };
  const projects = new Map<ThreadId, string>();
  const options: Queue.Options = {
    policy: {
      projectRoot,
      projectLabel: "Veyr",
      peerId: "phone",
      model: "Android",
      phoneAddress: "10.0.0.1",
      proxyAddress: "10.0.0.2",
      serverAddress: "10.0.0.3",
      origin: "https://server.example",
      sessionDurationSeconds: 1800,
    },
    activeShare: () => share,
    threadProjectRoot: (id) => Effect.succeed(projects.get(id) ?? projectRoot),
  };
  return { share, projects, options };
}

const setup = Effect.gen(function* () {
  yield* migrate;
  const { share, projects, options } = fixture();
  const queue = yield* Queue.make(options);
  return { queue, share, projects };
});

describe("AndroidShareQueue", () => {
  it.effect(
    "orders equal timestamps by sequence and keeps duplicate wait, offer and owner positions stable",
    () =>
      Effect.gen(function* () {
        const { queue } = yield* setup;
        const first = yield* queue.enqueue({ ...wait(a), reason: "test" });
        yield* queue.enqueue(wait(b));
        const last = yield* queue.enqueue(wait(c));
        const duplicate = yield* queue.enqueue(wait(a));
        expect(first).toMatchObject({ status: "queued", position: 1 });
        expect(last).toMatchObject({ status: "queued", position: 3 });
        expect(duplicate).toMatchObject({
          status: "already_queued",
          position: 1,
          queueLength: 3,
          entry: { reason: "test" },
        });
        const entries = yield* queue.listQueue(deviceId);
        expect(entries.map((e) => [e.threadId, e.position])).toEqual([
          [a, 1],
          [b, 2],
          [c, 3],
        ]);
        expect(entries[0]!.fifoOrder).toBeLessThan(entries[1]!.fifoOrder);
        expect(
          yield* queue.offerReservation({ deviceId, entryId: entries[1]!.entryId }),
        ).toBeNull();
        const head = yield* queue.selectNextEligible({ deviceId, isThreadValid: eligible });
        expect(head).toEqual(entries[0]);
        const offer = yield* queue.offerReservation({ deviceId, entryId: head!.entryId });
        expect(yield* queue.enqueue(wait(a))).toMatchObject({
          status: "ready_to_claim",
          entry: offer!.entry,
        });
        const owner = yield* queue.claimReservation({
          deviceId,
          threadId: a,
          reservationId: offer!.reservationId,
        });
        expect(yield* queue.enqueue(wait(a))).toEqual({
          status: "already_owner",
          reservation: owner,
          queueLength: 2,
        });
        expect(yield* queue.enqueue(wait(b))).toMatchObject({
          status: "already_queued",
          position: 1,
        });
        expect((yield* queue.promoteNext(promote)).promoted).toBeNull();
        expect(yield* queue.release({ deviceId, threadId: b, reason: "released" })).toBeNull();
        expect(yield* queue.getActiveReservation(deviceId)).toEqual(owner);
        yield* queue.releaseReservation({
          deviceId,
          reservationId: owner.reservationId,
          outcome: "released",
        });
        expect((yield* queue.promoteNext(promote)).promoted?.threadId).toBe(b);
      }).pipe(Effect.provide(memory)),
  );

  it.effect(
    "requires explicit enrollment and rechecks both the caller and the thread's current project",
    () =>
      Effect.gen(function* () {
        const { queue, projects } = yield* setup;
        const claim = { ...wait(a), sessionExpiresAt: expiresAt };
        expect((yield* Effect.flip(queue.claim(claim)))._tag).toBe(
          "AndroidShareReservationConflictError",
        );
        expect(
          (yield* Effect.flip(queue.enqueue({ ...wait(b), projectRoot: "/other" })))._tag,
        ).toBe("AndroidSharePolicyMismatchError");
        projects.set(c, "/other");
        expect((yield* Effect.flip(queue.enqueue(wait(c))))._tag).toBe(
          "AndroidSharePolicyMismatchError",
        );
        yield* queue.enqueue(wait(a));
        yield* queue.enqueue(wait(b));
        yield* queue.promoteNext(promote);
        const reservationId = (yield* queue.getSnapshot({ deviceId })).offeredReservationId!;
        expect((yield* Effect.flip(queue.claim({ ...claim, projectRoot: "/other" })))._tag).toBe(
          "AndroidSharePolicyMismatchError",
        );
        expect(
          (yield* Effect.flip(queue.claimReservation({ deviceId, threadId: b, reservationId })))
            ._tag,
        ).toBe("AndroidShareReservationConflictError");
        projects.set(a, "/other");
        expect(
          (yield* Effect.flip(queue.claimReservation({ deviceId, threadId: a, reservationId })))
            ._tag,
        ).toBe("AndroidSharePolicyMismatchError");
        expect((yield* queue.promoteNext(promote)).promoted?.threadId).toBe(b);
      }).pipe(Effect.provide(memory)),
  );

  it.effect(
    "expires at exactly 90s and advances in the same sweep without renewing on a duplicate wait",
    () =>
      Effect.gen(function* () {
        const { queue } = yield* setup;
        yield* queue.enqueue(wait(a));
        yield* queue.enqueue(wait(b));
        const { promoted } = yield* queue.promoteNext(promote);
        expect(promoted?.claimExpiresAt).toBe("1970-01-01T00:01:30.000Z");
        const reservationId = (yield* queue.getSnapshot({ deviceId })).offeredReservationId!;
        yield* TestClock.adjust(89_999);
        expect(yield* queue.enqueue(wait(a))).toMatchObject({
          status: "ready_to_claim",
          claimExpiresAt: promoted!.claimExpiresAt,
        });
        yield* TestClock.adjust(1);
        const sweep = {
          isThreadEligible: eligible,
          getSessionExpiresAt: () => Effect.succeed(expiresAt),
        };
        expect(yield* queue.sweepExpiredClaims(sweep)).toMatchObject([
          {
            expired: [{ threadId: a, status: "expired", position: null }],
            promoted: { threadId: b, position: 1, claimExpiresAt: "1970-01-01T00:03:00.000Z" },
          },
        ]);
        expect(yield* queue.sweepExpiredClaims(sweep)).toEqual([]);
        expect(
          (yield* Effect.flip(queue.claimReservation({ deviceId, threadId: a, reservationId })))
            ._tag,
        ).toBe("AndroidShareReservationConflictError");
        expect((yield* queue.claim({ ...wait(b), sessionExpiresAt: expiresAt })).expiresAt).toBe(
          expiresAt,
        );
      }).pipe(Effect.provide(memory)),
  );

  it.effect(
    "bounds the offer by live sharing expiry and rejects a late claim even before a sweep",
    () =>
      Effect.gen(function* () {
        const { queue, share } = yield* setup;
        share.expiresAt = "1970-01-01T00:01:00.000Z";
        yield* queue.enqueue(wait(a));
        yield* queue.enqueue(wait(b));
        const current = { ...promote, sessionExpiresAt: share.expiresAt };
        expect((yield* queue.promoteNext(current)).promoted?.claimExpiresAt).toBe(share.expiresAt);
        yield* TestClock.adjust(60_000);
        expect(
          (yield* Effect.flip(queue.claim({ ...wait(a), sessionExpiresAt: share.expiresAt })))._tag,
        ).toBe("AndroidShareReservationConflictError");
        expect((yield* queue.promoteNext(current)).promoted).toBeNull();
        expect(yield* queue.listQueue(deviceId)).toMatchObject([
          { threadId: b, status: "waiting" },
        ]);
      }).pipe(Effect.provide(memory)),
  );

  it.effect("skips cancelled and settled threads, including settlement during an offer", () =>
    Effect.gen(function* () {
      const { queue } = yield* setup;
      for (const id of [a, b, c]) yield* queue.enqueue(wait(id));
      yield* queue.promoteNext(promote);
      expect(yield* queue.cancel({ deviceId, threadId: b })).toMatchObject({
        cancelled: true,
        queueLength: 2,
      });
      expect(yield* queue.cancel({ deviceId, threadId: b })).toMatchObject({
        cancelled: false,
        queueLength: 2,
      });
      const result = yield* queue.promoteNext({
        ...promote,
        isThreadEligible: (id) => Effect.succeed(id !== a),
      });
      expect(result.skippedSettled).toMatchObject([{ threadId: a, status: "skipped_settled" }]);
      expect(result.promoted).toMatchObject({ threadId: c, position: 1 });
    }).pipe(Effect.provide(memory)),
  );

  it.effect(
    "does not offer a stale selection after cancellation and re-enrollment during eligibility",
    () =>
      Effect.gen(function* () {
        const { queue } = yield* setup;
        yield* queue.enqueue(wait(a));
        yield* queue.enqueue(wait(b));
        const result = yield* queue.promoteNext({
          ...promote,
          isThreadEligible: (id) =>
            Effect.gen(function* () {
              if (id === a) {
                yield* queue.cancel({ deviceId, threadId: a });
                yield* queue.enqueue(wait(a));
              }
              return true;
            }).pipe(Effect.orDie),
        });
        expect(result.promoted?.threadId).toBe(b);
        expect(yield* queue.listQueue(deviceId)).toMatchObject([
          { threadId: b, status: "claiming" },
          { threadId: a, status: "waiting" },
        ]);
      }).pipe(Effect.provide(memory)),
  );

  it.effect("cannot delete an owner who claimed during a stale eligibility check", () =>
    Effect.gen(function* () {
      const { queue } = yield* setup;
      yield* queue.enqueue(wait(a));
      yield* queue.enqueue(wait(b));
      yield* queue.promoteNext(promote);
      const result = yield* queue.promoteNext({
        ...promote,
        isThreadEligible: () =>
          queue
            .claim({ ...wait(a), sessionExpiresAt: expiresAt })
            .pipe(Effect.orDie, Effect.as(false)),
      });
      expect(result.promoted).toBeNull();
      expect(result.skippedSettled).toEqual([]);
      expect((yield* queue.getActiveReservation(deviceId))?.threadId).toBe(a);
    }).pipe(Effect.provide(memory)),
  );

  it.effect("does not revive a timed-out offer when the device is revoked", () =>
    Effect.gen(function* () {
      const { queue, share } = yield* setup;
      yield* queue.enqueue(wait(a));
      yield* queue.enqueue(wait(b));
      yield* queue.promoteNext(promote);
      yield* TestClock.adjust(90_000);
      const revoked = yield* queue.revokeDevice({ deviceId, reason: "transport_closed" });
      expect(revoked.clearedClaimEntry?.status).toBe("expired");
      expect((yield* queue.promoteNext(promote)).promoted).toBeNull();
      share.approvalId = "fresh";
      expect((yield* queue.promoteNext(promote)).promoted?.threadId).toBe(b);
    }).pipe(Effect.provide(memory)),
  );

  it.effect("serializes concurrent enqueues, promotions and claims with one winner per phone", () =>
    Effect.gen(function* () {
      const { queue } = yield* setup;
      const parallel = { concurrency: "unbounded" } as const;
      const waits = yield* Effect.all([queue.enqueue(wait(a)), queue.enqueue(wait(a))], parallel);
      expect(waits.map((w) => w.status).sort()).toEqual(["already_queued", "queued"]);
      yield* queue.enqueue(wait(b));
      const offers = yield* Effect.all(
        [queue.promoteNext(promote), queue.promoteNext(promote)],
        parallel,
      );
      expect(offers.filter((o) => o.promoted)).toHaveLength(1);
      const claim = Effect.result(queue.claim({ ...wait(a), sessionExpiresAt: expiresAt }));
      const claims = yield* Effect.all([claim, claim], parallel);
      expect(claims.filter(Result.isSuccess)).toHaveLength(1);
      expect(claims.filter(Result.isFailure).map((r) => r.failure._tag)).toEqual([
        "AndroidShareReservationConflictError",
      ]);
      expect(yield* queue.listQueue(deviceId)).toMatchObject([{ threadId: b, position: 1 }]);
    }).pipe(Effect.provide(memory)),
  );

  it.effect("requeues an interrupted owner once and requires fresh approval and a new offer", () =>
    Effect.gen(function* () {
      const { queue, share } = yield* setup;
      yield* queue.enqueue(wait(a));
      yield* queue.enqueue(wait(b));
      yield* queue.promoteNext(promote);
      const { reservationId } = yield* queue.claim({ ...wait(a), sessionExpiresAt: expiresAt });
      yield* queue.requeueInterrupted({ deviceId, reservationId });
      yield* queue.requeueInterrupted({ deviceId, reservationId });
      expect(yield* queue.getActiveReservation(deviceId)).toBeNull();
      expect(yield* queue.listQueue(deviceId)).toMatchObject([
        { threadId: a, position: 1, status: "waiting" },
        { threadId: b, position: 2 },
      ]);
      expect((yield* queue.promoteNext(promote)).promoted).toBeNull();
      share.approvalId = "second";
      expect((yield* queue.promoteNext(promote)).promoted?.threadId).toBe(a);
      expect((yield* queue.promoteNext(promote)).promoted).toBeNull();
      expect(
        (yield* Effect.flip(queue.claimReservation({ deviceId, threadId: a, reservationId })))._tag,
      ).toBe("AndroidShareReservationConflictError");
      const owner = yield* queue.claim({ ...wait(a), sessionExpiresAt: expiresAt });
      expect(owner.reservationId).not.toBe(reservationId);
      yield* queue.requeueInterrupted({ deviceId, reservationId });
      expect(yield* queue.getActiveReservation(deviceId)).toEqual(owner);
    }).pipe(Effect.provide(memory)),
  );

  it.effect(
    "reopens a file database without restoring an owner, an offer or an expired grant",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped();
        const db = () => NodeSqliteClient.layer({ filename: `${dir}/queue.sqlite` });
        const { options, share } = fixture();
        const previous = yield* Effect.gen(function* () {
          yield* migrate;
          const queue = yield* Queue.make(options);
          yield* queue.enqueue(wait(a));
          yield* queue.enqueue(wait(b));
          yield* queue.enqueue(wait(c, second));
          yield* queue.promoteNext(promote);
          yield* queue.promoteNext({ ...promote, deviceId: second });
          const owner = yield* queue.claim({ ...wait(a), sessionExpiresAt: expiresAt });
          const offered = (yield* queue.getSnapshot({ deviceId: second })).offeredReservationId!;
          return { owner, offered, waiting: (yield* queue.listQueue(deviceId))[0]! };
        }).pipe(Effect.provide(db()));
        yield* TestClock.adjust(10_000);
        yield* Effect.gen(function* () {
          const queue = yield* Queue.make(options);
          yield* queue.onServerStartupRecovery({ now: 10_000 });
          expect(yield* queue.getSnapshot({ deviceId })).toMatchObject({
            reservation: null,
            offeredReservationId: null,
            queue: [
              { threadId: a, status: "waiting" },
              { entryId: previous.waiting.entryId, threadId: b, position: 2 },
            ],
          });
          expect(yield* queue.listQueue(second)).toMatchObject([
            { threadId: c, status: "waiting", claimExpiresAt: null },
          ]);
          for (const [phone, threadId, reservationId] of [
            [deviceId, a, previous.owner.reservationId],
            [second, c, previous.offered],
          ] as const) {
            expect(
              (yield* Effect.flip(
                queue.claimReservation({ deviceId: phone, threadId, reservationId }),
              ))._tag,
            ).toBe("AndroidShareReservationConflictError");
            expect((yield* queue.promoteNext({ ...promote, deviceId: phone })).promoted).toBeNull();
          }
          share.approvalId = "new";
          yield* queue.promoteNext(promote);
          yield* queue.claim({ ...wait(a), sessionExpiresAt: expiresAt });
        }).pipe(Effect.provide(db()));
        yield* TestClock.adjust(1_800_000);
        yield* Effect.gen(function* () {
          const queue = yield* Queue.make(options);
          expect(yield* queue.getActiveReservation(deviceId)).toBeNull();
          expect((yield* queue.promoteNext(promote)).promoted).toBeNull();
          expect((yield* queue.listQueue(deviceId)).map((row) => row.threadId)).toEqual([a, b]);
        }).pipe(Effect.provide(db()));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("SQLite rejects duplicate waiters and simultaneous offered and claimed rows", () =>
    Effect.gen(function* () {
      const { queue } = yield* setup;
      const sql = yield* SqlClient.SqlClient;
      yield* queue.enqueue(wait(a));
      yield* queue.enqueue(wait(b));
      yield* queue.promoteNext(promote);
      const duplicate = yield* Effect.flip(
        sql`UPDATE android_share_wait_queue SET thread_id = ${a} WHERE thread_id = ${b}`,
      );
      expect(duplicate.reason._tag).toBe("UniqueViolation");
      const conflict =
        yield* Effect.flip(sql`UPDATE android_share_wait_queue SET status = 'claimed',
        reservation_id = 'different', approval_id = 'first', session_expires_at = 1000, claimed_at = 1 WHERE thread_id = ${b}`);
      expect(conflict.reason._tag).toBe("UniqueViolation");
    }).pipe(Effect.provide(memory)),
  );
});

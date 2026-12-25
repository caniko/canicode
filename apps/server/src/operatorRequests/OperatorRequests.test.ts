// @effect-diagnostics nodeBuiltinImport:off -- This fixture binds a Unix socket and verifies file modes on disk.
import {
  EventId,
  isOperatorRequestTerminalStatus,
  ThreadId,
  type OperatorRequestCreateInput,
  type OrchestrationV2InternalCommand,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import { describe, expect, it } from "@effect/vitest";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, beforeEach, vi } from "vite-plus/test";
import { make, type OperatorRequestDesktopRuntime } from "./OperatorRequests.ts";
import { DispatchModeLimit } from "../orchestration-v2/DispatchModeLimit.ts";
import { OrchestratorDispatchError } from "../orchestration-v2/Orchestrator.ts";
import { ProjectionStoreReadError } from "../orchestration-v2/ProjectionStore.ts";

const threadId = ThreadId.make("thread:test-operator-request");
const input = { title: "Approve a test operation", kind: "custom", privilege: "user" } as const;
type Card = Extract<OrchestrationV2TurnItem, { type: "operator_request" }>;
type Command = Extract<OrchestrationV2InternalCommand, { type: "operator_request.record" }>;
let stateDir: string;

beforeEach(async () => {
  stateDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-operator-request-"));
});
afterEach(async () => {
  await NodeFSP.rm(stateDir, { recursive: true, force: true });
});

function fixture(
  desktop: OperatorRequestDesktopRuntime = {},
  beforeCommit: (command: Command) => Effect.Effect<void, OrchestratorDispatchError> = () =>
    Effect.void,
  afterExternalLookup: (externalId: string) => Effect.Effect<void> = () => Effect.void,
  afterCommit: (command: Command) => Effect.Effect<void> = () => Effect.void,
  beforeProjectionRead: () => Effect.Effect<void, ProjectionStoreReadError> = () => Effect.void,
  replayStarted?: Deferred.Deferred<void>,
) {
  return Effect.gen(function* () {
    const created = yield* Deferred.make<void>();
    const events =
      replayStarted === undefined
        ? undefined
        : yield* Queue.unbounded<OrchestrationV2StoredEvent>();
    const commands: Command[] = [];
    const cards = new Map<string, Card>();
    const options: Parameters<typeof make>[0] = {
      stateDir,
      desktop: { getUid: () => 1000, ...desktop },
      projection: {
        listOperatorRequests: (lookup) =>
          Effect.sync(() =>
            [...cards.values()].filter(
              ({ request, fallbackWakePending }) =>
                (lookup.threadId === undefined || lookup.threadId === request.threadId) &&
                (lookup.requestId === undefined || lookup.requestId === request.requestId) &&
                (lookup.turnItemId === undefined || lookup.turnItemId === request.turnItemId) &&
                (lookup.externalId === undefined || lookup.externalId === request.externalId) &&
                (lookup.includeTerminal ||
                  !isOperatorRequestTerminalStatus(request.status) ||
                  (lookup.includePendingFallbackWakes === true && fallbackWakePending === true)),
            ),
          ).pipe(
            (read) => beforeProjectionRead().pipe(Effect.andThen(read)),
            Effect.tap(() =>
              lookup.externalId === undefined
                ? Effect.void
                : afterExternalLookup(lookup.externalId),
            ),
          ),
      },
      orchestrator: {
        ...(events === undefined || replayStarted === undefined
          ? {}
          : {
              streamStoredEventsFrom: (lookup) =>
                Stream.unwrap(
                  Deferred.succeed(replayStarted, undefined).pipe(
                    Effect.as(
                      Stream.fromQueue(events).pipe(
                        Stream.filter(({ sequence }) => sequence > (lookup?.afterSequence ?? 0)),
                      ),
                    ),
                  ),
                ),
            }),
        dispatch: (command) =>
          Effect.gen(function* () {
            if (command.type !== "operator_request.record")
              throw new Error(`unexpected: ${command.type}`);
            commands.push(command);
            yield* beforeCommit(command);
            const { request } = command;
            const now = DateTime.makeUnsafe(request.updatedAt);
            const terminal = isOperatorRequestTerminalStatus(request.status);
            const card: Card = {
              type: "operator_request",
              id: command.turnItemId,
              threadId: command.threadId,
              request,
              title: request.title,
              ...(command.fallbackWakePending === true
                ? {
                    fallbackWakePending: true,
                    fallbackWakeModeLimit: command.fallbackWakeModeLimit ?? "unrestricted",
                  }
                : {}),
              status: terminal ? "completed" : "waiting",
              runId: null,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              startedAt: now,
              completedAt: terminal ? now : null,
              updatedAt: now,
            };
            cards.set(command.turnItemId, card);
            const sequence = commands.length;
            const storedEvent: OrchestrationV2StoredEvent = {
              sequence,
              commandId: command.commandId,
              event: {
                id: EventId.make(`event:operator-request:${sequence}`),
                threadId: command.threadId,
                type: "turn-item.updated",
                occurredAt: now,
                payload: card,
              },
            };
            if (events !== undefined) yield* Queue.offer(events, storedEvent);
            yield* Deferred.succeed(created, undefined);
            yield* afterCommit(command);
            return { sequence, storedEvents: [storedEvent] };
          }),
      },
    };
    const reopen = () => make(options).pipe(Effect.provide(NodeCrypto.layer));
    const service = yield* reopen();
    return { service, commands, created, cards, reopen };
  });
}

const desktopInput = (requestId = "vagrant-42"): OperatorRequestCreateInput => ({
  ...input,
  kind: "vagrant",
  surfaces: { desktopAction: { kind: "vagrant", requestId } },
});

describe("OperatorRequests", () => {
  const reset = {
    eventId: "a".repeat(64),
    available: 2,
    provider: "openai-codex",
    window: "weekly",
    unblockAt: 7_200_000,
    expiresAt: 180_000,
  } as const;
  const operator = { canManageProviders: true };
  const openReset = Effect.fnUntraced(function* () {
    const { service, commands, reopen } = yield* fixture();
    const pending = yield* service.confirmBankedReset(reset).pipe(Effect.forkChild);
    // Standalone requests become visible after an async file rename. Let I/O run between
    // reads without advancing the simulated deadline used by the consent tests.
    const { requests } = yield* TestClock.withLive(Effect.sleep("1 millis")).pipe(
      Effect.andThen(service.listPending({}, operator)),
      Effect.repeat({ until: (result) => result.requests.length > 0, times: 1000 }),
    );
    expect(requests).toHaveLength(1);
    expect(requests[0]!.threadId).toBeUndefined();
    expect(commands).toEqual([]);
    return { service, pending, requestId: requests[0]!.requestId, reopen };
  });

  it.effect("allows one explicit decision by a provider manager without waking any thread", () =>
    Effect.gen(function* () {
      const { service, pending, requestId, reopen } = yield* openReset();
      expect((yield* service.listPending()).requests).toEqual([]);
      expect(yield* Effect.isFailure(service.status({ requestId }))).toBe(true);
      expect(yield* service.confirmBankedReset(reset)).toBe(false);
      const answer = { requestId, status: "submitted", actionId: "use-one" } as const;
      expect(yield* Effect.isFailure(service.answer(answer))).toBe(true);
      yield* service.answer(answer, operator);
      expect(yield* Fiber.join(pending)).toBe(true);
      expect(yield* Effect.isFailure(service.answer(answer, operator))).toBe(true);
      expect(yield* (yield* reopen()).confirmBankedReset(reset)).toBe(false);
    }),
  );

  it.effect("keeps a decline across chats and server restarts for this block only", () =>
    Effect.gen(function* () {
      const { service, pending, requestId, reopen } = yield* openReset();
      yield* service.answer({ requestId, status: "declined", actionId: "not-now" }, operator);
      expect(yield* Fiber.join(pending)).toBe(false);
      const restarted = yield* reopen();
      expect(yield* restarted.confirmBankedReset(reset)).toBe(false);
      expect((yield* restarted.listPending({}, operator)).requests).toEqual([]);
    }),
  );

  it.effect("never treats a generic submit or a late answer as consent", () =>
    Effect.gen(function* () {
      const { service, pending, requestId } = yield* openReset();
      yield* service.answer({ requestId, status: "submitted" }, operator);
      expect(yield* Fiber.join(pending)).toBe(false);
      yield* TestClock.adjust(reset.expiresAt);
      expect(yield* service.confirmBankedReset({ ...reset, eventId: "b".repeat(64) })).toBe(false);
    }),
  );

  it.effect("withdraws abandoned reset requests instead of keeping an async card", () =>
    Effect.gen(function* () {
      const { service, pending, requestId } = yield* openReset();
      yield* Fiber.interrupt(pending);
      expect((yield* service.status({ requestId }, operator)).status).toBe("cancelled");
      expect((yield* service.listPending({}, operator)).requests).toEqual([]);
    }),
  );

  it.effect("expires unanswered consent without an async wake", () =>
    Effect.gen(function* () {
      const { service, pending } = yield* openReset();
      yield* TestClock.adjust(reset.expiresAt);
      expect(yield* Fiber.join(pending)).toBe(false);
      expect((yield* service.listPending({}, operator)).requests).toEqual([]);
    }),
  );

  it.effect("expires overdue requests on read, list, or decision without waking the thread", () =>
    Effect.gen(function* () {
      const { service, commands } = yield* fixture();
      const expiresAt = "2000-01-01T00:00:00Z";
      yield* TestClock.setTime(Date.parse(expiresAt));
      const metadata = { labels: ["review"], detail: { attempt: 1 } };
      const create = () => service.create({ ...input, threadId, expiresAt, metadata });
      const read = yield* create();
      const decide = yield* create();
      const list = yield* create();
      const lookup = { requestId: read.requestId };
      expect(yield* service.status(lookup)).toMatchObject({
        status: "expired",
        expiresAt,
        metadata,
        receipt: { status: "expired" },
      });
      for (const method of [service.answer, service.resolve]) {
        expect(
          yield* Effect.flip(method({ requestId: decide.requestId, status: "submitted" })),
        ).toMatchObject({ _tag: "OperatorRequestError", reason: "already_terminal" });
      }
      expect((yield* service.listPending({ threadId })).requests).toEqual([]);
      expect(yield* service.status({ requestId: list.requestId })).toMatchObject({
        status: "expired",
      });
      expect(commands).toHaveLength(6);
      expect(commands.every((command) => command.wake === undefined)).toBe(true);
    }),
  );

  it.effect("persists standalone expiry, metadata and ownership across restarts", () =>
    Effect.gen(function* () {
      const { service } = yield* fixture();
      const alice = { ownerPrincipal: "alice" };
      const bob = { ownerPrincipal: "bob" };
      const expiresAt = "2000-01-01T00:00:00Z";
      yield* TestClock.setTime(Date.parse(expiresAt) + 1);
      const metadata = { source: "fixture" };
      const { requestId } = yield* service.create(
        { ...input, expiresAt, metadata, externalId: "shared" },
        alice,
      );
      const reopened = (yield* fixture()).service;
      const lookup = { requestId };
      expect(yield* Effect.flip(reopened.status(lookup, bob))).toMatchObject({
        reason: "not_found",
      });
      expect(yield* Effect.flip(reopened.cancel(lookup, bob))).toMatchObject({
        reason: "not_found",
      });
      expect((yield* reopened.listPending({ includeTerminal: true }, bob)).requests).toEqual([]);
      expect(yield* reopened.status(lookup, alice)).toMatchObject({
        status: "expired",
        expiresAt,
        metadata,
      });
      const other = yield* reopened.create({ ...input, externalId: "shared" }, bob);
      expect(other.requestId).not.toBe(requestId);
      expect(yield* reopened.cancel({ requestId: other.requestId }, bob)).toMatchObject({
        status: "cancelled",
      });
      expect(yield* (yield* fixture()).service.status(lookup, alice)).toMatchObject({
        status: "expired",
      });
    }),
  );

  it.effect("expires a duplicate in place and never enqueues a wake", () =>
    Effect.gen(function* () {
      const { service, commands } = yield* fixture();
      const expiresAt = "2026-01-01T00:00:00.000Z";
      yield* TestClock.setTime(Date.parse(expiresAt) - 1);
      const create = { ...input, threadId, externalId: "expiry-retry", expiresAt };
      const original = yield* service.create(create);
      yield* TestClock.setTime(Date.parse(expiresAt));
      expect(yield* service.create(create)).toMatchObject({
        requestId: original.requestId,
        status: "expired",
      });
      expect(commands.map(({ request, wake }) => [request.status, wake])).toEqual([
        ["pending", undefined],
        ["expired", undefined],
      ]);
    }),
  );

  it.effect(
    "returns the committed decision when duplicate create already read a pending snapshot",
    () =>
      Effect.gen(function* () {
        const snapshotRead = yield* Deferred.make<void>();
        const decisionCommitted = yield* Deferred.make<void>();
        let pauseLookup = false;
        const { service } = yield* fixture({}, undefined, () =>
          pauseLookup
            ? Deferred.succeed(snapshotRead, undefined).pipe(
                Effect.andThen(Deferred.await(decisionCommitted)),
              )
            : Effect.void,
        );
        const create = { ...input, threadId, externalId: "decision-race" };
        const original = yield* service.create(create);
        pauseLookup = true;
        const retry = yield* service.create(create).pipe(Effect.forkChild);
        yield* Deferred.await(snapshotRead);
        const decided = yield* service.resolve({
          requestId: original.requestId,
          status: "submitted",
        });
        yield* Deferred.succeed(decisionCommitted, undefined);
        expect(decided.status).toBe("submitted");
        expect(yield* Fiber.join(retry)).toEqual(decided);
      }),
  );

  it.effect("retains issuer keys when their thread is deleted and the service restarts", () =>
    Effect.gen(function* () {
      const { service, cards } = yield* fixture();
      const externalId = "ops:deleted-thread";
      yield* service.create({ ...input, threadId, externalId });
      cards.clear();
      const reopened = (yield* fixture()).service;
      expect(
        yield* Effect.flip(
          reopened.create({
            ...input,
            threadId: ThreadId.make("replacement-thread"),
            externalId,
          }),
        ),
      ).toMatchObject({ reason: "invalid_request" });
      expect(
        yield* Effect.flip(reopened.resolve({ externalId, status: "submitted" })),
      ).toMatchObject({ reason: "not_found" });
    }),
  );

  it.effect.each([undefined, false, true])(
    "handles explicit wake %s with a sync waiter even if reads fail after acknowledgement",
    (wakeThread) =>
      Effect.gen(function* () {
        let acknowledged = false;
        const { service, commands, created } = yield* fixture(
          {},
          undefined,
          undefined,
          (command) =>
            Effect.sync(() => {
              if (command.wakeOnly === true && command.wake === undefined) acknowledged = true;
            }),
          () =>
            Effect.suspend(() =>
              acknowledged ? Effect.fail(new ProjectionStoreReadError({ threadId })) : Effect.void,
            ),
        );
        const waiting = yield* service
          .create({
            ...input,
            threadId,
            externalId: "sync",
            waitPolicy: { mode: "sync", syncTimeoutMs: 5_000 },
          })
          .pipe(Effect.forkChild);
        yield* Deferred.await(created);
        const answered = yield* service.resolve({
          externalId: "sync",
          status: "submitted",
          wakeThread,
        });
        expect(yield* Fiber.join(waiting)).toEqual(answered);
        expect(answered.receipt?.status).toBe("submitted");
        if (wakeThread === undefined) {
          expect(
            yield* Effect.flip(service.status({ requestId: answered.requestId, threadId })),
          ).toMatchObject({ reason: "storage_failed" });
        }
        expect(
          commands.map(({ wake, wakeOnly, fallbackWakePending }) => [
            wake !== undefined,
            wakeOnly,
            fallbackWakePending,
          ]),
        ).toEqual([
          [false, undefined, undefined],
          [wakeThread === true, undefined, wakeThread === undefined ? true : undefined],
          ...(wakeThread === undefined ? [[false, true, undefined]] : []),
        ]);
      }),
  );

  it.effect("acknowledges an event-delivered answer when resolve's post-commit read fails", () =>
    Effect.gen(function* () {
      const replayStarted = yield* Deferred.make<void>();
      let failRead = false;
      const { service, commands, cards } = yield* fixture(
        {},
        undefined,
        undefined,
        (command) =>
          Effect.sync(() => {
            if (command.fallbackWakePending === true) failRead = true;
          }),
        () =>
          Effect.suspend(() => {
            if (!failRead) return Effect.void;
            failRead = false;
            return Effect.fail(new ProjectionStoreReadError({ threadId }));
          }),
        replayStarted,
      );
      const requestId = "event-delivered-answer";
      const waiting = yield* service
        .create({ ...input, threadId, requestId, waitPolicy: { mode: "sync" } })
        .pipe(Effect.forkChild);
      yield* Deferred.await(replayStarted);
      const note = "keep the committed private receipt";
      expect(
        yield* Effect.flip(service.resolve({ requestId, status: "submitted", note })),
      ).toMatchObject({ reason: "storage_failed" });
      const answer = yield* Fiber.join(waiting);
      expect(answer.status).toBe("submitted");
      expect(yield* service.readPrivateReceipt(answer)).toMatchObject({ note });
      expect(
        commands.filter((command) => command.wakeOnly === true).map((command) => command.wake),
      ).toEqual([undefined]);
      expect(cards.get(answer.turnItemId!)?.fallbackWakePending).toBeUndefined();
    }),
  );

  it.effect("wakes exactly once when a sync caller disconnects during decision persistence", () =>
    Effect.gen(function* () {
      const committing = yield* Deferred.make<void>();
      const commit = yield* Deferred.make<void>();
      const { service, commands, created } = yield* fixture({}, (command) =>
        command.request.status === "submitted" && command.wakeOnly !== true
          ? Deferred.succeed(committing, undefined).pipe(Effect.andThen(Deferred.await(commit)))
          : Effect.void,
      );
      const waiting = yield* service
        .create({
          ...input,
          threadId,
          externalId: "abandoned",
          waitPolicy: { mode: "sync" },
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(created);
      const decision = yield* service
        .resolve({ externalId: "abandoned", status: "submitted" })
        .pipe(Effect.forkChild);
      yield* Deferred.await(committing);
      waiting.interruptUnsafe();
      yield* Deferred.succeed(commit, undefined);
      expect((yield* Fiber.join(decision)).status).toBe("submitted");
      yield* Fiber.await(waiting);
      expect(commands.map(({ wake, wakeOnly }) => [wake !== undefined, wakeOnly])).toEqual([
        [false, undefined],
        [false, undefined],
        [true, true],
      ]);
    }),
  );

  it.effect.each(["disconnect", "read failure", "acknowledgement failure"] as const)(
    "delivers the fallback when a committed create cannot return the answer: %s",
    (outcome) =>
      Effect.gen(function* () {
        const published = yield* Deferred.make<void>();
        const reread = yield* Deferred.make<void>();
        const woken = yield* Deferred.make<void>();
        let failRead = false;
        const { service, commands, cards } = yield* fixture(
          {},
          (command) =>
            outcome === "acknowledgement failure" &&
            command.wakeOnly === true &&
            command.wake === undefined
              ? Effect.fail(
                  new OrchestratorDispatchError({
                    commandId: command.commandId,
                    commandType: command.type,
                  }),
                )
              : Effect.void,
          undefined,
          (command) => {
            if (command.request.status === "pending") {
              return Deferred.succeed(published, undefined).pipe(
                Effect.andThen(Deferred.await(reread)),
              );
            }
            return command.wake === undefined
              ? Effect.void
              : Deferred.succeed(woken, undefined).pipe(Effect.asVoid);
          },
          () =>
            Effect.suspend(() => {
              if (!failRead) return Effect.void;
              failRead = false;
              return Effect.fail(new ProjectionStoreReadError({ threadId }));
            }),
        );
        const requestId = "terminal-reread";
        const waiting = yield* service
          .create({ ...input, threadId, requestId, waitPolicy: { mode: "sync" } })
          .pipe(Effect.forkChild);
        yield* Deferred.await(published);
        if (outcome === "disconnect") waiting.interruptUnsafe();
        const answer = yield* service.resolve({ requestId, status: "submitted" }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              failRead = outcome === "read failure";
            }).pipe(Effect.andThen(Deferred.succeed(reread, undefined))),
          ),
        );
        const exit = yield* Fiber.await(waiting);
        if (outcome === "disconnect") {
          expect(Exit.hasInterrupts(exit)).toBe(true);
        } else {
          expect(exit).toMatchObject({ _tag: "Failure" });
        }
        yield* Deferred.await(woken);
        expect(
          commands.filter((command) => command.wakeOnly === true).map((command) => !!command.wake),
        ).toEqual(outcome === "acknowledgement failure" ? [false, true] : [true]);
        expect(cards.get(answer.turnItemId!)?.fallbackWakePending).toBeUndefined();
      }),
  );

  it.effect.each(["disconnect", "startup"])("demotes an unanswered sync card on %s", (source) =>
    Effect.gen(function* () {
      const { service, created, reopen } = yield* fixture();
      const requestId = `sync-${source}`;
      const waiting = yield* service
        .create({
          ...input,
          threadId,
          requestId,
          waitPolicy: { mode: "sync" },
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(created);
      expect((yield* service.status({ requestId })).demotedToAsync).toBeUndefined();
      if (source === "disconnect") yield* Fiber.interrupt(waiting);
      const reader = source === "startup" ? yield* reopen() : service;
      expect(yield* reader.status({ requestId })).toMatchObject({
        status: "pending",
        demotedToAsync: true,
      });
    }),
  );

  it.effect("demotes an orphaned sync card after both post-create and cleanup reads fail", () =>
    Effect.gen(function* () {
      const demoted = yield* Deferred.make<void>();
      let remainingFailures = 0;
      const { service } = yield* fixture(
        {},
        undefined,
        undefined,
        (command) =>
          command.request.demotedToAsync === true
            ? Deferred.succeed(demoted, undefined).pipe(Effect.asVoid)
            : Effect.sync(() => {
                remainingFailures = 2;
              }),
        () =>
          Effect.suspend(() => {
            if (remainingFailures === 0) return Effect.void;
            remainingFailures--;
            return Effect.fail(new ProjectionStoreReadError({ threadId }));
          }),
      );
      const requestId = "sync-double-read-failure";
      expect(
        yield* service
          .create({ ...input, threadId, requestId, waitPolicy: { mode: "sync" } })
          .pipe(Effect.flip),
      ).toMatchObject({ reason: "storage_failed" });
      expect(remainingFailures).toBe(0);
      expect((yield* service.status({ requestId })).demotedToAsync).toBeUndefined();
      yield* TestClock.adjust("100 millis");
      yield* Deferred.await(demoted);
      expect(yield* service.status({ requestId })).toMatchObject({
        status: "pending",
        demotedToAsync: true,
      });
    }),
  );

  it.effect("persists and returns sync expiry before the wait timeout", () =>
    Effect.gen(function* () {
      const { service, commands, created } = yield* fixture();
      const start = Date.parse("2026-11-28T00:00:00Z");
      yield* TestClock.setTime(start);
      const waiting = yield* service
        .create({
          ...input,
          threadId,
          expiresAt: DateTime.formatIso(DateTime.makeUnsafe(start + 1_000)),
          waitPolicy: { mode: "sync", syncTimeoutMs: 60_000 },
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(created);
      yield* TestClock.adjust(1_000);
      const record = yield* Fiber.join(waiting);
      expect(record).toMatchObject({ status: "expired", receipt: { status: "expired" } });
      expect(commands.map((command) => command.request.status)).toEqual(["pending", "expired"]);
      expect(commands.every((command) => command.wake === undefined)).toBe(true);
    }),
  );

  it.effect("demotes a timed-out sync request and wakes only when answered", () =>
    Effect.gen(function* () {
      const { service, commands, created } = yield* fixture();
      const waiting = yield* service
        .create({
          ...input,
          threadId,
          waitPolicy: { mode: "sync", syncTimeoutMs: 5 },
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(created);
      yield* TestClock.adjust(5);
      const record = yield* Fiber.join(waiting);
      expect(record).toMatchObject({ status: "pending", demotedToAsync: true });
      expect(commands.every((command) => command.wake === undefined)).toBe(true);
      yield* service.answer({ requestId: record.requestId, status: "declined" });
      expect(commands.filter((command) => command.wake !== undefined)).toHaveLength(1);
    }),
  );

  it.effect("cancels on timeout without waking and preserves the terminal state", () =>
    Effect.gen(function* () {
      const { service, commands, created } = yield* fixture();
      const waiting = yield* service
        .create({
          ...input,
          threadId,
          waitPolicy: { mode: "sync", syncTimeoutMs: 5, onTimeout: "cancel" },
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(created);
      yield* TestClock.adjust(5);
      const record = yield* Fiber.join(waiting);
      expect(record.status).toBe("cancelled");
      const error = yield* Effect.flip(service.cancel({ requestId: record.requestId }));
      expect(error.reason).toBe("already_terminal");
      expect(commands).toHaveLength(2);
      expect(commands.every((command) => command.wake === undefined)).toBe(true);
    }),
  );

  it.effect("correlates IDs, serializes concurrent answers, and wakes at most once", () =>
    Effect.gen(function* () {
      const { service, commands } = yield* fixture();
      const record = yield* service.create({ ...input, threadId, externalId: "ticket-1" });
      expect(record.status).toBe("pending");
      expect(yield* service.create({ ...input, threadId, externalId: "ticket-1" })).toEqual(record);
      expect(yield* service.status({ turnItemId: record.turnItemId })).toEqual(record);
      const results = yield* Effect.all(
        [
          service.answer({ externalId: "ticket-1", status: "submitted" }).pipe(Effect.result),
          service.answer({ requestId: record.requestId, status: "declined" }).pipe(Effect.result),
        ],
        { concurrency: "unbounded" },
      );
      expect(results.filter((result) => result._tag === "Success")).toHaveLength(1);
      expect(results.find((result) => result._tag === "Failure")).toMatchObject({
        failure: { reason: "already_terminal" },
      });
      expect(commands.filter((command) => command.wake !== undefined)).toHaveLength(1);
      expect((yield* service.listPending()).requests).toEqual([]);
      expect((yield* service.listPending({ includeTerminal: true })).requests).toHaveLength(1);
    }),
  );

  it.effect("keeps raw receipt data in mode-0600 files and honors wakeThread:false", () =>
    Effect.gen(function* () {
      const { service, commands } = yield* fixture();
      const record = yield* service.create({ ...input, threadId });
      expect(
        yield* Effect.flip(
          service.answer({
            requestId: record.requestId,
            status: "submitted",
            answers: { large: "x".repeat(65_536) },
          }),
        ),
      ).toMatchObject({ reason: "invalid_request" });
      const answer = yield* service.answer({
        requestId: record.requestId,
        status: "submitted",
        decidedVia: "inline",
        answers: { secret: "private-answer" },
        note: "private-note",
        artifacts: [{ label: "Report", path: "/private/report.txt" }],
        wakeThread: false,
      });
      const receiptPath = NodePath.join(
        stateDir,
        "operator-requests",
        "receipts",
        `${record.requestId}.json`,
      );
      expect(answer.receipt?.receiptPath).toBe(receiptPath);
      expect(JSON.stringify(commands)).not.toMatch(/private-answer|private-note/);
      expect(commands.every((command) => command.wake === undefined)).toBe(true);
      expect((yield* Effect.promise(() => NodeFSP.stat(receiptPath))).mode & 0o777).toBe(0o600);
      expect(yield* service.readPrivateReceipt(answer)).toMatchObject({
        answers: { secret: "private-answer" },
        note: "private-note",
        artifacts: [{ label: "Report", path: "/private/report.txt" }],
      });
      expect(
        yield* service.readPrivateReceipt({
          ...answer,
          receipt: { ...answer.receipt!, receiptPath: "/other/receipt.json" },
        }),
      ).toBeUndefined();
      const external = yield* service.create({ ...input, threadId });
      const externalAnswer = yield* service.answer({
        requestId: external.requestId,
        status: "submitted",
        receiptPath: "/other/receipt.json",
        note: "private-note",
        wakeThread: false,
      });
      expect(yield* service.readPrivateReceipt(externalAnswer)).toMatchObject({
        receiptPath: "/other/receipt.json",
        note: "private-note",
      });
    }),
  );

  it.effect("reloads standalone records and terminal metadata", () =>
    Effect.gen(function* () {
      const { service } = yield* fixture();
      const pending = yield* service.create({ ...input, externalId: "standalone" });
      const fresh = (yield* fixture()).service;
      expect((yield* fresh.listPending()).requests).toEqual([pending]);
      const resolved = yield* fresh.cancel({ externalId: "standalone" });
      const again = (yield* fixture()).service;
      expect(yield* again.status({ requestId: pending.requestId })).toEqual(resolved);
      const path = NodePath.join(
        stateDir,
        "operator-requests",
        "records",
        `${pending.requestId}.json`,
      );
      expect((yield* Effect.promise(() => NodeFSP.stat(path))).mode & 0o777).toBe(0o600);
    }),
  );

  it.effect("marks an externally expired request terminal without accepting another answer", () =>
    Effect.gen(function* () {
      const { service } = yield* fixture();
      const record = yield* service.create(input);
      const expired = yield* service.resolve({ requestId: record.requestId, status: "expired" });
      expect(expired.receipt?.status).toBe("expired");
      expect(
        (yield* Effect.flip(service.answer({ requestId: record.requestId, status: "submitted" })))
          .reason,
      ).toBe("already_terminal");
    }),
  );

  it.effect("rejects invalid preview targets and accepts an explicit loopback URL", () =>
    Effect.gen(function* () {
      const { service } = yield* fixture();
      for (const previewUrl of [
        "javascript:alert(1)",
        "file:///tmp/preview",
        "http://localhost:8080/?token=x",
        "http://127.0.0.1:8080@evil.example/",
        "http://user@127.0.0.1:8080/",
        "http://127.0.0.1/",
        "http://127.0.0.1:0/",
        "http://127.0.0.1:8123/request",
      ]) {
        expect(
          (yield* Effect.flip(service.create({ ...input, surfaces: { previewUrl } }))).reason,
        ).toBe("invalid_request");
      }
      const previewUrl = "http://127.0.0.1:8123/request?token=test";
      expect(
        (yield* service.create({ ...input, surfaces: { previewUrl } })).surfaces?.previewUrl,
      ).toBe(previewUrl);
    }),
  );

  it.effect("resolves previews only for source-thread writers or standalone owners", () =>
    Effect.gen(function* () {
      const { service } = yield* fixture();
      const previewUrl = "http://127.0.0.1:8123/request?token=test";
      const owner = "preview-owner";
      const writer = {
        ownerPrincipal: owner,
        allowThread: (id: ThreadId) => Effect.succeed(id === threadId),
      };
      const reader = {
        ownerPrincipal: "preview-reader",
        allowThread: () => Effect.succeed(false),
      };
      const request = { ...input, surfaces: { previewUrl } };
      const linked = yield* service.create({ ...request, threadId }, writer);
      const standalone = yield* service.create(request, writer);
      for (const { requestId } of [linked, standalone]) {
        expect((yield* Effect.flip(service.getPreviewUrl({ requestId }, reader))).reason).toBe(
          "not_found",
        );
        expect(yield* service.getPreviewUrl({ requestId }, writer)).toBe(previewUrl);
      }
      yield* service.cancel({ requestId: linked.requestId }, writer);
      expect(
        (yield* Effect.flip(service.getPreviewUrl({ requestId: linked.requestId }, writer))).reason,
      ).toBe("already_terminal");
    }),
  );

  it.effect("rejects user privilege and desktop execution as UID zero", () =>
    Effect.gen(function* () {
      const { service } = yield* fixture({ getUid: () => 0 });
      expect((yield* Effect.flip(service.create(input))).reason).toBe("root_forbidden");
      const record = yield* service.create({ ...desktopInput(), privilege: "elevated-external" });
      expect(
        (yield* Effect.flip(service.launchDesktop({ requestId: record.requestId }))).reason,
      ).toBe("root_forbidden");
    }),
  );

  it.effect("falls back to an allowlisted spawn only for a missing/refused socket", () =>
    Effect.gen(function* () {
      const focusSocket = vi.fn(async () => {
        throw Object.assign(new Error(), { code: "ECONNREFUSED" });
      });
      const spawnVagrant = vi.fn(async (_id: string) => {});
      const { service } = yield* fixture({
        runtimeDir: () => stateDir,
        focusSocket,
        spawnVagrant,
      });
      const record = yield* service.create(desktopInput());
      expect(yield* service.launchDesktop({ requestId: record.requestId })).toEqual({
        ok: true,
        method: "spawn",
        requestId: "vagrant-42",
      });
      expect(focusSocket).toHaveBeenCalledExactlyOnceWith(
        NodePath.join(stateDir, "vagrant", "desk.sock"),
        "vagrant-42",
        1000,
      );
      expect(spawnVagrant).toHaveBeenCalledExactlyOnceWith("vagrant-42");
      focusSocket.mockRejectedValueOnce(Object.assign(new Error(), { code: "EACCES" }));
      expect(
        (yield* Effect.flip(service.launchDesktop({ requestId: record.requestId }))).reason,
      ).toBe("desktop_unavailable");
      expect(spawnVagrant).toHaveBeenCalledTimes(1);
    }),
  );

  it.effect("does not contact the desktop for a guest participant on a locally owned thread", () =>
    Effect.gen(function* () {
      const focusSocket = vi.fn(async () => {});
      const spawnVagrant = vi.fn(async () => {});
      const { service } = yield* fixture({ runtimeDir: () => stateDir, focusSocket, spawnVagrant });
      const { requestId } = yield* service.create({ ...desktopInput(), threadId });
      const participant = {
        ownerPrincipal: "alice",
        allowThread: () => Effect.succeed(true),
      };
      expect(yield* service.status({ requestId }, participant)).toMatchObject({
        status: "pending",
      });
      expect(yield* Effect.flip(service.launchDesktop({ requestId }, participant))).toMatchObject({
        reason: "desktop_unavailable",
      });
      expect(focusSocket).not.toHaveBeenCalled();
      expect(spawnVagrant).not.toHaveBeenCalled();
    }),
  );

  it.effect.each([true, false])(
    "rejects a same-owner cross-scope external ID (thread first: %s)",
    (threadFirst) =>
      Effect.gen(function* () {
        const { service } = yield* fixture();
        const bare = { ...input, externalId: "cross-scope" };
        const bound = { ...bare, threadId };
        yield* service.create(threadFirst ? bound : bare);
        expect(yield* Effect.flip(service.create(threadFirst ? bare : bound))).toMatchObject({
          reason: "invalid_request",
        });
        expect(yield* service.create(bare, { ownerPrincipal: "alice" })).toMatchObject({
          externalId: bare.externalId,
        });
      }),
  );

  it.effect("removes the staged private receipt when dispatch rejects a narrowed caller", () =>
    Effect.gen(function* () {
      const { service } = yield* fixture({}, (command) =>
        DispatchModeLimit.pipe(
          Effect.flatMap((limit) =>
            command.wake && limit
              ? Effect.fail(
                  new OrchestratorDispatchError({
                    commandId: command.commandId,
                    commandType: command.type,
                    cause: "Dispatch above caller limit",
                  }),
                )
              : Effect.void,
          ),
        ),
      );
      const request = yield* service.create({ ...input, threadId });
      const resolve = service.resolve({
        requestId: request.requestId,
        threadId,
        status: "submitted",
        answers: { approved: true },
        note: "private",
      });
      yield* Effect.flip(
        resolve.pipe(
          Effect.provideService(DispatchModeLimit, {
            runtimeMode: "approval-required",
            interactionMode: "plan",
          }),
        ),
      );
      expect(
        yield* Effect.promise(() =>
          NodeFSP.readdir(NodePath.join(stateDir, "operator-requests", "receipts")),
        ),
      ).toEqual([]);
      expect(yield* service.status({ requestId: request.requestId })).toMatchObject({
        status: "pending",
      });
    }),
  );

  it.effect(
    "rejects missing actions, non-Vagrant actions, unsafe IDs, and escaped socket paths",
    () =>
      Effect.gen(function* () {
        const focusSocket = vi.fn(async () => {});
        const { service } = yield* fixture({ runtimeDir: () => stateDir, focusSocket });
        for (const invalid of [
          input,
          desktopInput("../outside"),
          desktopInput("a".repeat(129)),
          {
            ...input,
            surfaces: {
              desktopAction: {
                kind: "vagrant",
                requestId: "valid",
                socketPath: `${stateDir}/vagrant/../other.sock`,
              },
            },
          } as const,
        ]) {
          const record = yield* service.create(invalid);
          expect(
            (yield* Effect.flip(service.launchDesktop({ requestId: record.requestId }))).reason,
          ).toBe("invalid_request");
        }
        const malformed = {
          ...desktopInput(),
          surfaces: { desktopAction: { kind: "other", requestId: "ok" } },
        } as unknown as OperatorRequestCreateInput;
        expect((yield* Effect.flip(service.create(malformed))).reason).toBe("invalid_request");
        expect(focusSocket).not.toHaveBeenCalled();
      }),
  );

  const uid = process.getuid?.();
  it.live.skipIf(uid === undefined || uid === 0)(
    "focuses a real private Unix socket with newline-delimited JSON",
    () =>
      Effect.gen(function* () {
        if (uid === undefined) throw new Error("Unix UID required");
        const directory = NodePath.join(stateDir, "vagrant");
        yield* Effect.promise(() => NodeFSP.mkdir(directory, { mode: 0o700 }));
        const path = NodePath.join(directory, "desk.sock");
        let request = "";
        const server = NodeNet.createServer((socket) => {
          socket.setEncoding("utf8");
          socket.on("data", (chunk: string) => {
            request += chunk;
            if (request.includes("\n")) socket.end('{"ok":true,"request_id":"vagrant-42"}\n');
          });
        });
        try {
          yield* Effect.promise(
            () => new Promise<void>((done, fail) => server.once("error", fail).listen(path, done)),
          );
          yield* Effect.promise(() => NodeFSP.chmod(path, 0o600));
          const { service } = yield* fixture({ getUid: () => uid, runtimeDir: () => stateDir });
          const record = yield* service.create(desktopInput());
          expect(yield* service.launchDesktop({ requestId: record.requestId })).toMatchObject({
            ok: true,
            method: "socket",
          });
          expect(request).toBe('{"op":"focus_request","request_id":"vagrant-42"}\n');
        } finally {
          yield* Effect.promise(() => new Promise<void>((done) => server.close(() => done())));
        }
      }),
  );
});

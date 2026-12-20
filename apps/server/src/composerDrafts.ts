import {
  COMPOSER_DRAFT_TOMBSTONE_TTL_MS,
  ComposerDraftSyncError,
  type ComposerDraftsStreamEvent,
  type ComposerDraftsSyncInput,
  type ComposerDraftsSyncResult,
  type EnvironmentId,
  MAX_SYNCED_COMPOSER_DRAFTS,
  MAX_SYNCED_COMPOSER_DRAFT_PAYLOAD_BYTES,
  ScopedThreadRef,
  SyncedComposerDraftKey,
  SyncedComposerDraftPayload,
  SyncedComposerDraftRecord,
  isComposerDraftRecordScopedToEnvironment,
  mergeComposerDraftRecord,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

interface ComposerDraftRow {
  readonly draft_key: string;
  readonly kind: string;
  readonly environment_id: string;
  readonly thread_id: string;
  readonly updated_at_ms: number;
  readonly origin_client_id: string;
  readonly deleted_at_ms: number | null;
  readonly deleted_reason: string | null;
  readonly promoted_to_json: string | null;
  readonly payload_json: string | null;
}

const decodePayloadJson = Schema.decodeUnknownSync(
  Schema.fromJsonString(SyncedComposerDraftPayload),
);
const encodePayloadJson = Schema.encodeSync(Schema.fromJsonString(SyncedComposerDraftPayload));
const decodePromotedToJson = Schema.decodeUnknownSync(Schema.fromJsonString(ScopedThreadRef));
const encodePromotedToJson = Schema.encodeSync(Schema.fromJsonString(ScopedThreadRef));
const decodeRecord = Schema.decodeUnknownSync(SyncedComposerDraftRecord);
const AttachmentIdListJson = Schema.fromJsonString(Schema.Array(Schema.String));
const decodeAttachmentIdsOption = Schema.decodeUnknownOption(AttachmentIdListJson);
const encodeAttachmentIds = Schema.encodeSync(AttachmentIdListJson);
const isComposerDraftSyncError = Schema.is(ComposerDraftSyncError);

const textEncoder = new TextEncoder();

function decodeRow(row: ComposerDraftRow): SyncedComposerDraftRecord {
  const payload = row.payload_json === null ? null : decodePayloadJson(row.payload_json);
  const promotedTo =
    row.promoted_to_json === null ? undefined : decodePromotedToJson(row.promoted_to_json);
  return decodeRecord({
    draftKey: row.draft_key,
    kind: row.kind,
    environmentId: row.environment_id,
    threadId: row.thread_id,
    updatedAtMs: row.updated_at_ms,
    originClientId: row.origin_client_id,
    deletedAtMs: row.deleted_at_ms,
    deletedReason: row.deleted_reason,
    ...(promotedTo === undefined ? {} : { promotedTo }),
    payload,
  });
}

function tryDecodeRow(
  row: ComposerDraftRow,
):
  | { readonly ok: true; readonly record: SyncedComposerDraftRecord }
  | { readonly ok: false; readonly cause: unknown } {
  try {
    return { ok: true, record: decodeRow(row) };
  } catch (cause) {
    return { ok: false, cause };
  }
}

function toSyncError(operation: ComposerDraftSyncError["operation"], detail?: string) {
  return (cause: unknown): ComposerDraftSyncError =>
    isComposerDraftSyncError(cause)
      ? cause
      : new ComposerDraftSyncError({
          operation,
          ...(detail === undefined ? {} : { detail }),
          cause,
        });
}

export class ComposerDraftsService extends Context.Service<
  ComposerDraftsService,
  {
    readonly list: Effect.Effect<ReadonlyArray<SyncedComposerDraftRecord>, ComposerDraftSyncError>;
    readonly listForEnvironment: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<ReadonlyArray<SyncedComposerDraftRecord>, ComposerDraftSyncError>;
    readonly sync: (
      input: ComposerDraftsSyncInput,
      expectedEnvironmentId?: EnvironmentId,
    ) => Effect.Effect<ComposerDraftsSyncResult, ComposerDraftSyncError>;
    readonly markExecuted: (input: {
      readonly environmentId: EnvironmentId;
      readonly draftKey: SyncedComposerDraftKey;
      readonly maxUpdatedAtMs: number;
      readonly promotedTo?: ScopedThreadRef;
    }) => Effect.Effect<ReadonlyArray<SyncedComposerDraftRecord>, ComposerDraftSyncError>;
    readonly referencedAttachmentIds: Effect.Effect<ReadonlySet<string>, ComposerDraftSyncError>;
    /** Subscribe before reading a snapshot so no delta falls between the two. */
    readonly subscribeChanges: Effect.Effect<
      Stream.Stream<ComposerDraftsStreamEvent>,
      never,
      Scope.Scope
    >;
    readonly subscribeChangesForEnvironment: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<Stream.Stream<ComposerDraftsStreamEvent>, never, Scope.Scope>;
  }
>()("t3/composerDrafts/ComposerDraftsService") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const writeSemaphore = yield* Semaphore.make(1);
  const changes = yield* PubSub.unbounded<ComposerDraftsStreamEvent>();

  const pruneExpiredTombstones = Effect.fn("ComposerDraftsService.pruneExpiredTombstones")(
    function* (nowMs: number) {
      const cutoff = nowMs - COMPOSER_DRAFT_TOMBSTONE_TTL_MS;
      yield* sql`
        DELETE FROM composer_drafts
        WHERE deleted_at_ms IS NOT NULL
          AND deleted_at_ms < ${cutoff}
      `;
    },
  );

  // Best-effort startup prune; keep startup resilient if the DB is read-only.
  yield* Clock.currentTimeMillis.pipe(
    Effect.flatMap((nowMs) => pruneExpiredTombstones(nowMs)),
    Effect.ignore({ log: true }),
  );

  const upsertRow = Effect.fnUntraced(function* (
    record: SyncedComposerDraftRecord,
    encodedPayload: string | null,
  ) {
    const promotedToJson =
      record.promotedTo === undefined || record.promotedTo === null
        ? null
        : encodePromotedToJson(record.promotedTo);
    const attachmentIdsJson =
      record.payload === null
        ? "[]"
        : encodeAttachmentIds(
            record.payload.attachments.map((attachment) => attachment.attachmentId),
          );
    yield* sql`
      INSERT INTO composer_drafts (
        draft_key,
        kind,
        environment_id,
        thread_id,
        updated_at_ms,
        origin_client_id,
        deleted_at_ms,
        deleted_reason,
        promoted_to_json,
        payload_json,
        attachment_ids_json
      )
      VALUES (
        ${record.draftKey},
        ${record.kind},
        ${record.environmentId},
        ${record.threadId},
        ${record.updatedAtMs},
        ${record.originClientId},
        ${record.deletedAtMs},
        ${record.deletedReason},
        ${promotedToJson},
        ${encodedPayload},
        ${attachmentIdsJson}
      )
      ON CONFLICT (draft_key) DO UPDATE SET
        kind = excluded.kind,
        environment_id = excluded.environment_id,
        thread_id = excluded.thread_id,
        updated_at_ms = excluded.updated_at_ms,
        origin_client_id = excluded.origin_client_id,
        deleted_at_ms = excluded.deleted_at_ms,
        deleted_reason = excluded.deleted_reason,
        promoted_to_json = excluded.promoted_to_json,
        payload_json = excluded.payload_json,
        attachment_ids_json = excluded.attachment_ids_json
    `;
  });

  const decodeRows = Effect.fnUntraced(function* (rows: ReadonlyArray<ComposerDraftRow>) {
    const records: SyncedComposerDraftRecord[] = [];
    for (const row of rows) {
      const decoded = tryDecodeRow(row);
      if (decoded.ok) {
        records.push(decoded.record);
      } else {
        yield* Effect.logWarning("Skipping malformed composer_drafts row.", {
          draftKey: row.draft_key,
          cause: decoded.cause,
        });
      }
    }
    return records;
  });

  const list = Effect.fn("ComposerDraftsService.list")(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    const cutoff = nowMs - COMPOSER_DRAFT_TOMBSTONE_TTL_MS;
    const rows = yield* sql<ComposerDraftRow>`
      SELECT
        draft_key,
        kind,
        environment_id,
        thread_id,
        updated_at_ms,
        origin_client_id,
        deleted_at_ms,
        deleted_reason,
        promoted_to_json,
        payload_json
      FROM composer_drafts
      WHERE deleted_at_ms IS NULL
         OR deleted_at_ms >= ${cutoff}
      ORDER BY updated_at_ms DESC
    `.pipe(NodeSqliteClient.readOnly, Effect.mapError(toSyncError("list")));
    return yield* decodeRows(rows);
  });

  const listForEnvironment = Effect.fn("ComposerDraftsService.listForEnvironment")(function* (
    environmentId: EnvironmentId,
  ) {
    const records = yield* list();
    return records.filter((record) =>
      isComposerDraftRecordScopedToEnvironment(environmentId, record),
    );
  });

  const sync = Effect.fn("ComposerDraftsService.sync")(function* (
    input: ComposerDraftsSyncInput,
    expectedEnvironmentId?: EnvironmentId,
  ) {
    if (input.records.length === 0) {
      return { appliedKeys: [], records: [] };
    }

    const encodedPayloads = new Map<SyncedComposerDraftKey, string | null>();
    for (const record of input.records) {
      if (
        expectedEnvironmentId !== undefined &&
        !isComposerDraftRecordScopedToEnvironment(expectedEnvironmentId, record)
      ) {
        return yield* new ComposerDraftSyncError({
          operation: "sync",
          detail: `Draft '${record.draftKey}' is not scoped to environment '${expectedEnvironmentId}'.`,
        });
      }
      if (record.payload === null) {
        encodedPayloads.set(record.draftKey, null);
        continue;
      }
      const encoded = encodePayloadJson(record.payload);
      if (textEncoder.encode(encoded).byteLength > MAX_SYNCED_COMPOSER_DRAFT_PAYLOAD_BYTES) {
        return yield* new ComposerDraftSyncError({
          operation: "payload-too-large",
          detail: `Draft '${record.draftKey}' exceeds ${MAX_SYNCED_COMPOSER_DRAFT_PAYLOAD_BYTES} bytes.`,
        });
      }
      encodedPayloads.set(record.draftKey, encoded);
    }

    const nowMs = yield* Clock.currentTimeMillis;

    const outcome = yield* writeSemaphore.withPermits(1)(
      sql
        .withTransaction(
          Effect.gen(function* () {
            const appliedKeys: SyncedComposerDraftKey[] = [];
            const changedWinners: SyncedComposerDraftRecord[] = [];
            const returnedRecords: SyncedComposerDraftRecord[] = [];

            for (const incoming of input.records) {
              const existingRows = yield* sql<ComposerDraftRow>`
                SELECT
                  draft_key,
                  kind,
                  environment_id,
                  thread_id,
                  updated_at_ms,
                  origin_client_id,
                  deleted_at_ms,
                  deleted_reason,
                  promoted_to_json,
                  payload_json
                FROM composer_drafts
                WHERE draft_key = ${incoming.draftKey}
              `;
              let existing: SyncedComposerDraftRecord | undefined;
              if (existingRows[0] !== undefined) {
                const decoded = tryDecodeRow(existingRows[0]);
                existing = decoded.ok ? decoded.record : undefined;
              }

              const { winner, changed } = mergeComposerDraftRecord(existing, incoming);
              if (changed) {
                yield* upsertRow(winner, encodedPayloads.get(winner.draftKey) ?? null);
                appliedKeys.push(winner.draftKey);
                changedWinners.push(winner);
              }
              returnedRecords.push(winner);
            }

            if (changedWinners.length > 0) {
              const countRows = yield* sql<{ readonly count: number }>`
                SELECT COUNT(*) AS count
                FROM composer_drafts
                WHERE deleted_at_ms IS NULL
              `;
              const activeCount = countRows[0]?.count ?? 0;
              if (activeCount > MAX_SYNCED_COMPOSER_DRAFTS) {
                const excess = activeCount - MAX_SYNCED_COMPOSER_DRAFTS;
                yield* sql`
                  DELETE FROM composer_drafts
                  WHERE draft_key IN (
                    SELECT draft_key
                    FROM composer_drafts
                    WHERE deleted_at_ms IS NULL
                    ORDER BY updated_at_ms ASC
                    LIMIT ${excess}
                  )
                `;
              }
              yield* pruneExpiredTombstones(nowMs);
            }

            return { appliedKeys, changedWinners, returnedRecords };
          }),
        )
        .pipe(Effect.mapError(toSyncError("sync"))),
    );

    if (outcome.changedWinners.length > 0) {
      yield* PubSub.publish(changes, { type: "delta", records: outcome.changedWinners });
    }

    return {
      appliedKeys: outcome.appliedKeys,
      records: outcome.returnedRecords,
    };
  });

  const markExecuted = Effect.fn("ComposerDraftsService.markExecuted")(function* (input: {
    readonly environmentId: EnvironmentId;
    readonly draftKey: SyncedComposerDraftKey;
    readonly maxUpdatedAtMs: number;
    readonly promotedTo?: ScopedThreadRef;
  }) {
    const nowMs = yield* Clock.currentTimeMillis;
    const tombstones = yield* writeSemaphore.withPermits(1)(
      sql
        .withTransaction(
          Effect.gen(function* () {
            const rows = yield* sql<ComposerDraftRow>`
              SELECT
                draft_key,
                kind,
                environment_id,
                thread_id,
                updated_at_ms,
                origin_client_id,
                deleted_at_ms,
                deleted_reason,
                promoted_to_json,
                payload_json
              FROM composer_drafts
              WHERE draft_key = ${input.draftKey}
                AND environment_id = ${input.environmentId}
                AND deleted_at_ms IS NULL
                AND updated_at_ms <= ${input.maxUpdatedAtMs}
            `;
            if (rows.length === 0) {
              return [] as SyncedComposerDraftRecord[];
            }

            const updated: SyncedComposerDraftRecord[] = [];
            for (const row of rows) {
              const deletedAtMs = Math.max(nowMs, row.updated_at_ms + 1);
              const tombstone = decodeRecord({
                draftKey: row.draft_key,
                kind: row.kind,
                environmentId: row.environment_id,
                threadId: row.thread_id,
                updatedAtMs: deletedAtMs,
                originClientId: `server:${input.environmentId}`,
                deletedAtMs,
                deletedReason: "executed",
                ...(row.kind === "new" && input.promotedTo !== undefined
                  ? { promotedTo: input.promotedTo }
                  : {}),
                payload: null,
              });
              yield* upsertRow(tombstone, null);
              updated.push(tombstone);
            }
            return updated;
          }),
        )
        .pipe(Effect.mapError(toSyncError("mark-executed"))),
    );

    if (tombstones.length > 0) {
      yield* PubSub.publish(changes, { type: "delta", records: tombstones });
    }
    return tombstones;
  });

  const referencedAttachmentIds = Effect.fn("ComposerDraftsService.referencedAttachmentIds")(
    function* () {
      const rows = yield* sql<{ readonly attachment_ids_json: string }>`
        SELECT attachment_ids_json
        FROM composer_drafts
        WHERE deleted_at_ms IS NULL
          AND attachment_ids_json != '[]'
      `.pipe(NodeSqliteClient.readOnly, Effect.mapError(toSyncError("list")));
      const ids = new Set<string>();
      for (const row of rows) {
        const decoded = decodeAttachmentIdsOption(row.attachment_ids_json);
        if (decoded._tag !== "Some") continue;
        for (const id of decoded.value) {
          ids.add(id);
        }
      }
      return ids as ReadonlySet<string>;
    },
  );

  const subscribeChangesForEnvironment = Effect.fn(
    "ComposerDraftsService.subscribeChangesForEnvironment",
  )(function* (environmentId: EnvironmentId) {
    const subscription = yield* PubSub.subscribe(changes);
    return Stream.fromSubscription(subscription).pipe(
      Stream.map((event) => ({
        ...event,
        records: event.records.filter((record) =>
          isComposerDraftRecordScopedToEnvironment(environmentId, record),
        ),
      })),
      Stream.filter((event) => event.records.length > 0),
    );
  });

  return ComposerDraftsService.of({
    list: list(),
    listForEnvironment,
    sync,
    markExecuted,
    referencedAttachmentIds: referencedAttachmentIds(),
    subscribeChanges: PubSub.subscribe(changes).pipe(
      Effect.map((subscription) => Stream.fromSubscription(subscription)),
    ),
    subscribeChangesForEnvironment,
  });
});

export const layer = Layer.effect(ComposerDraftsService, make);

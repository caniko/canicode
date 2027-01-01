package dev.canicode.mobile.data

import android.content.ContentValues
import android.database.sqlite.SQLiteDatabase
import dev.canicode.mobile.migration.AndroidKeystoreSecretBox
import dev.canicode.mobile.migration.MigrationReceipt
import dev.canicode.mobile.migration.MigrationStore
import dev.canicode.mobile.migration.SecretBox
import dev.canicode.mobile.migration.DpopKeyMaterial
import dev.canicode.mobile.migration.ValidatedDpopKey
import androidx.core.database.sqlite.transaction
import java.util.UUID
import org.json.JSONArray
import org.json.JSONObject
import uniffi.canicode_mobile_ffi.EnvironmentSession
import uniffi.canicode_mobile_ffi.PairedEnvironment
import uniffi.canicode_mobile_ffi.ServerRoute
import java.io.File
import java.nio.charset.StandardCharsets

data class StoredEnvironment(
    val environmentId: String,
    val label: String,
    val enabled: Boolean,
    val primaryConnectionId: String?,
    val routes: List<StoredRouteRecord>,
)

data class StoredRouteRecord(
    val connectionId: String,
    val environmentId: String,
    val targetTag: String,
    val httpBaseUrl: String?,
    val wsBaseUrl: String?,
    val networkHint: String?,
    val learned: Boolean,
    val hasCredential: Boolean,
)

data class StoredDraftRecord(
    val draftKey: String,
    val text: String,
    val attachmentNames: List<String>,
    val syncUpdatedAtMs: Long?,
    val payloadJson: String,
)

data class StoredTombstoneRecord(
    val draftKey: String,
    val environmentId: String,
    val threadId: String,
    val deletedAtMs: Long,
    val payloadJson: String,
)

data class StoredOutboxRecord(
    val messageId: String,
    val environmentId: String,
    val threadId: String,
    val schemaVersion: Int,
    val text: String,
    val attachmentCount: Int,
    val createdAt: String,
    val payloadJson: String,
)

data class StoredIncomingShareRecord(
    val shareId: String,
    val text: String,
    val attachmentCount: Int,
    val createdAt: String,
    val payloadJson: String,
)

data class StoredAttachmentRecord(
    val fileName: String,
    val stagedPath: String,
    val sizeBytes: Long,
    val sha256: String,
)

/**
 * Active-generation repository over [MigrationStore].
 * Decrypts credentials on demand and never writes secrets to logs or toString().
 */
class AppRepository(
    private val store: MigrationStore,
    private val secretBox: SecretBox = AndroidKeystoreSecretBox(),
) {
    internal val draftOrigin by lazy { "android:${deviceId() ?: UUID.randomUUID()}" }

    fun activeReceipt(): MigrationReceipt? = store.readCommittedReceipt()

    fun activeGeneration(): Long =
        activeReceipt()?.generation ?: error("Cannot access repository before migration commits")

    fun activeAttachmentsDir(): File =
        store.generationAttachmentsDir(activeGeneration()).apply { mkdirs() }

    fun dpopThumbprint(): String? {
        val gen = activeGeneration().toString()
        return store.readableDatabase().rawQuery(
            "SELECT thumbprint FROM dpop_keys WHERE generation = ?",
            arrayOf(gen),
        ).use { c -> if (c.moveToFirst()) c.getString(0) else null }
    }

    fun deviceId(): String? {
        val gen = activeGeneration().toString()
        return store.readableDatabase().rawQuery(
            "SELECT agent_awareness_device_id FROM device_identity WHERE generation = ?",
            arrayOf(gen),
        ).use { c -> if (c.moveToFirst()) c.getString(0) else null }
    }

    fun listEnvironments(): List<StoredEnvironment> {
        val gen = activeGeneration().toString()
        val db = store.readableDatabase()
        val routesByEnv = mutableMapOf<String, MutableList<StoredRouteRecord>>()
        db.rawQuery(
            """
            SELECT r.connection_id, r.environment_id, target_tag,
                   http_base_url, ws_base_url, network_hint, learned, credential_blob IS NOT NULL OR t.token_blob IS NOT NULL
            FROM connection_routes r LEFT JOIN remote_dpop_tokens t ON r.target_tag='RelayConnectionTarget'
                AND t.generation=r.generation AND t.environment_id=r.environment_id
            WHERE r.generation = ?
            ORDER BY r.rowid ASC
            """.trimIndent(),
            arrayOf(gen),
        ).use { c ->
            while (c.moveToNext()) {
                val rec = StoredRouteRecord(
                    connectionId = c.getString(0),
                    environmentId = c.getString(1),
                    targetTag = c.getString(2),
                    httpBaseUrl = c.getString(3),
                    wsBaseUrl = c.getString(4),
                    networkHint = c.getString(5),
                    learned = c.getInt(6) != 0,
                    hasCredential = c.getInt(7) != 0,
                )
                routesByEnv.getOrPut(rec.environmentId) { mutableListOf() }.add(rec)
            }
        }

        val envs = mutableListOf<StoredEnvironment>()
        db.rawQuery(
            """
            SELECT environment_id, label, enabled, primary_connection_id
            FROM environments
            WHERE generation = ?
            ORDER BY rowid ASC
            """.trimIndent(),
            arrayOf(gen),
        ).use { c ->
            while (c.moveToNext()) {
                val envId = c.getString(0)
                envs.add(
                    StoredEnvironment(
                        environmentId = envId,
                        label = c.getString(1),
                        enabled = c.getInt(2) != 0,
                        primaryConnectionId = c.getString(3),
                        routes = routesByEnv[envId].orEmpty(),
                    ),
                )
            }
        }
        return envs
    }

    internal fun proofKey(): ValidatedDpopKey? {
        val gen = activeGeneration()
        return store.readableDatabase().rawQuery(
            "SELECT thumbprint, wrapped_private_jwk FROM dpop_keys WHERE generation=?", arrayOf(gen.toString()),
        ).use {
            if (!it.moveToFirst()) null else DpopKeyMaterial.verifyRewrappedKey(secretBox, gen, it.getString(0), it.getBlob(1))
        }
    }

    /**
     * Resolves decrypted direct/VPN UniFFI [ClassifiedRoute]s for an environment.
     */
    fun loadDialableRoutes(environmentId: String): List<ClassifiedRoute> {
        val gen = activeGeneration()
        val db = store.readableDatabase()
        val results = mutableListOf<ClassifiedRoute>()
        val signingKey by lazy { checkNotNull(proofKey()) }
        db.rawQuery(
            """
            SELECT r.connection_id, r.target_tag, r.http_base_url, r.network_hint, r.credential_blob,
                   t.endpoint_json, t.dpop_thumbprint, t.token_blob, t.expires_at_ms
            FROM connection_routes r LEFT JOIN remote_dpop_tokens t ON r.target_tag='RelayConnectionTarget'
                AND t.generation=r.generation AND t.environment_id=r.environment_id
            WHERE r.generation = ? AND r.environment_id = ?
            ORDER BY r.rowid ASC
            """.trimIndent(),
            arrayOf(gen.toString(), environmentId),
        ).use { c ->
            while (c.moveToNext()) {
                val connId = c.getString(0)
                val targetTag = c.getString(1)
                val relay = targetTag == "RelayConnectionTarget"
                if (relay && c.isNull(7)) continue
                val httpOrigin = if (relay) {
                    check(c.getString(6) == signingKey.thumbprint)
                    JSONObject(c.getString(5)).getString("httpBaseUrl")
                } else c.getString(2) ?: continue
                val networkHint = c.getString(3)
                val blob = c.getBlob(if (relay) 7 else 4) ?: continue
                val rawCredBytes = secretBox.open(
                    alias = AndroidKeystoreSecretBox.ALIAS_CATALOG_SECRET,
                    blob = blob,
                    aad = if (relay) MigrationStore.remoteDpopTokenAad(gen, environmentId, signingKey.thumbprint)
                        else MigrationStore.routeCredentialAad(gen, connId),
                )
                val raw = try {
                    String(rawCredBytes, StandardCharsets.UTF_8)
                } finally {
                    rawCredBytes.fill(0)
                }
                val credential = if (relay) null else JSONObject(raw)
                val dpop = relay || credential?.getString("_tag") == "DpopConnectionCredential"
                val token = when {
                    relay -> raw
                    dpop -> credential!!.getString("accessToken")
                    credential?.getString("_tag") == "BearerConnectionCredential" -> credential.getString("token")
                    else -> continue
                }
                if (token.isNotBlank()) {
                    val kind = FailoverConnector.classifyRoute(httpOrigin, networkHint, targetTag)
                    results.add(
                        ClassifiedRoute(
                            connectionId = connId,
                            kind = kind,
                            route = ServerRoute(origin = httpOrigin, accessToken = token),
                            proofKey = if (dpop) signingKey else null,
                            expiresAt = if (relay) c.getLong(8) else credential!!.optLong("expiresAtEpochMs", Long.MAX_VALUE),
                            relay = relay,
                        ),
                    )
                }
            }
        }
        return results
    }

    internal fun saveRenewal(environmentId: String, route: ClassifiedRoute, token: String, expiry: Long) {
        val gen = activeGeneration()
        val bytes = if (route.relay) token.toByteArray() else dpopCredential(token, expiry).toByteArray()
        val aad = if (route.relay) MigrationStore.remoteDpopTokenAad(gen, environmentId, route.proofKey!!.thumbprint)
            else MigrationStore.routeCredentialAad(gen, route.connectionId)
        val sealed = try {
            secretBox.seal(AndroidKeystoreSecretBox.ALIAS_CATALOG_SECRET, bytes, aad)
        } finally { bytes.fill(0) }
        val db = store.writableDatabase()
        val rows = if (route.relay) {
            db.update("remote_dpop_tokens", ContentValues().apply {
                put("token_blob", sealed)
                put("expires_at_ms", expiry)
            }, "generation=? AND environment_id=?", arrayOf(gen.toString(), environmentId))
        } else {
            db.update("connection_routes", ContentValues().apply { put("credential_blob", sealed) },
                "generation=? AND connection_id=?", arrayOf(gen.toString(), route.connectionId))
        }
        check(rows == 1)
    }

    private fun dpopCredential(token: String, expiry: Long) = JSONObject()
        .put("_tag", "DpopConnectionCredential").put("accessToken", token).put("expiresAtEpochMs", expiry).toString()

    fun savePairedEnvironment(paired: PairedEnvironment, key: ValidatedDpopKey? = null) {
        val gen = activeGeneration()
        val db = store.writableDatabase()
        val connId = "bearer:${paired.environmentId}:${paired.route.origin.hashCode().toUInt()}"
        val credJson = if (key != null) {
            dpopCredential(paired.route.accessToken, System.currentTimeMillis() + (paired.expiresIn * 1000).toLong())
        } else JSONObject()
            .put("_tag", "BearerConnectionCredential")
            .put("token", paired.route.accessToken)
            .toString()
        val credBytes = credJson.toByteArray(StandardCharsets.UTF_8)
        val sealedCred = try {
            secretBox.seal(
                alias = AndroidKeystoreSecretBox.ALIAS_CATALOG_SECRET,
                plaintext = credBytes,
                aad = MigrationStore.routeCredentialAad(gen, connId),
            )
        } finally {
            credBytes.fill(0)
        }

        db.beginTransaction()
        try {
            if (key != null) {
                val existing = dpopThumbprint()
                check(existing == null || existing == key.thumbprint)
                if (existing == null) db.insertOrThrow("dpop_keys", null, ContentValues().apply {
                    put("generation", gen)
                    put("thumbprint", key.thumbprint)
                    put("public_jwk_json", key.publicJwkJson)
                    put("wrapped_private_jwk", key.sealForGeneration(secretBox, gen))
                    put("created_at_ms", System.currentTimeMillis())
                })
            }
            db.insertWithOnConflict(
                "environments",
                null,
                ContentValues().apply {
                    put("generation", gen)
                    put("environment_id", paired.environmentId)
                    put("label", paired.label)
                    put("enabled", 1)
                    put("primary_connection_id", connId)
                    put("metadata_json", JSONObject().put("scope", paired.scope).toString())
                },
                SQLiteDatabase.CONFLICT_REPLACE,
            )
            db.insertWithOnConflict(
                "connection_routes",
                null,
                ContentValues().apply {
                    put("generation", gen)
                    put("connection_id", connId)
                    put("environment_id", paired.environmentId)
                    put("target_tag", "BearerConnectionTarget")
                    put("http_base_url", paired.route.origin)
                    put("ws_base_url", paired.route.origin.replaceFirst("http", "ws"))
                    put("network_hint", null as String?)
                    put("learned", 0)
                    put("credential_blob", sealedCred)
                },
                SQLiteDatabase.CONFLICT_REPLACE,
            )
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    fun forgetEnvironment(environmentId: String) {
        val gen = activeGeneration().toString()
        val db = store.writableDatabase()
        db.beginTransaction()
        try {
            db.delete("connection_routes", "generation = ? AND environment_id = ?", arrayOf(gen, environmentId))
            db.delete("remote_dpop_tokens", "generation = ? AND environment_id = ?", arrayOf(gen, environmentId))
            db.delete("environments", "generation = ? AND environment_id = ?", arrayOf(gen, environmentId))
            db.delete("client_cache", "generation = ? AND environment_id = ?", arrayOf(gen, environmentId))
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    fun loadCachedShellSnapshots(): Map<String, String> {
        val gen = activeGeneration().toString()
        val result = LinkedHashMap<String, String>()
        store.readableDatabase().rawQuery(
            "SELECT environment_id, cache_key FROM client_cache WHERE generation = ? AND kind = 'shell' ORDER BY updated_at DESC",
            arrayOf(gen),
        ).use { c ->
            while (c.moveToNext()) {
                val envId = c.getString(0)
                if (envId !in result) result[envId] = android.database.DatabaseUtils.stringForQuery(
                    store.readableDatabase(),
                    "SELECT payload FROM client_cache WHERE generation=? AND environment_id=? AND kind='shell' AND cache_key=?",
                    arrayOf(gen, envId, c.getString(1)),
                )
            }
        }
        return result
    }

    fun saveCachedShellSnapshot(environmentId: String, payload: String, updatedAtMs: Long = System.currentTimeMillis()) {
        saveSnapshot(environmentId, "shell", "shell", payload, updatedAtMs)
    }

    fun saveCachedThreadSnapshot(environmentId: String, threadId: String, payload: String) {
        saveSnapshot(environmentId, "thread", threadId, payload, System.currentTimeMillis())
    }

    private fun saveSnapshot(environmentId: String, kind: String, key: String, payload: String, updatedAtMs: Long) {
        val gen = activeGeneration()
        store.writableDatabase().insertWithOnConflict(
            "client_cache",
            null,
            ContentValues().apply {
                put("generation", gen)
                put("environment_id", environmentId)
                put("kind", kind)
                put("cache_key", key)
                put("schema_version", 1)
                put("payload", payload)
                put("updated_at", updatedAtMs)
            },
            SQLiteDatabase.CONFLICT_REPLACE,
        )
    }

    fun loadCachedThreadSnapshot(environmentId: String, threadId: String): String? {
        val gen = activeGeneration().toString()
        return android.database.DatabaseUtils.stringForQuery(
            store.readableDatabase(),
            "SELECT (SELECT payload FROM client_cache WHERE generation=? AND environment_id=? AND kind='thread' AND cache_key=?)",
            arrayOf(gen, environmentId, threadId),
        )
    }

    fun listDrafts(): List<StoredDraftRecord> {
        val gen = activeGeneration().toString()
        val list = mutableListOf<StoredDraftRecord>()
        store.readableDatabase().rawQuery(
            "SELECT draft_key, payload_json, sync_updated_at_ms FROM composer_drafts WHERE generation = ? ORDER BY draft_key ASC",
            arrayOf(gen),
        ).use { c ->
            while (c.moveToNext()) {
                val key = c.getString(0)
                val payload = c.getString(1)
                val updatedAt = if (c.isNull(2)) null else c.getLong(2)
                val obj = runCatching { JSONObject(payload) }.getOrDefault(JSONObject())
                val atts = obj.optJSONArray("attachments") ?: JSONArray()
                val names = buildList {
                    for (i in 0 until atts.length()) {
                        atts.optJSONObject(i)?.optString("name", "")?.takeIf { it.isNotBlank() }?.let(::add)
                    }
                }
                list.add(StoredDraftRecord(key, obj.optString("text", ""), names, updatedAt, payload))
            }
        }
        return list
    }

    fun saveDraft(
        draftKey: String,
        text: String,
        attachmentsJson: JSONArray? = null,
        nowMs: Long = System.currentTimeMillis(),
    ) {
        val gen = activeGeneration()
        store.writableDatabase().transaction {
            val payload = loadDraftPayload(gen, draftKey)
            val stamp = maxOf(nowMs, payload.optLong("syncUpdatedAtMs") + 1, lastDeletion(gen, draftKey) + 1)
            payload.put("text", text)
                .put("attachments", attachmentsJson ?: payload.optJSONArray("attachments") ?: JSONArray())
                .put("syncOriginClientId", draftOrigin)
                .put("syncPending", true)
            storeDraft(gen, draftKey, payload, stamp)
        }
    }

    private fun lastDeletion(gen: Long, key: String): Long = android.database.DatabaseUtils.longForQuery(
        store.readableDatabase(),
        "SELECT COALESCE(MAX(deleted_at_ms),0) FROM pending_tombstones WHERE generation=? AND draft_key=?",
        arrayOf(gen.toString(), dev.canicode.mobile.migration.ExpoFileImporters.mobileDraftKeyToSyncedKey(key)),
    )

    private fun storeDraft(gen: Long, draftKey: String, payload: JSONObject, nowMs: Long) {
        val encoded = payload.put("syncUpdatedAtMs", nowMs).toString()
        store.writableDatabase().insertWithOnConflict(
            "composer_drafts",
            null,
            ContentValues().apply {
                put("generation", gen)
                put("draft_key", draftKey)
                put("payload_json", encoded)
                put("sync_updated_at_ms", nowMs)
            },
            SQLiteDatabase.CONFLICT_REPLACE,
        )
    }

    private fun loadDraftPayload(generation: Long, draftKey: String): JSONObject {
        val existing = store.readableDatabase().rawQuery(
            "SELECT payload_json FROM composer_drafts WHERE generation = ? AND draft_key = ?",
            arrayOf(generation.toString(), draftKey),
        ).use { c -> if (c.moveToFirst()) c.getString(0) else null } ?: return JSONObject()
        return JSONObject(existing)
    }

    internal fun pendingDrafts(env: String): List<JSONObject> = listDrafts().mapNotNull { draft ->
        if (!draft.draftKey.startsWith("$env:")) return@mapNotNull null
        val local = JSONObject(draft.payloadJson)
        if (!local.optBoolean("syncPending", true)) return@mapNotNull null
        val wire = threadDraftRecord(env, draft.draftKey.removePrefix("$env:"), local, draftOrigin)
        wire.takeIf { it.getJSONObject("payload").toString().toByteArray().size <= 256 * 1024 }
    }

    internal fun mergeDrafts(
        env: String,
        session: EnvironmentSession,
        event: JSONObject,
    ): Set<String> = store.writableDatabase().transaction {
        val gen = activeGeneration()
        val records = event.getJSONArray("records")
        val incoming = mutableMapOf<String, JSONObject>()
        val local = JSONArray()
        for (i in 0 until records.length()) {
            val record = records.getJSONObject(i)
            val thread = record.getString("threadId")
            val key = "$env:$thread"
            if (record.optString("environmentId") != env || record.optString("draftKey") != "thread:$key") continue
            incoming[key] = record
            val draft = loadDraftPayload(gen, key)
            if (draft.has("text")) local.put(threadDraftRecord(env, thread, draft, draftOrigin))
        }
        if (incoming.isEmpty()) return@transaction emptySet()
        val tombstones = listTombstones().filter {
            it.environmentId == env && it.draftKey == "thread:$env:${it.threadId}" && "$env:${it.threadId}" in incoming
        }
        for (record in tombstones) local.put(record.toWire(draftOrigin))
        // Include offline edits and outstanding deletes in the shared reducer's revision ordering.
        val now = System.currentTimeMillis().toULong()
        if (local.length() > 0) session.applyDraftEvent(draftDelta(local).toString(), now)
        session.applyDraftEvent(event.toString(), now)
        val winners = JSONArray(session.draftSnapshot())
        val changed = mutableSetOf<String>()
        for (i in 0 until winners.length()) {
            val winner = winners.getJSONObject(i)
            if (winner.getString("kind") != "thread") continue
            val key = "$env:${winner.getString("threadId")}"
            val received = incoming[key] ?: continue
            if (winner.getLong("updatedAtMs") != received.getLong("updatedAtMs") ||
                winner.getString("originClientId") != received.getString("originClientId") ||
                winner.optLong("deletedAtMs", -1) != received.optLong("deletedAtMs", -1)) continue
            val payload = winner.optJSONObject("payload")
            if (payload == null) {
                delete("composer_drafts", "generation=? AND draft_key=?", arrayOf(gen.toString(), key))
            } else {
                val draft = loadDraftPayload(gen, key)
                applyThreadDraft(draft, payload, env)
                draft.put("syncOriginClientId", winner.getString("originClientId")).put("syncPending", false)
                storeDraft(gen, key, draft, winner.getLong("updatedAtMs"))
            }
            changed.add(key)
        }
        for (tombstone in tombstones) {
            if (tombstone.draftKey.removePrefix("thread:") in changed) acknowledgeDeletion(tombstone)
        }
        changed
    }

    internal fun appendIncomingShare(draftKey: String, share: StoredIncomingShareRecord) {
        store.writableDatabase().transaction {
            val draft = loadDraftPayload(activeGeneration(), draftKey)
            val attachments = draft.optJSONArray("attachments") ?: JSONArray()
            val added = JSONObject(share.payloadJson).getJSONArray("attachments")
            for (i in 0 until added.length()) attachments.put(added.getJSONObject(i))
            val text = listOf(draft.optString("text"), share.text).filter(String::isNotEmpty).joinToString("\n")
            saveDraft(draftKey, text, attachments)
            check(delete("incoming_shares", "generation=? AND share_id=?", arrayOf(activeGeneration().toString(), share.shareId)) == 1)
        }
    }

    internal fun enqueueDraft(environmentId: String, threadId: String, text: String) {
        val gen = activeGeneration()
        val key = "$environmentId:$threadId"
        val id = UUID.randomUUID().toString()
        val now = java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", java.util.Locale.US)
            .apply { timeZone = java.util.TimeZone.getTimeZone("UTC") }.format(java.util.Date())
        store.writableDatabase().transaction {
            val message = loadDraftPayload(gen, key).put("text", text).put("messageId", id)
                .put("commandId", UUID.randomUUID().toString()).put("createdAt", now)
                .put("environmentId", environmentId).put("threadId", threadId).put("schemaVersion", 4)
            check(text.isNotBlank() || message.getJSONArray("attachments").length() > 0)
            insertOrThrow("thread_outbox", null, ContentValues().apply {
                put("generation", gen)
                put("message_id", id)
                put("environment_id", environmentId)
                put("thread_id", threadId)
                put("schema_version", 4)
                put("created_at", now)
                put("payload_json", message.toString())
            })
            deleteDraftWithTombstone(key, environmentId, threadId, "executed")
        }
    }

    internal fun acknowledgeDeletion(record: StoredTombstoneRecord) {
        store.writableDatabase().delete("pending_tombstones",
            "generation=? AND environment_id=? AND draft_key=? AND deleted_at_ms=?",
            arrayOf(activeGeneration().toString(), record.environmentId, record.draftKey, record.deletedAtMs.toString()))
    }

    fun deleteDraftWithTombstone(
        draftKey: String,
        environmentId: String,
        threadId: String,
        reason: String = "deleted",
        nowMs: Long = System.currentTimeMillis(),
    ) {
        val gen = activeGeneration()
        val syncedKey = dev.canicode.mobile.migration.ExpoFileImporters.mobileDraftKeyToSyncedKey(draftKey)
        val db = store.writableDatabase()
        db.transaction {
            val stamp = maxOf(nowMs, loadDraftPayload(gen, draftKey).optLong("syncUpdatedAtMs") + 1, lastDeletion(gen, draftKey) + 1)
            val tombPayload = JSONObject()
                .put("draftKey", syncedKey)
                .put("kind", if (syncedKey.startsWith("new:")) "new" else "thread")
                .put("environmentId", environmentId)
                .put("threadId", threadId)
                .put("updatedAtMs", stamp)
                .put("deletedAtMs", stamp)
                .put("deletedReason", reason)
                .put("originClientId", draftOrigin)
                .put("payload", JSONObject.NULL)
                .toString()
            db.delete("composer_drafts", "generation = ? AND draft_key = ?", arrayOf(gen.toString(), draftKey))
            db.insertWithOnConflict(
                "pending_tombstones",
                null,
                ContentValues().apply {
                    put("generation", gen)
                    put("draft_key", syncedKey)
                    put("environment_id", environmentId)
                    put("thread_id", threadId)
                    put("deleted_at_ms", stamp)
                    put("payload_json", tombPayload)
                },
                SQLiteDatabase.CONFLICT_REPLACE,
            )
        }
    }

    fun listTombstones(): List<StoredTombstoneRecord> {
        val gen = activeGeneration().toString()
        val list = mutableListOf<StoredTombstoneRecord>()
        store.readableDatabase().rawQuery(
            "SELECT draft_key, environment_id, thread_id, deleted_at_ms, payload_json FROM pending_tombstones WHERE generation = ?",
            arrayOf(gen),
        ).use { c ->
            while (c.moveToNext()) {
                list.add(
                    StoredTombstoneRecord(
                        draftKey = c.getString(0),
                        environmentId = c.getString(1),
                        threadId = c.getString(2),
                        deletedAtMs = c.getLong(3),
                        payloadJson = c.getString(4),
                    ),
                )
            }
        }
        return list
    }

    fun listOutboxMessages(environmentId: String? = null, threadId: String? = null): List<StoredOutboxRecord> {
        val gen = activeGeneration().toString()
        val where = StringBuilder("generation = ?")
        val args = mutableListOf(gen)
        if (environmentId != null) {
            where.append(" AND environment_id = ?")
            args.add(environmentId)
        }
        if (threadId != null) {
            where.append(" AND thread_id = ?")
            args.add(threadId)
        }
        val list = mutableListOf<StoredOutboxRecord>()
        store.readableDatabase().rawQuery(
            "SELECT message_id, environment_id, thread_id, schema_version, created_at, payload_json FROM thread_outbox WHERE $where ORDER BY created_at ASC",
            args.toTypedArray(),
        ).use { c ->
            while (c.moveToNext()) {
                val payload = c.getString(5)
                val obj = runCatching { JSONObject(payload) }.getOrDefault(JSONObject())
                list.add(
                    StoredOutboxRecord(
                        messageId = c.getString(0),
                        environmentId = c.getString(1),
                        threadId = c.getString(2),
                        schemaVersion = c.getInt(3),
                        text = obj.optString("text", ""),
                        attachmentCount = obj.optJSONArray("attachments")?.length() ?: 0,
                        createdAt = c.getString(4),
                        payloadJson = payload,
                    ),
                )
            }
        }
        return list
    }

    internal fun persistUpload(messageId: String, payload: JSONObject) {
        check(store.writableDatabase().update("thread_outbox", ContentValues().apply {
            put("payload_json", payload.toString())
        }, "generation=? AND message_id=?", arrayOf(activeGeneration().toString(), messageId)) == 1)
    }

    fun removeOutboxMessage(messageId: String) {
        val gen = activeGeneration().toString()
        store.writableDatabase().delete(
            "thread_outbox",
            "generation = ? AND message_id = ?",
            arrayOf(gen, messageId),
        )
    }

    fun listIncomingShares(): List<StoredIncomingShareRecord> {
        val gen = activeGeneration().toString()
        val list = mutableListOf<StoredIncomingShareRecord>()
        store.readableDatabase().rawQuery(
            "SELECT share_id, created_at, payload_json FROM incoming_shares WHERE generation = ? ORDER BY created_at DESC",
            arrayOf(gen),
        ).use { c ->
            while (c.moveToNext()) {
                val payload = c.getString(2)
                val obj = runCatching { JSONObject(payload) }.getOrDefault(JSONObject())
                list.add(
                    StoredIncomingShareRecord(
                        shareId = c.getString(0),
                        text = obj.optString("text", ""),
                        attachmentCount = obj.optJSONArray("attachments")?.length() ?: 0,
                        createdAt = c.getString(1),
                        payloadJson = payload,
                    ),
                )
            }
        }
        return list
    }

    fun saveIncomingShare(
        shareId: String,
        createdAt: String,
        payloadJson: String,
        newAttachments: List<StoredAttachmentRecord>,
    ) {
        val gen = activeGeneration()
        val db = store.writableDatabase()
        db.beginTransaction()
        try {
            for (att in newAttachments) {
                db.insertWithOnConflict(
                    "attachments",
                    null,
                    ContentValues().apply {
                        put("generation", gen)
                        put("file_name", att.fileName)
                        put("staged_path", att.stagedPath)
                        put("size_bytes", att.sizeBytes)
                        put("sha256", att.sha256)
                    },
                    SQLiteDatabase.CONFLICT_REPLACE,
                )
            }
            db.insertWithOnConflict(
                "incoming_shares",
                null,
                ContentValues().apply {
                    put("generation", gen)
                    put("share_id", shareId)
                    put("created_at", createdAt)
                    put("payload_json", payloadJson)
                },
                SQLiteDatabase.CONFLICT_REPLACE,
            )
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    fun removeIncomingShare(shareId: String) {
        val gen = activeGeneration().toString()
        store.writableDatabase().delete(
            "incoming_shares",
            "generation = ? AND share_id = ?",
            arrayOf(gen, shareId),
        )
    }

    fun listAttachments(): List<StoredAttachmentRecord> {
        val gen = activeGeneration().toString()
        val list = mutableListOf<StoredAttachmentRecord>()
        store.readableDatabase().rawQuery(
            "SELECT file_name, staged_path, size_bytes, sha256 FROM attachments WHERE generation = ? ORDER BY file_name ASC",
            arrayOf(gen),
        ).use { c ->
            while (c.moveToNext()) {
                list.add(
                    StoredAttachmentRecord(
                        fileName = c.getString(0),
                        stagedPath = c.getString(1),
                        sizeBytes = c.getLong(2),
                        sha256 = c.getString(3),
                    ),
                )
            }
        }
        return list
    }
}

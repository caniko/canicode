package dev.canicode.mobile.migration

import org.json.JSONObject

enum class MigrationErrorCode(val wireCode: String) {
    SECURE_STORE_DECRYPT_FAILED("secure_store_decrypt_failed"),
    SECURE_STORE_KEY_MISSING("secure_store_key_missing"),
    SECURE_STORE_CORRUPT("secure_store_corrupt"),
    SECRET_BOX_OPEN_FAILED("secret_box_open_failed"),
    DPOP_KEY_INVALID("dpop_key_invalid"),
    DPOP_THUMBPRINT_MISMATCH("dpop_thumbprint_mismatch"),
    CATALOG_INVALID("catalog_invalid"),
    SQLITE_IMPORT_FAILED("sqlite_import_failed"),
    DRAFTS_INVALID("drafts_invalid"),
    TOMBSTONES_INVALID("tombstones_invalid"),
    OUTBOX_INVALID("outbox_invalid"),
    INCOMING_SHARES_INVALID("incoming_shares_invalid"),
    PATH_ESCAPE_REJECTED("path_escape_rejected"),
    ATTACHMENT_MISSING_OR_CORRUPT("attachment_missing_or_corrupt"),
    VALIDATION_FAILED("validation_failed"),
    COMMIT_FAILED("commit_failed"),
}

/**
 * Migration exception carrying ONLY secret-free error codes and sanitized structural messages.
 */
class MigrationException(
    val code: MigrationErrorCode,
    val safeMessage: String,
    cause: Throwable? = null,
) : Exception("${code.wireCode}: $safeMessage", cause)

data class MigrationCounts(
    val environments: Int = 0,
    val routes: Int = 0,
    val remoteDpopTokens: Int = 0,
    val clientCacheRows: Int = 0,
    val clientPreferencesRows: Int = 0,
    val composerDrafts: Int = 0,
    val pendingTombstones: Int = 0,
    val threadOutboxMessages: Int = 0,
    val incomingShares: Int = 0,
    val attachments: Int = 0,
) {
    fun toJson(): JSONObject = JSONObject()
        .put("environments", environments)
        .put("routes", routes)
        .put("remoteDpopTokens", remoteDpopTokens)
        .put("clientCacheRows", clientCacheRows)
        .put("clientPreferencesRows", clientPreferencesRows)
        .put("composerDrafts", composerDrafts)
        .put("pendingTombstones", pendingTombstones)
        .put("threadOutboxMessages", threadOutboxMessages)
        .put("incomingShares", incomingShares)
        .put("attachments", attachments)

    companion object {
        fun fromJson(obj: JSONObject): MigrationCounts = MigrationCounts(
            environments = obj.optInt("environments", 0),
            routes = obj.optInt("routes", 0),
            remoteDpopTokens = obj.optInt("remoteDpopTokens", 0),
            clientCacheRows = obj.optInt("clientCacheRows", 0),
            clientPreferencesRows = obj.optInt("clientPreferencesRows", 0),
            composerDrafts = obj.optInt("composerDrafts", 0),
            pendingTombstones = obj.optInt("pendingTombstones", 0),
            threadOutboxMessages = obj.optInt("threadOutboxMessages", 0),
            incomingShares = obj.optInt("incomingShares", 0),
            attachments = obj.optInt("attachments", 0),
        )
    }
}

/**
 * Safe diagnostic summary of committed migration state. Contains ZERO tokens, JWKs, prompts, or draft bodies.
 */
data class MigrationReceipt(
    val generation: Long,
    val source: String,
    val catalogSource: String,
    val hasDpopKey: Boolean,
    val dpopThumbprint: String?,
    val hasDeviceId: Boolean,
    val counts: MigrationCounts,
    val recoveredInterruptedGenerations: Int,
    val committedAtMs: Long,
) {
    fun toSafeJson(): JSONObject = JSONObject()
        .put("generation", generation)
        .put("source", source)
        .put("catalogSource", catalogSource)
        .put("hasDpopKey", hasDpopKey)
        .put("dpopThumbprint", dpopThumbprint ?: JSONObject.NULL)
        .put("hasDeviceId", hasDeviceId)
        .put("counts", counts.toJson())
        .put("recoveredInterruptedGenerations", recoveredInterruptedGenerations)
        .put("committedAtMs", committedAtMs)

    companion object {
        fun fromSafeJson(json: String): MigrationReceipt {
            val obj = JSONObject(json)
            val tp = if (obj.isNull("dpopThumbprint")) null else obj.optString("dpopThumbprint", "").takeIf { it.isNotBlank() }
            return MigrationReceipt(
                generation = obj.getLong("generation"),
                source = obj.getString("source"),
                catalogSource = obj.optString("catalogSource", CatalogSource.NONE.wireValue),
                hasDpopKey = obj.optBoolean("hasDpopKey", false),
                dpopThumbprint = tp,
                hasDeviceId = obj.optBoolean("hasDeviceId", false),
                counts = MigrationCounts.fromJson(obj.optJSONObject("counts") ?: JSONObject()),
                recoveredInterruptedGenerations = obj.optInt("recoveredInterruptedGenerations", 0),
                committedAtMs = obj.optLong("committedAtMs", 0L),
            )
        }
    }
}

sealed interface MigrationState {
    data object Pending : MigrationState
    data class Ready(val receipt: MigrationReceipt) : MigrationState
    data class Failed(
        val code: MigrationErrorCode,
        val safeMessage: String,
    ) : MigrationState
}

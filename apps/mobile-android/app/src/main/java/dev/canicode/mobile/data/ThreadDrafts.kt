package dev.canicode.mobile.data

import org.json.JSONArray
import org.json.JSONObject

private val draftOptions = listOf(
    "context", "modelSelection", "modelSelectionExplicit", "runtimeMode", "interactionMode", "freshContext",
)
private val attachmentFields = listOf("id", "type", "name", "mimeType", "sizeBytes", "source", "uploadedDescriptor")

internal fun draftDelta(records: JSONArray): JSONObject = JSONObject().put("type", "delta").put("records", records)

internal fun StoredTombstoneRecord.toWire(origin: String): JSONObject = JSONObject(payloadJson).apply {
    if (isNull("deletedReason")) put("deletedReason", optString("deleteReason", "deleted"))
    remove("deleteReason")
    if (isNull("originClientId")) put("originClientId", origin)
    if (isNull("updatedAtMs")) put("updatedAtMs", deletedAtMs)
    put("payload", JSONObject.NULL)
}

internal fun threadDraftRecord(env: String, thread: String, local: JSONObject, origin: String): JSONObject {
    val uploaded = JSONArray()
    val attachments = local.optJSONArray("attachments") ?: JSONArray()
    for (i in 0 until attachments.length()) {
        val file = attachments.getJSONObject(i)
        if (file.optString("uploadEnvironmentId") != env || file.isNull("uploadedAttachmentId")) continue
        val ref = JSONObject().put("attachmentId", file.getString("uploadedAttachmentId")).put("environmentId", env)
        for (field in attachmentFields) if (!file.isNull(field)) ref.put(field, file.get(field))
        uploaded.put(ref)
    }
    val target = JSONObject().put("environmentId", env).put("threadId", thread)
    val payload = JSONObject().put("kind", "thread").put("threadTarget", target)
        .put("prompt", local.getString("text")).put("attachments", uploaded)
    for (field in draftOptions) if (local.has(field)) payload.put(field, local.get(field))
    return JSONObject().put("draftKey", "thread:$env:$thread").put("kind", "thread")
        .put("environmentId", env).put("threadId", thread).put("payload", payload)
        .put("updatedAtMs", local.optLong("syncUpdatedAtMs"))
        .put("originClientId", local.optString("syncOriginClientId", origin))
        .put("deletedAtMs", JSONObject.NULL).put("deletedReason", JSONObject.NULL)
}

internal fun applyThreadDraft(local: JSONObject, payload: JSONObject, env: String) {
    val files = JSONArray()
    val remote = payload.getJSONArray("attachments")
    for (i in 0 until remote.length()) {
        val ref = remote.getJSONObject(i)
        val file = JSONObject().put("uploadedAttachmentId", ref.getString("attachmentId")).put("uploadEnvironmentId", env)
        for (field in attachmentFields) if (!ref.isNull(field)) file.put(field, ref.get(field))
        files.put(file)
    }
    // Staged files belong to this device until outbox upload. Never relay their URIs or drop them on echo.
    local.optJSONArray("attachments")?.let { staged ->
        for (i in 0 until staged.length()) {
            val file = staged.getJSONObject(i)
            if (file.isNull("uploadedAttachmentId") && !file.isNull("fileUri")) files.put(file)
        }
    }
    for (field in draftOptions) local.put(field, payload.opt(field))
    local.put("text", payload.getString("prompt")).put("attachments", files)
}

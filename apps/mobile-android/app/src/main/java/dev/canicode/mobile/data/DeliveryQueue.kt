package dev.canicode.mobile.data

import android.net.Uri
import dev.canicode.mobile.migration.PathSecurity
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.withTimeoutOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Request
import okhttp3.RequestBody.Companion.asRequestBody
import org.json.JSONArray
import org.json.JSONObject
import uniffi.canicode_mobile_ffi.EnvironmentSession
import java.io.File
import java.io.IOException
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicLong

/** One ordered sender per socket. Only the socket's receive loop may complete requests. */
internal class DeliveryQueue(
    private val env: String,
    private val repo: AppRepository,
    private val connection: RpcConnectionHandle,
    private val ids: AtomicLong,
    private val drafts: EnvironmentSession,
    private val draftsChanged: suspend (Set<String>) -> Unit,
) {
    private val pending = ConcurrentHashMap<Long, CompletableDeferred<JSONObject>>()
    private val wake = Channel<Unit>(Channel.CONFLATED)
    fun notifyPending() { wake.trySend(Unit) }
    fun complete(id: Long, exit: JSONObject) { pending.remove(id)?.complete(exit) }

    private suspend fun call(tag: String, payload: JSONObject): JSONObject {
        val id = ids.getAndIncrement()
        val reply = CompletableDeferred<JSONObject>()
        pending[id] = reply
        try {
            connection.send(ProjectionParser.buildRpcRequestFrame(id, tag, payload))
            val exit = withTimeoutOrNull(30_000) { reply.await() } ?: throw IOException("No acknowledgment")
            check(exit.getString("_tag") == "Success")
            return exit.getJSONObject("value")
        } finally { pending.remove(id) }
    }

    suspend fun receiveDrafts(event: JSONObject) {
        val changed = repo.mergeDrafts(env, drafts, event)
        if (changed.isNotEmpty()) draftsChanged(changed)
    }

    suspend fun run(refresh: suspend () -> Unit) {
        var retries = 0
        while (true) {
            var retry = false
            val deletions = repo.listTombstones().filter { it.environmentId == env }.associateBy { it.draftKey }
            val changes = deletions.mapValuesTo(linkedMapOf()) { it.value.toWire(repo.draftOrigin) }
            for (record in repo.pendingDrafts(env)) changes[record.getString("draftKey")] = record
            for (batch in changes.values.chunked(100)) {
                try {
                    val result = call("composerDrafts.sync", JSONObject().put("records", JSONArray(batch)))
                    val keys = result.getJSONArray("appliedKeys")
                    val applied = (0 until keys.length()).mapTo(hashSetOf()) { keys.getString(it) }
                    val confirmed = result.getJSONArray("records")
                    val winners = (0 until confirmed.length()).mapTo(hashSetOf()) { confirmed.getJSONObject(it).getString("draftKey") }
                    for (record in batch) {
                        val key = record.getString("draftKey")
                        if (key !in winners) {
                            if (key in applied) confirmed.put(record) else retry = true
                        }
                    }
                    receiveDrafts(draftDelta(confirmed))
                    for (i in 0 until confirmed.length()) {
                        val winner = confirmed.getJSONObject(i)
                        val deletion = deletions[winner.getString("draftKey")] ?: continue
                        if (deletion.draftKey.startsWith("new:") && winner.optString("environmentId") == env &&
                            maxOf(winner.optLong("updatedAtMs"), winner.optLong("deletedAtMs")) >= deletion.deletedAtMs) {
                            repo.acknowledgeDeletion(deletion)
                        }
                    }
                } catch (e: CancellationException) { throw e }
                catch (_: Exception) {
                    retry = true
                    break
                }
            }
            val messages = repo.listOutboxMessages(env)
            val files = if (messages.any { it.attachmentCount > 0 }) {
                repo.listAttachments().associateBy { Uri.fromFile(File(it.stagedPath)).toString() }
            } else emptyMap()
            val blocked = mutableSetOf<String>()
            for (message in messages) {
                if (message.threadId in blocked) continue
                try {
                    val source = JSONObject(message.payloadJson)
                    // A text-only send can be queued before a draft has been saved.
                    val attachments = if (source.has("attachments")) source.getJSONArray("attachments") else JSONArray()
                    val refs = JSONArray()
                    for (i in 0 until attachments.length()) {
                        val att = attachments.getJSONObject(i)
                        val existing = att.optString("uploadedAttachmentId").takeIf {
                            it.isNotBlank() && !att.isNull("uploadedAttachmentId") && att.optString("uploadEnvironmentId") == env
                        }
                        // Older drafts classified every image/* stream as an image upload.
                        if (existing == null && att.getString("type") == "image") {
                            val mime = uploadMimeType(att.getString("mimeType"))
                            att.put("mimeType", mime)
                            if (!isUploadImage(mime, att.getLong("sizeBytes"))) att.put("type", "file")
                        }
                        val ref = JSONObject().put("type", att.getString("type")).put("name", att.getString("name"))
                            .put("mimeType", att.getString("mimeType")).put("sizeBytes", att.getLong("sizeBytes"))
                        val id = existing ?: upload(ref, files.getValue(att.getString("fileUri"))).also {
                            att.put("uploadedAttachmentId", it).put("uploadEnvironmentId", env)
                            repo.persistUpload(message.messageId, source)
                        }
                        att.optJSONObject("source")?.let { ref.put("source", it) }
                        refs.put(ref.put("id", id))
                    }
                    val command = JSONObject().put("type", "message.dispatch").put("commandId", source.getString("commandId"))
                        .put("threadId", message.threadId).put("messageId", message.messageId).put("text", message.text)
                        .put("attachments", refs)
                    val mode = source.optString("dispatchMode", "auto")
                    command.put("dispatchMode", JSONObject().put("type", if (mode == "queue") "queue_after_active" else "start_immediately"))
                    if (mode in setOf("auto", "restart", "steer")) command.put("deliveryIntent", mode)
                    for (field in listOf("modelSelection", "context", "consumedDraft", "freshContext")) {
                        if (!source.isNull(field)) command.put(field, source.get(field))
                    }
                    val result = call("orchestration.dispatchCommand", command)
                    check(result.getLong("sequence") >= 0)
                    repo.removeOutboxMessage(message.messageId)
                    refresh()
                } catch (e: CancellationException) { throw e }
                catch (_: Exception) { blocked.add(message.threadId) }
            }
            if ((retry || blocked.isNotEmpty()) && retries < 6) {
                val delayMs = 1_000L shl retries++
                if (withTimeoutOrNull(delayMs) { wake.receive() } == null) continue
            } else {
                wake.receive()
            }
            retries = 0
        }
    }

    private suspend fun upload(ref: JSONObject, record: StoredAttachmentRecord): String {
        val file = PathSecurity.requireContainedRegularFile(repo.activeAttachmentsDir(), File(record.stagedPath))
        check(file.length() == record.sizeBytes && record.sizeBytes == ref.getLong("sizeBytes"))
        check(PathSecurity.sha256Hex(file) == record.sha256)
        val issued = call("attachments.createUploadUrl", ref)
        val relative = issued.getString("relativeUrl")
        require(relative.matches(Regex("/api/attachments/upload/[A-Za-z0-9._~-]+")))
        val request = Request.Builder().url(connection.origin().trimEnd('/') + relative)
            .post(file.asRequestBody(ref.getString("mimeType").toMediaType())).build()
        mobileHttp.fetch(request)
        return issued.getString("attachmentId").also { check(it.isNotBlank()) }
    }
}

package dev.canicode.mobile.migration

import android.net.Uri
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.nio.charset.StandardCharsets

data class MigratedDraft(
    val draftKey: String,
    val payloadJson: String,
    val syncUpdatedAtMs: Long?,
    val referencedAttachments: List<String>,
)

data class MigratedDraftMeta(
    val stickyModelJson: String?,
    val modelOptionMemoryJson: String?,
    val cloudAccountId: String?,
    val signedOutDraftsJson: String?,
)

data class MigratedTombstone(
    val draftKey: String,
    val kind: String,
    val environmentId: String,
    val threadId: String,
    val deletedAtMs: Long,
    val payloadJson: String,
)

data class MigratedOutboxMessage(
    val messageId: String,
    val environmentId: String,
    val threadId: String,
    val schemaVersion: Int,
    val createdAt: String,
    val payloadJson: String,
    val referencedAttachments: List<String>,
)

data class MigratedIncomingShare(
    val shareId: String,
    val createdAt: String,
    val payloadJson: String,
    val referencedAttachments: List<String>,
)

data class StagedAttachment(
    val fileName: String,
    val stagedPath: String,
    val sizeBytes: Long,
    val sha256: String,
)

data class ExpoFileImportResult(
    val hadAnyLegacyFiles: Boolean,
    val drafts: List<MigratedDraft>,
    val draftMeta: MigratedDraftMeta?,
    val tombstones: List<MigratedTombstone>,
    val outboxMessages: List<MigratedOutboxMessage>,
    val incomingShares: List<MigratedIncomingShare>,
    val stagedAttachments: List<StagedAttachment>,
)

/**
 * Imports Expo file-backed artifacts:
 * - `composer-drafts/drafts.json`
 * - `composer-drafts/pending-tombstones-v1.json`
 * - `thread-outbox/<id>.json` (schemaVersion 1..4)
 * - `incoming-shares/<id>.json` (schemaVersion 1)
 * - `t3-composer-attachments/`
 *
 * Enforces strict path containment, rejects symlinks and path escapes, preserves tombstones
 * without resurrection, and stages all attachments into a generation-isolated directory.
 */
object ExpoFileImporters {
    const val COMPOSER_DRAFTS_DIR = "composer-drafts"
    const val DRAFTS_FILE = "drafts.json"
    const val PENDING_TOMBSTONES_FILE = "pending-tombstones-v1.json"
    const val THREAD_OUTBOX_DIR = "thread-outbox"
    const val INCOMING_SHARES_DIR = "incoming-shares"
    const val COMPOSER_ATTACHMENTS_DIR = "t3-composer-attachments"

    private val SUPPORTED_OUTBOX_VERSIONS = setOf(1, 2, 3, 4)

    fun hasAnyLegacyFiles(filesDir: File): Boolean =
        listOf(COMPOSER_DRAFTS_DIR, THREAD_OUTBOX_DIR, INCOMING_SHARES_DIR, COMPOSER_ATTACHMENTS_DIR)
            .any { name ->
                val dir = File(filesDir, name)
                dir.exists() && PathSecurity.children(PathSecurity.requireContainedDirectory(filesDir, dir)).isNotEmpty()
            }

    fun importAndStage(
        filesDir: File,
        cacheDir: File?,
        generationAttachmentsDir: File,
    ): ExpoFileImportResult {
        PathSecurity.requireContainedDirectory(requireNotNull(generationAttachmentsDir.parentFile), generationAttachmentsDir)
        if (!generationAttachmentsDir.mkdirs()) {
            throw MigrationException(MigrationErrorCode.COMMIT_FAILED, "Could not create staged attachments directory")
        }

        val stagedByName = LinkedHashMap<String, StagedAttachment>()
        var hadAny = false

        // 1. Stage all existing files from t3-composer-attachments/
        val attachmentsSourceDir = File(filesDir, COMPOSER_ATTACHMENTS_DIR)
        if (attachmentsSourceDir.exists()) {
            val safeDir = PathSecurity.requireContainedDirectory(filesDir, attachmentsSourceDir)
            if (!safeDir.isDirectory) {
                throw MigrationException(MigrationErrorCode.PATH_ESCAPE_REJECTED, "t3-composer-attachments is not a directory")
            }
            val entries = PathSecurity.children(safeDir)
            for (entry in entries) {
                hadAny = true
                val safeName = PathSecurity.requireValidFlatFileName(entry.name)
                val verifiedFile = PathSecurity.requireContainedRegularFile(safeDir, entry)
                stagedByName[safeName] = stageSingleAttachment(safeName, verifiedFile, generationAttachmentsDir)
            }
        }

        // Helper that validates an attachments JSONArray and rewrites owned fileUris to staged paths.
        fun processAttachmentsArray(
            attachments: JSONArray,
            allowShareCache: Boolean,
        ): Pair<JSONArray, List<String>> {
            val rewritten = JSONArray()
            val refs = mutableListOf<String>()
            for (i in 0 until attachments.length()) {
                val att = attachments.optJSONObject(i)
                    ?: throw MigrationException(MigrationErrorCode.ATTACHMENT_MISSING_OR_CORRUPT, "Invalid attachment entry")
                val copy = JSONObject(att.toString())
                val rawFileUri = copy.optString("fileUri", "").takeIf { !copy.isNull("fileUri") && it.isNotBlank() }
                if (rawFileUri != null) {
                    val resolved = PathSecurity.resolveOwnedAttachmentUri(
                        uriString = rawFileUri,
                        filesDir = filesDir,
                        cacheDir = cacheDir,
                        allowShareCache = allowShareCache,
                    )
                    val staged = stagedByName.getOrPut(resolved.fileName) {
                        stageSingleAttachment(resolved.fileName, resolved.sourceFile, generationAttachmentsDir)
                    }
                    if ((!copy.isNull("sizeBytes") && copy.optLong("sizeBytes", -1) != staged.sizeBytes) ||
                        (resolved.fromShareCache && PathSecurity.sha256Hex(resolved.sourceFile) != staged.sha256)
                    ) {
                        throw MigrationException(MigrationErrorCode.ATTACHMENT_MISSING_OR_CORRUPT, "Attachment metadata mismatch")
                    }
                    val stagedUri = Uri.fromFile(File(staged.stagedPath)).toString()
                    copy.put("fileUri", stagedUri)
                    if (!copy.isNull("previewUri") && copy.optString("previewUri", "") == rawFileUri) {
                        copy.put("previewUri", stagedUri)
                    }
                    refs.add(staged.fileName)
                } else if (!copy.isNull("dataUrl")) {
                    val url = copy.getString("dataUrl")
                    val mime = copy.getString("mimeType")
                    val prefix = "data:$mime;base64,"
                    if (!url.startsWith(prefix) || !mime.startsWith("image/")) {
                        throw MigrationException(MigrationErrorCode.ATTACHMENT_MISSING_OR_CORRUPT, "Invalid inline image")
                    }
                    val bytes = android.util.Base64.decode(url.substring(prefix.length), android.util.Base64.DEFAULT)
                    if (bytes.size.toLong() != copy.optLong("sizeBytes", -1)) {
                        throw MigrationException(MigrationErrorCode.ATTACHMENT_MISSING_OR_CORRUPT, "Inline image size mismatch")
                    }
                    val target = File.createTempFile("inline-", ".image", generationAttachmentsDir)
                    FileOutputStream(target).use { it.write(bytes); it.fd.sync() }
                    stagedByName[target.name] = StagedAttachment(target.name, target.canonicalPath, target.length(), PathSecurity.sha256Hex(target))
                    copy.remove("dataUrl")
                    val uri = Uri.fromFile(target).toString()
                    copy.put("fileUri", uri).put("previewUri", uri)
                    refs.add(target.name)
                } else if (copy.optString("uploadedAttachmentId").isBlank() || copy.optString("uploadEnvironmentId").isBlank()) {
                    throw MigrationException(MigrationErrorCode.ATTACHMENT_MISSING_OR_CORRUPT, "Missing attachment source")
                }
                rewritten.put(copy)
            }
            return rewritten to refs
        }

        // 2. Import pending tombstones first so drafts shadowed by tombstones are never resurrected.
        val tombstones = mutableListOf<MigratedTombstone>()
        val tombstoneBySyncedKey = mutableMapOf<Pair<String, String>, MigratedTombstone>()
        val draftsDir = File(filesDir, COMPOSER_DRAFTS_DIR)
        if (draftsDir.exists()) PathSecurity.children(PathSecurity.requireContainedDirectory(filesDir, draftsDir))
        val tombstonesFile = File(draftsDir, PENDING_TOMBSTONES_FILE)
        if (tombstonesFile.exists()) {
            hadAny = true
            val safeDraftsDir = PathSecurity.requireContainedDirectory(filesDir, draftsDir)
            val safeTombstonesFile = PathSecurity.requireContainedRegularFile(safeDraftsDir, tombstonesFile)
            val raw = safeTombstonesFile.readText(StandardCharsets.UTF_8)
            val arr = try {
                JSONArray(raw)
            } catch (_: JSONException) {
                throw MigrationException(MigrationErrorCode.TOMBSTONES_INVALID, "Malformed pending-tombstones-v1.json")
            }
            for (i in 0 until arr.length()) {
                val rec = arr.optJSONObject(i)
                    ?: throw MigrationException(MigrationErrorCode.TOMBSTONES_INVALID, "Invalid tombstone record")
                val draftKey = rec.optString("draftKey", "").trim()
                val kind = rec.optString("kind", "").trim()
                val envId = rec.optString("environmentId", "").trim()
                val threadId = rec.optString("threadId", "").trim()
                if (draftKey.isEmpty() || kind !in setOf("thread", "new") || envId.isEmpty() || threadId.isEmpty() || rec.isNull("deletedAtMs")) {
                    throw MigrationException(MigrationErrorCode.TOMBSTONES_INVALID, "Incomplete tombstone record")
                }
                val deletedAtMs = rec.optLong("deletedAtMs", -1L)
                if (deletedAtMs < 0L) {
                    throw MigrationException(MigrationErrorCode.TOMBSTONES_INVALID, "Invalid tombstone deletedAtMs")
                }
                val tombstone = MigratedTombstone(
                    draftKey = draftKey,
                    kind = kind,
                    environmentId = envId,
                    threadId = threadId,
                    deletedAtMs = deletedAtMs,
                    payloadJson = rec.toString(),
                )
                tombstones.add(tombstone)
                val existing = tombstoneBySyncedKey[envId to draftKey]
                if (existing == null || deletedAtMs > existing.deletedAtMs) {
                    tombstoneBySyncedKey[envId to draftKey] = tombstone
                }
            }
        }

        // 3. Import composer-drafts/drafts.json
        val drafts = mutableListOf<MigratedDraft>()
        var draftMeta: MigratedDraftMeta? = null
        val draftsFile = File(draftsDir, DRAFTS_FILE)
        if (draftsFile.exists()) {
            hadAny = true
            val safeDraftsDir = PathSecurity.requireContainedDirectory(filesDir, draftsDir)
            val safeDraftsFile = PathSecurity.requireContainedRegularFile(safeDraftsDir, draftsFile)
            val raw = safeDraftsFile.readText(StandardCharsets.UTF_8)
            val doc = try {
                JSONObject(raw)
            } catch (_: JSONException) {
                throw MigrationException(MigrationErrorCode.DRAFTS_INVALID, "Malformed drafts.json")
            }
            if (doc.optInt("schemaVersion", -1) != 1) {
                throw MigrationException(MigrationErrorCode.DRAFTS_INVALID, "Unsupported drafts.json schemaVersion")
            }
            val draftsObj = doc.optJSONObject("drafts")
                ?: throw MigrationException(MigrationErrorCode.DRAFTS_INVALID, "Missing drafts map in drafts.json")

            val keys = draftsObj.keys()
            while (keys.hasNext()) {
                val mobileKey = keys.next()
                val draft = draftsObj.optJSONObject(mobileKey)
                    ?: throw MigrationException(MigrationErrorCode.DRAFTS_INVALID, "Invalid draft entry")
                if (!draft.has("text") || draft.isNull("text")) {
                    throw MigrationException(MigrationErrorCode.DRAFTS_INVALID, "Draft missing text field")
                }
                val syncUpdatedAtMs = if (draft.has("syncUpdatedAtMs") && !draft.isNull("syncUpdatedAtMs")) {
                    draft.optLong("syncUpdatedAtMs", 0L)
                } else {
                    null
                }
                val syncedKey = mobileDraftKeyToSyncedKey(mobileKey)
                val env = if (syncedKey.startsWith("new:")) {
                    draft.optJSONObject("project")?.optString("environmentId").orEmpty()
                } else syncedKey.removePrefix("thread:").substringBefore(':')
                val matchingTombstone = tombstoneBySyncedKey[env to syncedKey] ?: tombstoneBySyncedKey[env to mobileKey]
                if (matchingTombstone != null && matchingTombstone.deletedAtMs >= (syncUpdatedAtMs ?: 0L)) {
                    // Never resurrect a draft suppressed by a newer or equal pending tombstone.
                    continue
                }
                val copy = JSONObject(draft.toString())
                val attachments = copy.optJSONArray("attachments") ?: JSONArray()
                val (rewrittenAtts, refs) = processAttachmentsArray(attachments, allowShareCache = false)
                copy.put("attachments", rewrittenAtts)
                drafts.add(
                    MigratedDraft(
                        draftKey = mobileKey,
                        payloadJson = copy.toString(),
                        syncUpdatedAtMs = syncUpdatedAtMs,
                        referencedAttachments = refs,
                    ),
                )
            }

            // Also validate/rewrite any signedOutDrafts attachments if present.
            val signedOutJson = doc.optJSONObject("signedOutDrafts")?.let { signedOut ->
                val rewrittenSignedOut = JSONObject()
                val accountKeys = signedOut.keys()
                while (accountKeys.hasNext()) {
                    val acct = accountKeys.next()
                    val entry = signedOut.optJSONObject(acct)
                        ?: throw MigrationException(MigrationErrorCode.DRAFTS_INVALID, "Invalid signedOutDrafts entry")
                    val entryCopy = JSONObject(entry.toString())
                    entryCopy.optJSONObject("drafts")?.let { acctDrafts ->
                        val dKeys = acctDrafts.keys()
                        while (dKeys.hasNext()) {
                            val dk = dKeys.next()
                            val dObj = acctDrafts.optJSONObject(dk) ?: continue
                            val (rAtts, _) = processAttachmentsArray(
                                dObj.optJSONArray("attachments") ?: JSONArray(),
                                allowShareCache = false,
                            )
                            dObj.put("attachments", rAtts)
                        }
                    }
                    entryCopy.optJSONArray("queuedMessages")?.let { qMsgs ->
                        for (j in 0 until qMsgs.length()) {
                            val qObj = qMsgs.optJSONObject(j) ?: continue
                            val (rAtts, _) = processAttachmentsArray(
                                qObj.optJSONArray("attachments") ?: JSONArray(),
                                allowShareCache = false,
                            )
                            qObj.put("attachments", rAtts)
                        }
                    }
                    rewrittenSignedOut.put(acct, entryCopy)
                }
                rewrittenSignedOut.toString()
            }

            draftMeta = MigratedDraftMeta(
                stickyModelJson = doc.optJSONObject("stickyModelSelection")?.toString(),
                modelOptionMemoryJson = doc.optJSONObject("modelOptionMemory")?.toString(),
                cloudAccountId = doc.optString("cloudAccountId", "").takeIf { !doc.isNull("cloudAccountId") && it.isNotBlank() },
                signedOutDraftsJson = signedOutJson,
            )
        }

        // 4. Import thread-outbox/<id>.json (v1-v4)
        val outboxMessages = mutableListOf<MigratedOutboxMessage>()
        val outboxDir = File(filesDir, THREAD_OUTBOX_DIR)
        if (outboxDir.exists()) {
            val safeOutboxDir = PathSecurity.requireContainedDirectory(filesDir, outboxDir)
            val files = PathSecurity.children(safeOutboxDir)
            for (file in files) {
                if (!file.name.endsWith(".json")) continue
                hadAny = true
                PathSecurity.requireValidFlatFileName(file.name)
                val safeFile = PathSecurity.requireContainedRegularFile(safeOutboxDir, file)
                val obj = try {
                    JSONObject(safeFile.readText(StandardCharsets.UTF_8))
                } catch (_: JSONException) {
                    throw MigrationException(MigrationErrorCode.OUTBOX_INVALID, "Malformed thread-outbox JSON")
                }
                val version = obj.optInt("schemaVersion", -1)
                if (version !in SUPPORTED_OUTBOX_VERSIONS) {
                    throw MigrationException(MigrationErrorCode.OUTBOX_INVALID, "Unsupported thread-outbox schemaVersion")
                }
                val envId = obj.optString("environmentId", "").trim()
                val threadId = obj.optString("threadId", "").trim()
                val messageId = obj.optString("messageId", "").trim()
                val commandId = obj.optString("commandId", "").trim()
                val createdAt = obj.optString("createdAt", "").trim()
                if (envId.isEmpty() || threadId.isEmpty() || messageId.isEmpty() || commandId.isEmpty() || createdAt.isEmpty() || !obj.has("text")) {
                    throw MigrationException(MigrationErrorCode.OUTBOX_INVALID, "Incomplete thread-outbox record")
                }
                val attachments = obj.optJSONArray("attachments")
                    ?: throw MigrationException(MigrationErrorCode.OUTBOX_INVALID, "Missing attachments array in thread-outbox")
                val (rewrittenAtts, refs) = processAttachmentsArray(attachments, allowShareCache = false)
                obj.put("attachments", rewrittenAtts)
                outboxMessages.add(
                    MigratedOutboxMessage(
                        messageId = messageId,
                        environmentId = envId,
                        threadId = threadId,
                        schemaVersion = version,
                        createdAt = createdAt,
                        payloadJson = obj.toString(),
                        referencedAttachments = refs,
                    ),
                )
            }
        }

        // 5. Import incoming-shares/<id>.json
        val incomingShares = mutableListOf<MigratedIncomingShare>()
        val incomingDir = File(filesDir, INCOMING_SHARES_DIR)
        if (incomingDir.exists()) {
            val safeIncomingDir = PathSecurity.requireContainedDirectory(filesDir, incomingDir)
            val names = PathSecurity.children(safeIncomingDir).mapTo(linkedSetOf()) { it.name.removeSuffix(".bak") }
            for (name in names) {
                if (!name.endsWith(".json")) continue
                hadAny = true
                PathSecurity.requireValidFlatFileName(name)
                val obj = readShare(safeIncomingDir, name) ?: readShare(safeIncomingDir, "$name.bak")
                    ?: throw MigrationException(MigrationErrorCode.INCOMING_SHARES_INVALID, "Invalid incoming share and backup")
                val shareId = obj.getString("id")
                val createdAt = obj.getString("createdAt")
                val attachments = obj.getJSONArray("attachments")
                val (rewrittenAtts, refs) = processAttachmentsArray(attachments, allowShareCache = true)
                obj.put("attachments", rewrittenAtts)
                incomingShares.add(
                    MigratedIncomingShare(
                        shareId = shareId,
                        createdAt = createdAt,
                        payloadJson = obj.toString(),
                        referencedAttachments = refs,
                    ),
                )
            }
        }

        return ExpoFileImportResult(
            hadAnyLegacyFiles = hadAny,
            drafts = drafts,
            draftMeta = draftMeta,
            tombstones = tombstones,
            outboxMessages = outboxMessages,
            incomingShares = incomingShares,
            stagedAttachments = stagedByName.values.toList(),
        )
    }

    private fun stageSingleAttachment(
        safeName: String,
        sourceFile: File,
        generationAttachmentsDir: File,
    ): StagedAttachment {
        val target = File(generationAttachmentsDir, safeName)
        sourceFile.inputStream().use { input ->
            FileOutputStream(target).use { output ->
                input.copyTo(output)
                output.flush()
                output.fd.sync()
            }
        }
        val expectedSize = sourceFile.length()
        val stagedSize = target.length()
        if (expectedSize != stagedSize) {
            throw MigrationException(MigrationErrorCode.ATTACHMENT_MISSING_OR_CORRUPT, "Staged attachment size mismatch")
        }
        val sha256 = PathSecurity.sha256Hex(target)
        return StagedAttachment(
            fileName = safeName,
            stagedPath = target.canonicalPath,
            sizeBytes = stagedSize,
            sha256 = sha256,
        )
    }

    internal fun mobileDraftKeyToSyncedKey(mobileKey: String): String = when {
        mobileKey.startsWith("new-task:") -> "new:${mobileKey.removePrefix("new-task:")}"
        mobileKey.startsWith("thread:") || mobileKey.startsWith("new:") -> mobileKey
        else -> "thread:$mobileKey"
    }

    private fun readShare(dir: File, name: String): JSONObject? {
        val file = File(dir, name)
        if (!file.exists()) return null
        val verified = PathSecurity.requireContainedRegularFile(dir, file)
        return try {
            JSONObject(verified.readText()).takeIf {
                it.optInt("schemaVersion") == 1 && it.optString("id").isNotBlank() &&
                    it.optString("createdAt").isNotBlank() && it.has("text") && it.optJSONArray("attachments") != null
            }
        } catch (_: JSONException) {
            null
        } catch (_: java.io.IOException) {
            null
        }
    }
}

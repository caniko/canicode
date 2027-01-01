package dev.canicode.mobile.data

import android.content.ContentResolver
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.OpenableColumns
import dev.canicode.mobile.migration.PathSecurity
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import java.util.UUID

internal fun uploadMimeType(raw: String): String =
    raw.substringBefore(';').trim().lowercase().ifEmpty { "application/octet-stream" }

internal fun isUploadImage(mimeType: String, sizeBytes: Long): Boolean =
    sizeBytes in 1..(10L * 1024 * 1024) && when (mimeType) {
        "image/gif", "image/jpeg", "image/png", "image/webp" -> true
        else -> false
    }

data class CapturedIncomingShare(
    val shareId: String,
    val text: String,
    val attachments: List<StoredAttachmentRecord>,
    val warnings: List<String>,
)

/**
 * Handles Android `ACTION_SEND` and `ACTION_SEND_MULTIPLE` intents safely:
 * copies shared streams into generation-owned attachment storage with strict filename sanitization
 * and byte limits, then persists an `incoming_shares` draft record.
 */
object IncomingShareHandler {
    private const val MAX_SINGLE_FILE_BYTES = 50L * 1024L * 1024L
    private const val MAX_ATTACHMENTS_PER_SHARE = 16

    fun isShareIntent(intent: Intent?): Boolean {
        val action = intent?.action ?: return false
        return action == Intent.ACTION_SEND || action == Intent.ACTION_SEND_MULTIPLE
    }

    fun captureIntent(
        intent: Intent,
        contentResolver: ContentResolver,
        repository: AppRepository,
    ): CapturedIncomingShare? {
        if (!isShareIntent(intent)) return null

        val subject = intent.getStringExtra(Intent.EXTRA_SUBJECT)?.trim().orEmpty()
        val body = intent.getStringExtra(Intent.EXTRA_TEXT)?.trim().orEmpty()
        val combinedText = listOf(subject, body).filter { it.isNotEmpty() }.joinToString("\n\n")

        val uris: List<Uri> = when (intent.action) {
            Intent.ACTION_SEND -> listOfNotNull(extractSingleStreamUri(intent))
            Intent.ACTION_SEND_MULTIPLE -> extractMultipleStreamUris(intent)
            else -> emptyList()
        }

        if (combinedText.isEmpty() && uris.isEmpty()) return null

        val shareId = UUID.randomUUID().toString()
        val createdAt = isoNowUtc()
        val attachmentsDir = repository.activeAttachmentsDir()
        val savedAttachments = mutableListOf<StoredAttachmentRecord>()
        val attachmentJsonArray = JSONArray()
        val warnings = mutableListOf<String>()

        for ((index, uri) in uris.withIndex()) {
            if (index >= MAX_ATTACHMENTS_PER_SHARE) {
                warnings.add("Additional shared files exceeded the $MAX_ATTACHMENTS_PER_SHARE attachment limit.")
                break
            }
            if (uri.scheme != ContentResolver.SCHEME_CONTENT) {
                warnings.add("Skipped non-content shared URI.")
                continue
            }
            val mimeType = uploadMimeType(contentResolver.getType(uri) ?: intent.type.orEmpty())
            val displayName = sanitizeFileName(queryDisplayName(contentResolver, uri) ?: "shared-$index")
            val storedName = "${UUID.randomUUID()}-$displayName"
            val destFile = File(attachmentsDir, storedName)
            val copiedBytes = copyStreamBounded(contentResolver, uri, destFile)
            if (copiedBytes == null || copiedBytes == 0L) {
                destFile.delete()
                warnings.add("Skipped $displayName (empty, unreadable or larger than 50 MiB).")
                continue
            }
            val sha256 = PathSecurity.sha256Hex(destFile)
            val storedRecord = StoredAttachmentRecord(
                fileName = storedName,
                stagedPath = destFile.canonicalPath,
                sizeBytes = copiedBytes,
                sha256 = sha256,
            )
            savedAttachments.add(storedRecord)
            val fileUri = Uri.fromFile(destFile).toString()
            val isImage = isUploadImage(mimeType, copiedBytes)
            val itemJson = JSONObject()
                .put("id", UUID.randomUUID().toString())
                .put("type", if (isImage) "image" else "file")
                .put("name", displayName)
                .put("mimeType", mimeType)
                .put("sizeBytes", copiedBytes)
                .put("fileUri", fileUri)
            if (isImage) {
                itemJson.put("previewUri", fileUri)
            }
            attachmentJsonArray.put(itemJson)
        }

        val payloadJson = JSONObject()
            .put("schemaVersion", 1)
            .put("id", shareId)
            .put("createdAt", createdAt)
            .put("text", combinedText)
            .put("attachments", attachmentJsonArray)
            .put("warnings", JSONArray(warnings))
            .toString()

        repository.saveIncomingShare(
            shareId = shareId,
            createdAt = createdAt,
            payloadJson = payloadJson,
            newAttachments = savedAttachments,
        )

        return CapturedIncomingShare(
            shareId = shareId,
            text = combinedText,
            attachments = savedAttachments,
            warnings = warnings,
        )
    }

    internal fun sanitizeFileName(raw: String): String {
        val base = raw.substringAfterLast('/').substringAfterLast('\\').trim()
        val cleaned = base.replace(Regex("[^a-zA-Z0-9._-]"), "_")
            .replace("..", "_")
            .trim('.')
        return cleaned.take(96).ifEmpty { "attachment" }
    }

    private fun extractSingleStreamUri(intent: Intent): Uri? =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
        } else {
            @Suppress("DEPRECATION")
            intent.getParcelableExtra(Intent.EXTRA_STREAM)
        }

    private fun extractMultipleStreamUris(intent: Intent): List<Uri> =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java).orEmpty()
        } else {
            @Suppress("DEPRECATION")
            intent.getParcelableArrayListExtra<Uri>(Intent.EXTRA_STREAM).orEmpty()
        }

    private fun queryDisplayName(resolver: ContentResolver, uri: Uri): String? =
        try {
            resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
                if (c.moveToFirst()) c.getString(0) else null
            }
        } catch (_: Exception) {
            null
        }

    private fun copyStreamBounded(resolver: ContentResolver, uri: Uri, dest: File): Long? =
        try {
            resolver.openInputStream(uri)?.use { input ->
                var total = 0L
                val buf = ByteArray(16 * 1024)
                FileOutputStream(dest).use { out ->
                    while (true) {
                        val n = input.read(buf)
                        if (n <= 0) break
                        total += n
                        if (total > MAX_SINGLE_FILE_BYTES) return null
                        out.write(buf, 0, n)
                    }
                    out.flush()
                    out.fd.sync()
                }
                total
            }
        } catch (_: Exception) {
            null
        }

    private fun isoNowUtc(): String {
        val fmt = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US)
        fmt.timeZone = TimeZone.getTimeZone("UTC")
        return fmt.format(Date())
    }
}

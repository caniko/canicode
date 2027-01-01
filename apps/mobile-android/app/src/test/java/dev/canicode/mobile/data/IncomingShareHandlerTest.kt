package dev.canicode.mobile.data

import android.content.Intent
import android.net.Uri
import dev.canicode.mobile.migration.ExpoMigrationCoordinator
import dev.canicode.mobile.migration.ExpoKeyStoreLookup
import dev.canicode.mobile.migration.ExpoSecureStoreReader
import dev.canicode.mobile.migration.InMemorySecretBox
import dev.canicode.mobile.migration.MigrationStore
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.io.File
import java.nio.file.Files

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], manifest = Config.NONE)
class IncomingShareHandlerTest {
    private fun withRepository(test: (AppRepository) -> Unit) {
        val app = RuntimeEnvironment.getApplication()
        val root = Files.createTempDirectory("canicode-share-").toFile()
        val filesDir = File(root, "files").apply { mkdirs() }
        val store = MigrationStore(File(filesDir, MigrationStore.NATIVE_ROOT_DIR_NAME))
        val box = InMemorySecretBox()
        val prefs = app.getSharedPreferences("SecureStore_share_${System.nanoTime()}", 0)
        val coord = ExpoMigrationCoordinator(
            filesDir,
            null,
            ExpoSecureStoreReader(prefs, object : ExpoKeyStoreLookup {
                override fun getSecretKeyEntry(alias: String) = null
                override fun getPrivateKeyEntry(alias: String) = null
            }),
            store,
            box,
        )
        coord.runIfNeeded()
        try {
            test(AppRepository(store, box))
        } finally {
            store.close()
            root.deleteRecursively()
        }
    }

    @Test
    fun capturesActionSendTextAndSanitizesUnsafeFilenames() = withRepository { repo ->
        val app = RuntimeEnvironment.getApplication()
        val intent = Intent(Intent.ACTION_SEND).apply {
            type = "text/plain"
            putExtra(Intent.EXTRA_SUBJECT, "Bug report")
            putExtra(Intent.EXTRA_TEXT, "See failing stack trace")
        }
        val captured = IncomingShareHandler.captureIntent(intent, app.contentResolver, repo)
        assertNotNull(captured)
        assertTrue(captured!!.text.contains("Bug report"))
        assertEquals(1, repo.listIncomingShares().size)

        val sanitized = IncomingShareHandler.sanitizeFileName("../../etc/passwd\u0000.png")
        assertFalse(sanitized.contains(".."))
        assertFalse(sanitized.contains('/'))
        assertFalse(sanitized.contains('\u0000'))
    }

    @Test
    fun onlyUploadableImagesGetImageRefsAndPreviews() = withRepository { repo ->
        val resolver = RuntimeEnvironment.getApplication().contentResolver
        val types = mapOf(
            "image/heic" to "file", "image/svg+xml" to "file",
            "image/png" to "image", "image/jpeg" to "image", "image/webp" to "image", "image/gif" to "image",
        )
        for ((mime, kind) in types) {
            val uri = Uri.parse("content://share/${mime.substringAfter('/')}")
            shadowOf(resolver).registerInputStream(uri, byteArrayOf(1, 2, 3).inputStream())
            val intent = Intent(Intent.ACTION_SEND).apply {
                type = "$mime; charset=binary"
                putExtra(Intent.EXTRA_STREAM, uri)
            }
            val captured = requireNotNull(IncomingShareHandler.captureIntent(intent, resolver, repo))
            val saved = repo.listIncomingShares().single { it.shareId == captured.shareId }
            val item = JSONObject(saved.payloadJson).getJSONArray("attachments").getJSONObject(0)
            assertEquals(mime, item.getString("mimeType"))
            assertEquals(kind, item.getString("type"))
            assertEquals(kind == "image", item.has("previewUri"))
        }
        assertTrue(isUploadImage("image/png", 10_485_760))
        assertFalse(isUploadImage("image/png", 10_485_761))
    }
}

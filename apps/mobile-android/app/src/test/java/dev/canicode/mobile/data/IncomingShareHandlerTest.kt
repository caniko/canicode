package dev.canicode.mobile.data

import android.content.Intent
import dev.canicode.mobile.migration.ExpoMigrationCoordinator
import dev.canicode.mobile.migration.ExpoKeyStoreLookup
import dev.canicode.mobile.migration.ExpoSecureStoreReader
import dev.canicode.mobile.migration.InMemorySecretBox
import dev.canicode.mobile.migration.MigrationStore
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.io.File
import java.nio.file.Files

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], manifest = Config.NONE)
class IncomingShareHandlerTest {
    @Test
    fun capturesActionSendTextAndSanitizesUnsafeFilenames() {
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
        val repo = AppRepository(store, box)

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

        store.close()
        root.deleteRecursively()
    }
}

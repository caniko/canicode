package dev.canicode.mobile.migration

import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.net.Uri
import android.util.Base64
import dev.canicode.mobile.data.AppRepository
import org.json.JSONArray
import org.json.JSONObject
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
import java.math.BigInteger
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.SecureRandom
import java.security.interfaces.ECPrivateKey
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], manifest = Config.NONE)
class ExpoMigrationIntegrationTest {
    private val context = RuntimeEnvironment.getApplication()
    private val random = SecureRandom()
    private val b64Url = Base64.URL_SAFE or Base64.NO_PADDING or Base64.NO_WRAP

    private fun tempRoot(name: String): File =
        Files.createTempDirectory("canicode-mig-$name-").toFile()

    private fun generateAesKey(): SecretKey =
        KeyGenerator.getInstance("AES").apply { init(256, random) }.generateKey()

    private fun sealExpoAes(plaintext: String, key: SecretKey): String {
        val iv = ByteArray(12).also(random::nextBytes)
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.ENCRYPT_MODE, key, GCMParameterSpec(128, iv))
        val ct = c.doFinal(plaintext.toByteArray(StandardCharsets.UTF_8))
        return JSONObject()
            .put("ct", Base64.encodeToString(ct, Base64.NO_WRAP))
            .put("iv", Base64.encodeToString(iv, Base64.NO_WRAP))
            .put("tlen", 128)
            .put("scheme", "aes")
            .put("keystoreAlias", "key_v1")
            .put("usesKeystoreSuffix", true)
            .put("requireAuthentication", false)
            .toString()
    }

    private fun generateDpopJwk(): Pair<String, String> {
        val kpg = KeyPairGenerator.getInstance("EC")
        kpg.initialize(ECGenParameterSpec("secp256r1"))
        val kp = kpg.generateKeyPair()
        val pub = kp.public as ECPublicKey
        val priv = kp.private as ECPrivateKey
        fun pad32(v: BigInteger): ByteArray {
            val raw = v.toByteArray()
            return when {
                raw.size == 32 -> raw
                raw.size > 32 -> raw.copyOfRange(raw.size - 32, raw.size)
                else -> ByteArray(32 - raw.size) + raw
            }
        }
        val x = Base64.encodeToString(pad32(pub.w.affineX), b64Url)
        val y = Base64.encodeToString(pad32(pub.w.affineY), b64Url)
        val d = Base64.encodeToString(pad32(priv.s), b64Url)
        val raw = JSONObject().put("kty", "EC").put("crv", "P-256").put("x", x).put("y", y).put("d", d).toString()
        val tp = DpopKeyMaterial.computeThumbprint(x, y)
        return raw to tp
    }

    private fun createExpoWalDatabase(filesDir: File) {
        val sqliteDir = File(filesDir, "SQLite").apply { mkdirs() }
        val dbFile = File(sqliteDir, "t3code-client.db")
        val db = SQLiteDatabase.openOrCreateDatabase(dbFile, null)
        db.use { conn ->
            conn.rawQuery("PRAGMA journal_mode = WAL", null).use { it.moveToFirst() }
            conn.rawQuery("PRAGMA wal_autocheckpoint = 0", null).use { it.moveToFirst() }
            conn.execSQL(
                """
                CREATE TABLE client_cache (
                    environment_id TEXT NOT NULL,
                    kind TEXT NOT NULL,
                    cache_key TEXT NOT NULL,
                    schema_version INTEGER NOT NULL,
                    payload TEXT NOT NULL,
                    updated_at INTEGER NOT NULL,
                    PRIMARY KEY (environment_id, kind, cache_key)
                ) WITHOUT ROWID
                """.trimIndent(),
            )
            conn.execSQL(
                """
                CREATE TABLE client_preferences (
                    singleton INTEGER PRIMARY KEY NOT NULL CHECK (singleton = 1),
                    payload TEXT NOT NULL,
                    updated_at INTEGER NOT NULL
                )
                """.trimIndent(),
            )
            // Checkpoint schema first so subsequent writes live strictly in -wal!
            conn.rawQuery("PRAGMA wal_checkpoint(TRUNCATE)", null).use { it.moveToFirst() }

            conn.execSQL(
                "INSERT INTO client_cache VALUES ('env-1', 'shell', 'snapshot', 1, '{\"snapshot\":{\"snapshotSequence\":42,\"projects\":[],\"threads\":[]}}', 1700000001)",
            )
            conn.execSQL(
                "INSERT INTO client_cache VALUES ('env-1', 'pull-request', 'large', 1, ?, 1700000002)",
                arrayOf("界".repeat(1024 * 1024)),
            )
            conn.execSQL(
                "INSERT INTO client_preferences VALUES (1, '{\"theme\":\"dark\"}', 1700000002)",
            )
            // Keep open on a second handle or copy before close? Wait: SQLite closes WAL on last connection close
            // unless we keep WAL frames uncheckpointed by copying while open or disabling auto-checkpoint!
            val walFile = File(sqliteDir, "t3code-client.db-wal")
            assertTrue("Expected WAL file to exist with uncommitted frames", walFile.exists() && walFile.length() > 0)
            // Snapshot exact .db and -wal while connection still holds WAL frames uncheckpointed!
            val dbBytes = dbFile.readBytes()
            val walBytes = walFile.readBytes()
            conn.close()
            // Restore exact pre-checkpoint .db + -wal state as would exist after an abrupt app upgrade/kill.
            dbFile.writeBytes(dbBytes)
            walFile.writeBytes(walBytes)
            File(sqliteDir, "t3code-client.db-shm").delete()
        }
    }

    @Test
    fun endToEndMigrationImportsWalDraftsTombstonesOutboxV1ToV4SharesAttachmentsAndRecoversInterruptedRun() {
        val root = tempRoot("e2e")
        val filesDir = File(root, "files").apply { mkdirs() }
        val cacheDir = File(root, "cache").apply { mkdirs() }
        val prefs = context.getSharedPreferences("SecureStore_e2e_${System.nanoTime()}", Context.MODE_PRIVATE)
        val expoKey = generateAesKey()
        val (dpopJwk, dpopThumbprint) = generateDpopJwk()

        val bearerSecret = "tok_secret_bearer_abc123"
        val dpopTokenSecret = "tok_secret_dpop_xyz789"
        val deviceId = "device-uuid-9988"

        val catalogJson = JSONObject()
            .put("schemaVersion", 1)
            .put(
                "targets",
                JSONArray()
                    .put(JSONObject().put("_tag", "BearerConnectionTarget").put("environmentId", "env-1").put("label", "Atlas").put("connectionId", "bearer:env-1"))
                    .put(JSONObject().put("_tag", "RelayConnectionTarget").put("environmentId", "env-2").put("label", "Relay")),
            )
            .put(
                "profiles",
                JSONArray().put(
                    JSONObject()
                        .put("_tag", "BearerConnectionProfile")
                        .put("connectionId", "bearer:env-1")
                        .put("environmentId", "env-1")
                        .put("label", "Atlas")
                        .put("httpBaseUrl", "http://192.168.1.50:3773")
                        .put("wsBaseUrl", "ws://192.168.1.50:3773"),
                ),
            )
            .put(
                "credentials",
                JSONArray().put(
                    JSONObject()
                        .put("connectionId", "bearer:env-1")
                        .put("credential", JSONObject().put("_tag", "BearerConnectionCredential").put("token", bearerSecret)),
                ),
            )
            .put(
                "remoteDpopTokens",
                JSONArray().put(
                    JSONObject()
                        .put("environmentId", "env-2")
                        .put("label", "Relay")
                        .put("endpoint", JSONObject().put("httpBaseUrl", "https://relay.example.org").put("wsBaseUrl", "wss://relay.example.org"))
                        .put("accessToken", dpopTokenSecret)
                        .put("expiresAtEpochMs", 2_000_000_000_000L)
                        .put("dpopThumbprint", dpopThumbprint),
                ),
            )
            .put("disabledEnvironmentIds", JSONArray())
            .toString()

        prefs.edit()
            .putString("key_v1-t3code.connection-catalog.v1", sealExpoAes(catalogJson, expoKey))
            .putString("key_v1-t3code.cloud.dpop-proof-key", sealExpoAes(dpopJwk, expoKey))
            .putString("t3code.agent-awareness.device-id", sealExpoAes(deviceId, expoKey))
            .commit()

        // SQLite DB with uncommitted WAL frames
        createExpoWalDatabase(filesDir)

        // Attachments
        val attDir = File(filesDir, "t3-composer-attachments").apply { mkdirs() }
        val imgFile = File(attDir, "11111111-1111-1111-1111-111111111111-photo.png").apply {
            writeBytes("PNG-FAKE-BYTES".toByteArray())
        }
        val docFile = File(attDir, "22222222-2222-2222-2222-222222222222-spec.txt").apply {
            writeBytes("SPEC-BODY".toByteArray())
        }

        // Composer drafts + pending tombstones (one draft shadowed by tombstone MUST NOT resurrect!)
        val draftsDir = File(filesDir, "composer-drafts").apply { mkdirs() }
        val activeDraftSecret = "PRIVATE-DRAFT-PROMPT-DO-NOT-LOG"
        val draftsDoc = JSONObject()
            .put("schemaVersion", 1)
            .put(
                "drafts",
                JSONObject()
                    .put(
                        "env-1:thread-active",
                        JSONObject()
                            .put("text", activeDraftSecret)
                            .put("syncUpdatedAtMs", 2000L)
                            .put(
                                "attachments",
                                JSONArray().put(
                                    JSONObject()
                                        .put("id", "att-1")
                                        .put("type", "image")
                                        .put("name", "photo.png")
                                        .put("mimeType", "image/png")
                                        .put("sizeBytes", imgFile.length())
                                        .put("fileUri", Uri.fromFile(imgFile).toString())
                                        .put("previewUri", Uri.fromFile(imgFile).toString()),
                                ),
                            ),
                    )
                    .put(
                        "env-1:thread-deleted",
                        JSONObject()
                            .put("text", "SHOULD NOT RESURRECT")
                            .put("syncUpdatedAtMs", 1500L)
                            .put("attachments", JSONArray()),
                    ),
            )
        draftsDoc.getJSONObject("drafts").put("new-task:moved", JSONObject()
            .put("text", "fixture").put("project", JSONObject().put("environmentId", "env-3")))
        File(draftsDir, "drafts.json").writeText(draftsDoc.toString())

        val tombstonesArr = JSONArray().put(
            JSONObject()
                .put("draftKey", "thread:env-1:thread-deleted")
                .put("kind", "thread")
                .put("environmentId", "env-1")
                .put("threadId", "thread-deleted")
                .put("updatedAtMs", 1800L)
                .put("deletedAtMs", 1800L)
                .put("deleteReason", "deleted"),
        )
        for (env in listOf("env-1", "env-2")) {
            tombstonesArr.put(JSONObject().put("draftKey", "new:moved").put("environmentId", env)
                .put("kind", "new").put("threadId", "moved").put("deletedAtMs", 2000))
        }
        File(draftsDir, "pending-tombstones-v1.json").writeText(tombstonesArr.toString())

        // Thread outbox v1, v2, v3, v4
        val outboxDir = File(filesDir, "thread-outbox").apply { mkdirs() }
        for (v in 1..4) {
            val atts = JSONArray()
            if (v == 4) {
                atts.put(
                    JSONObject()
                        .put("id", "att-doc")
                        .put("type", "file")
                        .put("name", "spec.txt")
                        .put("mimeType", "text/plain")
                        .put("sizeBytes", docFile.length())
                        .put("fileUri", Uri.fromFile(docFile).toString()),
                )
            }
            val msg = JSONObject()
                .put("schemaVersion", v)
                .put("environmentId", "env-1")
                .put("threadId", "thread-active")
                .put("messageId", "msg-v$v")
                .put("commandId", "cmd-v$v")
                .put("text", "queued-v$v")
                .put("attachments", atts)
                .put("createdAt", "2026-12-28T00:00:0${v}Z")
            File(outboxDir, "msg-v$v.json").writeText(msg.toString())
        }

        // Incoming share
        val sharesDir = File(filesDir, "incoming-shares").apply { mkdirs() }
        val shareJson = JSONObject()
            .put("schemaVersion", 1)
            .put("id", "share-1")
            .put("createdAt", "2026-12-28T01:00:00Z")
            .put("text", "shared link")
            .put("attachments", JSONArray())
            .put("warnings", JSONArray())
        File(sharesDir, "share-1.json.bak").writeText(shareJson.toString())
        File(sharesDir, "share-2.json").writeText("{")
        File(sharesDir, "share-2.json.bak").writeText(shareJson.put("id", "share-2").toString())

        val store = MigrationStore(File(filesDir, MigrationStore.NATIVE_ROOT_DIR_NAME))
        val secretBox = InMemorySecretBox()
        val reader = ExpoSecureStoreReader(
            prefs = prefs,
            keyStore = object : ExpoKeyStoreLookup {
                override fun getSecretKeyEntry(alias: String) =
                    if (alias == "AES/GCM/NoPadding:key_v1:keystoreUnauthenticated") KeyStore.SecretKeyEntry(expoKey) else null
                override fun getPrivateKeyEntry(alias: String) = null
            },
        )
        val coordinator = ExpoMigrationCoordinator(filesDir, cacheDir, reader, store, secretBox)

        // Simulate interrupted import (crash right before commit!)
        val crashed = coordinator.runIfNeeded { _, _ ->
            throw RuntimeException("simulated power loss mid-commit")
        }
        assertTrue(crashed is MigrationState.Failed)
        assertEquals(null, store.readCommittedReceipt())

        // Next boot MUST recover interrupted generation 1 and commit cleanly on generation 2!
        val ready = coordinator.runIfNeeded() as MigrationState.Ready
        val receipt = ready.receipt
        assertEquals(2L, receipt.generation)
        assertEquals(1, receipt.recoveredInterruptedGenerations)
        assertEquals("expo_production_upgrade", receipt.source)
        assertEquals(CatalogSource.CATALOG_V1.wireValue, receipt.catalogSource)
        assertEquals(dpopThumbprint, receipt.dpopThumbprint)
        assertTrue(receipt.hasDpopKey)
        assertTrue(receipt.hasDeviceId)
        assertEquals(2, receipt.counts.environments)
        assertEquals(2, receipt.counts.routes)
        assertEquals(1, receipt.counts.remoteDpopTokens)
        assertEquals(2, receipt.counts.clientCacheRows)
        assertEquals(3145728L, store.readableDatabase().compileStatement(
            "SELECT length(CAST(payload AS BLOB)) FROM client_cache WHERE cache_key='large'",
        ).use { it.simpleQueryForLong() })
        assertEquals(1, receipt.counts.clientPreferencesRows)
        assertEquals(2, receipt.counts.composerDrafts)
        assertEquals(3, receipt.counts.pendingTombstones)
        assertEquals(4, receipt.counts.threadOutboxMessages)
        assertEquals(2, receipt.counts.incomingShares)
        assertEquals(2, receipt.counts.attachments)

        // Verify zero secrets in safe diagnostic JSON!
        val safeDiag = receipt.toSafeJson().toString()
        assertFalse(safeDiag.contains(bearerSecret))
        assertFalse(safeDiag.contains(dpopTokenSecret))
        assertFalse(safeDiag.contains(activeDraftSecret))
        assertTrue(safeDiag.contains(dpopThumbprint))

        // Verify repository reads active generation data cleanly & zero tombstone resurrection
        val repo = AppRepository(store, secretBox)
        assertEquals(dpopThumbprint, repo.dpopThumbprint())
        assertEquals(deviceId, repo.deviceId())
        assertEquals(listOf("env-1:thread-active", "new-task:moved"), repo.listDrafts().map { it.draftKey })
        assertEquals(setOf("env-1", "env-2"), repo.listTombstones().filter { it.draftKey == "new:moved" }
            .map { it.environmentId }.toSet())
        assertEquals(4, repo.listOutboxMessages().size)
        assertEquals(setOf("share-1", "share-2"), repo.listIncomingShares().map { it.shareId }.toSet())
        assertEquals(2, repo.listAttachments().size)
        assertTrue(repo.loadCachedShellSnapshots()["env-1"].orEmpty().contains("42"))
        val snapshot = """{"snapshotSequence":43,"projection":{"thread":{"id":"thread-active"}}}"""
        repo.saveCachedThreadSnapshot("env-1", "thread-active", snapshot)
        val reopened = AppRepository(store, secretBox)
        assertEquals(snapshot, reopened.loadCachedThreadSnapshot("env-1", "thread-active"))
        assertEquals(null, reopened.loadCachedThreadSnapshot("env-2", "thread-active"))
        assertEquals(null, reopened.loadCachedThreadSnapshot("env-1", "other"))
        val relay = repo.loadDialableRoutes("env-2").single()
        assertEquals("https://relay.example.org", relay.route.origin)
        assertEquals(dpopThumbprint, relay.proofKey?.thumbprint)
        assertFalse(relay.toString().contains(dpopTokenSecret))
        val routes = repo.loadDialableRoutes("env-1")
        assertEquals(1, routes.size)
        assertEquals(bearerSecret, routes.single().route.accessToken)

        // Subsequent launch is idempotent and stays on generation 2
        val again = coordinator.runIfNeeded() as MigrationState.Ready
        assertEquals(2L, again.receipt.generation)
        repo.appendIncomingShare("env-1:thread-active", repo.listIncomingShares().first())
        val edited = repo.listDrafts().first { it.draftKey == "env-1:thread-active" }
        assertTrue(edited.text.endsWith("shared link"))
        val published = reopened.pendingDrafts("env-1").single()
        assertEquals("thread:env-1:thread-active", published.getString("draftKey"))
        assertEquals(edited.text, published.getJSONObject("payload").getString("prompt"))
        assertEquals(0, published.getJSONObject("payload").getJSONArray("attachments").length())
        assertFalse(published.toString().contains("fileUri"))
        assertTrue(reopened.pendingDrafts("env-2").isEmpty())
        repo.enqueueDraft("env-1", "thread-active", edited.text)
        assertEquals(1, repo.listOutboxMessages("env-1", "thread-active").count { it.text == edited.text && it.attachmentCount == 1 })
        assertFalse(repo.listDrafts().any { it.draftKey == "env-1:thread-active" })
        assertTrue(reopened.pendingDrafts("env-1").isEmpty())
        val deletion = reopened.listTombstones().single { it.threadId == "thread-active" }
        assertTrue(deletion.deletedAtMs > published.getLong("updatedAtMs"))
        val moved = repo.listTombstones().first { it.draftKey == "new:moved" }
        repo.acknowledgeDeletion(moved)
        assertEquals(1, repo.listTombstones().count { it.draftKey == "new:moved" })

        store.close()
        root.deleteRecursively()
    }

    @Test
    fun recoveryUnlinksOrphansWithoutFollowingLinksAndRejectsLinkedCacheParents() {
        val root = tempRoot("links")
        val store = MigrationStore(File(root, "native"))
        store.readableDatabase()
        val original = File(root, "composer-drafts").apply { mkdirs() }
        val draft = File(original, "drafts.json").apply { writeText("{}") }
        val gen = File(store.generationsDir, "gen-1").apply { mkdirs() }
        Files.createSymbolicLink(File(gen, "attachments").toPath(), original.toPath())
        Files.createSymbolicLink(File(store.generationsDir, "gen-2").toPath(), original.toPath())
        store.recoverInterruptedGenerations()
        assertEquals("{}", draft.readText())
        assertTrue(store.generationsDir.listFiles()!!.isEmpty())
        val cache = File(root, "expo-sharing").apply { mkdirs() }
        val link = File(cache, "11111111-1111-1111-1111-111111111111")
        Files.createSymbolicLink(link.toPath(), original.toPath())
        val error = org.junit.Assert.assertThrows(MigrationException::class.java) {
            PathSecurity.resolveOwnedAttachmentUri(Uri.fromFile(File(link, draft.name)).toString(), root, root, true)
        }
        assertEquals(MigrationErrorCode.PATH_ESCAPE_REJECTED, error.code)
        store.close()
        PathSecurity.removeStagingTree(root)
    }

    @Test
    fun enumerationFailureAndTruncatedFileAbortImport() {
        val root = tempRoot("truncated")
        val outbox = File(root, "thread-outbox").apply { writeText("") }
        org.junit.Assert.assertThrows(MigrationException::class.java) { ExpoFileImporters.hasAnyLegacyFiles(root) }
        outbox.delete()
        val file = File(root, "t3-composer-attachments/file").apply { parentFile!!.mkdirs(); createNewFile() }
        val share = File(root, "incoming-shares/share.json").apply { parentFile!!.mkdirs() }
        share.writeText(JSONObject().put("schemaVersion", 1).put("id", "share").put("createdAt", "now")
            .put("text", "").put("attachments", JSONArray().put(JSONObject()
                .put("sizeBytes", 76).put("fileUri", Uri.fromFile(file).toString()))).toString())
        val error = org.junit.Assert.assertThrows(MigrationException::class.java) {
            ExpoFileImporters.importAndStage(root, null, File(root, "stage"))
        }
        assertEquals(MigrationErrorCode.ATTACHMENT_MISSING_OR_CORRUPT, error.code)
        root.deleteRecursively()
    }

    @Test
    fun rejectsPathEscapeAndSymlinkAttachments() {
        val root = tempRoot("escape")
        val filesDir = File(root, "files").apply { mkdirs() }
        val outsideSecret = File(root, "outside-secret.txt").apply { writeText("TOP_SECRET") }
        val attDir = File(filesDir, "t3-composer-attachments").apply { mkdirs() }
        val draftsDir = File(filesDir, "composer-drafts").apply { mkdirs() }

        // 1. Traversal URI (../) inside drafts.json
        val escapeUri = "file://${attDir.canonicalPath}/../../outside-secret.txt"
        val badDrafts = JSONObject()
            .put("schemaVersion", 1)
            .put(
                "drafts",
                JSONObject().put(
                    "env-1:t1",
                    JSONObject()
                        .put("text", "hi")
                        .put(
                            "attachments",
                            JSONArray().put(
                                JSONObject()
                                    .put("id", "a1")
                                    .put("type", "file")
                                    .put("name", "secret.txt")
                                    .put("mimeType", "text/plain")
                                    .put("sizeBytes", 10)
                                    .put("fileUri", escapeUri),
                            ),
                        ),
                ),
            )
        File(draftsDir, "drafts.json").writeText(badDrafts.toString())

        val prefs = context.getSharedPreferences("SecureStore_esc_${System.nanoTime()}", Context.MODE_PRIVATE)
        val store = MigrationStore(File(filesDir, MigrationStore.NATIVE_ROOT_DIR_NAME))
        val coordinator = ExpoMigrationCoordinator(
            filesDir,
            null,
            ExpoSecureStoreReader(prefs, object : ExpoKeyStoreLookup {
                override fun getSecretKeyEntry(alias: String) = null
                override fun getPrivateKeyEntry(alias: String) = null
            }),
            store,
            InMemorySecretBox(),
        )

        val failed1 = coordinator.runIfNeeded() as MigrationState.Failed
        assertEquals(MigrationErrorCode.PATH_ESCAPE_REJECTED, failed1.code)
        assertEquals(null, store.readCommittedReceipt())

        // 2. Replace drafts.json with clean file, plant symlink inside t3-composer-attachments/
        File(draftsDir, "drafts.json").delete()
        val symlink = File(attDir, "evil-link.txt")
        Files.createSymbolicLink(symlink.toPath(), outsideSecret.toPath())

        val failed2 = coordinator.runIfNeeded() as MigrationState.Failed
        assertEquals(MigrationErrorCode.PATH_ESCAPE_REJECTED, failed2.code)
        assertEquals(null, store.readCommittedReceipt())

        store.close()
        root.deleteRecursively()
    }

    @Test
    fun fallsBackToLegacyConnectionsWhenCatalogV1IsAbsent() {
        val root = tempRoot("legacy")
        val filesDir = File(root, "files").apply { mkdirs() }
        val prefs = context.getSharedPreferences("SecureStore_leg_${System.nanoTime()}", Context.MODE_PRIVATE)
        val expoKey = generateAesKey()

        val legacyJson = JSONObject().put(
            "connections",
            JSONArray().put(
                JSONObject()
                    .put("environmentId", "env-legacy")
                    .put("environmentLabel", "Old Box")
                    .put("pairingUrl", "http://192.168.1.9:3773/pair")
                    .put("displayUrl", "192.168.1.9:3773")
                    .put("httpBaseUrl", "http://192.168.1.9:3773")
                    .put("wsBaseUrl", "ws://192.168.1.9:3773")
                    .put("bearerToken", "legacy-tok-555"),
            ),
        ).toString()
        prefs.edit().putString("t3code.connections", sealExpoAes(legacyJson, expoKey)).commit()

        val store = MigrationStore(File(filesDir, MigrationStore.NATIVE_ROOT_DIR_NAME))
        val secretBox = InMemorySecretBox()
        val coordinator = ExpoMigrationCoordinator(
            filesDir,
            null,
            ExpoSecureStoreReader(prefs, object : ExpoKeyStoreLookup {
                override fun getSecretKeyEntry(alias: String) =
                    if (alias == "AES/GCM/NoPadding:key_v1:keystoreUnauthenticated") KeyStore.SecretKeyEntry(expoKey) else null
                override fun getPrivateKeyEntry(alias: String) = null
            }),
            store,
            secretBox,
        )

        val ready = coordinator.runIfNeeded() as MigrationState.Ready
        assertEquals(CatalogSource.LEGACY_CONNECTIONS.wireValue, ready.receipt.catalogSource)
        assertEquals(1, ready.receipt.counts.environments)
        val repo = AppRepository(store, secretBox)
        assertEquals("legacy-tok-555", repo.loadDialableRoutes("env-legacy").single().route.accessToken)

        store.close()
        root.deleteRecursively()
    }
}

package dev.canicode.mobile.migration

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import java.io.File
import java.nio.charset.StandardCharsets

/**
 * Native SQLite persistence backed by generation-staged atomic commits.
 * All active reads filter by `migration_control.active_generation`.
 */
class MigrationStore(
    private val nativeRootDir: File,
) {
    constructor(context: Context) : this(File(context.filesDir, NATIVE_ROOT_DIR_NAME))

    val databaseFile: File = File(nativeRootDir, DB_NAME)
    val generationsDir: File = File(nativeRootDir, "generations")
    val scratchDir: File = File(nativeRootDir, "scratch")

    @Volatile
    private var openDb: SQLiteDatabase? = null

    @Synchronized
    private fun database(): SQLiteDatabase {
        openDb?.takeIf { it.isOpen }?.let { return it }
        PathSecurity.requireContainedDirectory(requireNotNull(nativeRootDir.absoluteFile.parentFile), nativeRootDir)
        PathSecurity.requireContainedDirectory(nativeRootDir, generationsDir)
        if (!generationsDir.mkdirs() && !generationsDir.isDirectory) {
            throw MigrationException(MigrationErrorCode.COMMIT_FAILED, "Cannot create generation storage")
        }
        val db = SQLiteDatabase.openOrCreateDatabase(databaseFile, null)
        db.enableWriteAheadLogging()
        db.setForeignKeyConstraintsEnabled(true)
        ensureSchema(db)
        openDb = db
        return db
    }

    fun generationAttachmentsDir(generation: Long): File =
        File(File(generationsDir, "gen-$generation"), "attachments")

    fun readCommittedReceipt(): MigrationReceipt? {
        val db = database()
        return db.rawQuery(
            "SELECT active_generation, status, manifest_json FROM migration_control WHERE singleton = 1",
            null,
        ).use { c ->
            if (!c.moveToFirst()) return@use null
            val activeGen = c.getLong(0)
            val status = c.getString(1)
            val manifest = c.getString(2)
            if (status != STATUS_COMMITTED || activeGen <= 0L || manifest.isNullOrBlank()) {
                null
            } else {
                MigrationReceipt.fromSafeJson(manifest)
            }
        }
    }

    /**
     * Cleans up any interrupted `STAGING` or `ABORTED` generations left by a prior crash/kill.
     * Returns the number of interrupted generations cleaned up.
     */
    fun recoverInterruptedGenerations(): Int {
        val db = database()
        val activeGen = readCommittedReceipt()?.generation ?: 0L
        val abandoned = mutableListOf<Long>()
        db.rawQuery(
            "SELECT generation FROM migration_generations WHERE state != ? AND generation != ?",
            arrayOf(STATUS_COMMITTED, activeGen.toString()),
        ).use { c ->
            while (c.moveToNext()) {
                abandoned.add(c.getLong(0))
            }
        }

        val orphanDirs = PathSecurity.children(generationsDir).filter { dir ->
            dir.name.startsWith("gen-") && dir.name != "gen-$activeGen"
        }

        if (abandoned.isEmpty() && orphanDirs.isEmpty()) return 0

        db.beginTransaction()
        try {
            for (gen in abandoned) {
                deleteGenerationData(db, gen)
                db.execSQL(
                    "UPDATE migration_generations SET state = ? WHERE generation = ?",
                    arrayOf<Any>(STATUS_ABORTED, gen),
                )
            }
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }

        orphanDirs.forEach(PathSecurity::removeStagingTree)
        return maxOf(abandoned.size, orphanDirs.size)
    }

    fun allocateNextGeneration(): Long {
        val db = database()
        return db.rawQuery("SELECT COALESCE(MAX(generation), 0) + 1 FROM migration_generations", null).use { c ->
            c.moveToFirst()
            c.getLong(0)
        }
    }

    fun markGenerationStaging(generation: Long, startedAtMs: Long) {
        val db = database()
        val values = ContentValues().apply {
            put("generation", generation)
            put("state", STATUS_STAGING)
            put("started_at_ms", startedAtMs)
        }
        db.insertOrThrow("migration_generations", null, values)
    }

    fun markGenerationFailed(generation: Long, errorCode: MigrationErrorCode) {
        val db = database()
        db.beginTransaction()
        try {
            deleteGenerationData(db, generation)
            db.execSQL(
                "UPDATE migration_generations SET state = ?, error_code = ? WHERE generation = ?",
                arrayOf<Any>(STATUS_FAILED, errorCode.wireCode, generation),
            )
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
        PathSecurity.removeStagingTree(File(generationsDir, "gen-$generation"))
    }

    fun stageValidateAndCommit(
        generation: Long,
        source: String,
        catalog: ParsedConnectionCatalog,
        dpopKey: ValidatedDpopKey?,
        deviceId: String?,
        sqliteSnapshot: ExpoSqliteSnapshot,
        files: ExpoFileImportResult,
        secretBox: SecretBox,
        recoveredInterruptedCount: Int,
        committedAtMs: Long,
        beforeCommitHook: ((SQLiteDatabase, Long) -> Unit)? = null,
    ): MigrationReceipt {
        val db = database()
        val expectedCounts = MigrationCounts(
            environments = catalog.environments.size,
            routes = catalog.routes.size,
            remoteDpopTokens = catalog.remoteDpopTokens.size,
            clientCacheRows = sqliteSnapshot.cacheRows.size,
            clientPreferencesRows = if (sqliteSnapshot.preferences != null) 1 else 0,
            composerDrafts = files.drafts.size,
            pendingTombstones = files.tombstones.size,
            threadOutboxMessages = files.outboxMessages.size,
            incomingShares = files.incomingShares.size,
            attachments = files.stagedAttachments.size,
        )

        db.beginTransaction()
        try {
            for (env in catalog.environments) {
                db.insertOrThrow(
                    "environments",
                    null,
                    ContentValues().apply {
                        put("generation", generation)
                        put("environment_id", env.environmentId)
                        put("label", env.label)
                        put("enabled", if (env.enabled) 1 else 0)
                        put("primary_connection_id", env.primaryConnectionId)
                        put("metadata_json", env.metadataJson)
                    },
                )
            }

            for (route in catalog.routes) {
                val sealedCred = route.rawCredentialJson?.let { raw ->
                    if (org.json.JSONObject(raw).optString("_tag") == "DpopConnectionCredential" && dpopKey == null) {
                        throw MigrationException(MigrationErrorCode.DPOP_KEY_INVALID, "Missing direct DPoP signing key")
                    }
                    val bytes = raw.toByteArray(StandardCharsets.UTF_8)
                    try {
                        secretBox.seal(
                            alias = AndroidKeystoreSecretBox.ALIAS_CATALOG_SECRET,
                            plaintext = bytes,
                            aad = routeCredentialAad(generation, route.connectionId),
                        )
                    } finally {
                        bytes.fill(0)
                    }
                }
                db.insertOrThrow(
                    "connection_routes",
                    null,
                    ContentValues().apply {
                        put("generation", generation)
                        put("connection_id", route.connectionId)
                        put("environment_id", route.environmentId)
                        put("target_tag", route.targetTag)
                        put("http_base_url", route.httpBaseUrl)
                        put("ws_base_url", route.wsBaseUrl)
                        put("network_hint", route.networkHint)
                        put("learned", if (route.learned) 1 else 0)
                        put("credential_blob", sealedCred)
                    },
                )
            }

            for (tok in catalog.remoteDpopTokens) {
                val tokenBytes = tok.rawAccessToken.toByteArray(StandardCharsets.UTF_8)
                val sealedToken = try {
                    secretBox.seal(
                        alias = AndroidKeystoreSecretBox.ALIAS_CATALOG_SECRET,
                        plaintext = tokenBytes,
                        aad = remoteDpopTokenAad(generation, tok.environmentId, tok.dpopThumbprint),
                    )
                } finally {
                    tokenBytes.fill(0)
                }
                db.insertOrThrow(
                    "remote_dpop_tokens",
                    null,
                    ContentValues().apply {
                        put("generation", generation)
                        put("environment_id", tok.environmentId)
                        put("account_id", tok.accountId)
                        put("label", tok.label)
                        put("endpoint_json", tok.endpointJson)
                        put("dpop_thumbprint", tok.dpopThumbprint)
                        put("expires_at_ms", tok.expiresAtMs)
                        put("token_blob", sealedToken)
                    },
                )
            }

            if (dpopKey != null) {
                val wrappedJwk = dpopKey.sealForGeneration(secretBox, generation)
                db.insertOrThrow(
                    "dpop_keys",
                    null,
                    ContentValues().apply {
                        put("generation", generation)
                        put("thumbprint", dpopKey.thumbprint)
                        put("public_jwk_json", dpopKey.publicJwkJson)
                        put("wrapped_private_jwk", wrappedJwk)
                        put("created_at_ms", committedAtMs)
                    },
                )
            }

            if (deviceId != null) {
                db.insertOrThrow(
                    "device_identity",
                    null,
                    ContentValues().apply {
                        put("generation", generation)
                        put("agent_awareness_device_id", deviceId)
                    },
                )
            }

            for (row in sqliteSnapshot.cacheRows) {
                db.insertOrThrow(
                    "client_cache",
                    null,
                    ContentValues().apply {
                        put("generation", generation)
                        put("environment_id", row.environmentId)
                        put("kind", row.kind)
                        put("cache_key", row.cacheKey)
                        put("schema_version", row.schemaVersion)
                        put("payload", row.payload)
                        put("updated_at", row.updatedAt)
                    },
                )
            }
            sqliteSnapshot.preferences?.let { prefs ->
                db.insertOrThrow(
                    "client_preferences",
                    null,
                    ContentValues().apply {
                        put("generation", generation)
                        put("payload", prefs.payload)
                        put("updated_at", prefs.updatedAt)
                    },
                )
            }

            for (draft in files.drafts) {
                db.insertOrThrow(
                    "composer_drafts",
                    null,
                    ContentValues().apply {
                        put("generation", generation)
                        put("draft_key", draft.draftKey)
                        put("payload_json", draft.payloadJson)
                        put("sync_updated_at_ms", draft.syncUpdatedAtMs)
                    },
                )
            }
            files.draftMeta?.let { meta ->
                db.insertOrThrow(
                    "composer_draft_meta",
                    null,
                    ContentValues().apply {
                        put("generation", generation)
                        put("sticky_model_json", meta.stickyModelJson)
                        put("model_option_memory_json", meta.modelOptionMemoryJson)
                        put("cloud_account_id", meta.cloudAccountId)
                        put("signed_out_drafts_json", meta.signedOutDraftsJson)
                    },
                )
            }
            for (tomb in files.tombstones) {
                db.insertOrThrow(
                    "pending_tombstones",
                    null,
                    ContentValues().apply {
                        put("generation", generation)
                        put("draft_key", tomb.draftKey)
                        put("environment_id", tomb.environmentId)
                        put("thread_id", tomb.threadId)
                        put("deleted_at_ms", tomb.deletedAtMs)
                        put("payload_json", tomb.payloadJson)
                    },
                )
            }

            for (msg in files.outboxMessages) {
                db.insertOrThrow(
                    "thread_outbox",
                    null,
                    ContentValues().apply {
                        put("generation", generation)
                        put("message_id", msg.messageId)
                        put("environment_id", msg.environmentId)
                        put("thread_id", msg.threadId)
                        put("schema_version", msg.schemaVersion)
                        put("created_at", msg.createdAt)
                        put("payload_json", msg.payloadJson)
                    },
                )
            }

            for (share in files.incomingShares) {
                db.insertOrThrow(
                    "incoming_shares",
                    null,
                    ContentValues().apply {
                        put("generation", generation)
                        put("share_id", share.shareId)
                        put("created_at", share.createdAt)
                        put("payload_json", share.payloadJson)
                    },
                )
            }

            for (att in files.stagedAttachments) {
                db.insertOrThrow(
                    "attachments",
                    null,
                    ContentValues().apply {
                        put("generation", generation)
                        put("file_name", att.fileName)
                        put("staged_path", att.stagedPath)
                        put("size_bytes", att.sizeBytes)
                        put("sha256", att.sha256)
                    },
                )
            }

            beforeCommitHook?.invoke(db, generation)

            validateStagedGeneration(
                db = db,
                generation = generation,
                expectedCounts = expectedCounts,
                expectedDpopKey = dpopKey,
                files = files,
                secretBox = secretBox,
            )

            val receipt = MigrationReceipt(
                generation = generation,
                source = source,
                catalogSource = catalog.source.wireValue,
                hasDpopKey = dpopKey != null,
                dpopThumbprint = dpopKey?.thumbprint,
                hasDeviceId = deviceId != null,
                counts = expectedCounts,
                recoveredInterruptedGenerations = recoveredInterruptedCount,
                committedAtMs = committedAtMs,
            )
            val manifestJson = receipt.toSafeJson().toString()

            db.execSQL(
                "UPDATE migration_generations SET state = ?, committed_at_ms = ?, counts_json = ? WHERE generation = ?",
                arrayOf<Any>(STATUS_COMMITTED, committedAtMs, expectedCounts.toJson().toString(), generation),
            )
            db.insertWithOnConflict(
                "migration_control",
                null,
                ContentValues().apply {
                    put("singleton", 1)
                    put("active_generation", generation)
                    put("status", STATUS_COMMITTED)
                    put("source", source)
                    put("committed_at_ms", committedAtMs)
                    put("dpop_thumbprint", dpopKey?.thumbprint)
                    put("manifest_json", manifestJson)
                },
                SQLiteDatabase.CONFLICT_REPLACE,
            )

            db.setTransactionSuccessful()
            return receipt
        } finally {
            db.endTransaction()
        }
    }

    private fun validateStagedGeneration(
        db: SQLiteDatabase,
        generation: Long,
        expectedCounts: MigrationCounts,
        expectedDpopKey: ValidatedDpopKey?,
        files: ExpoFileImportResult,
        secretBox: SecretBox,
    ) {
        fun countOf(table: String): Int =
            db.rawQuery("SELECT COUNT(*) FROM $table WHERE generation = ?", arrayOf(generation.toString()))
                .use { c ->
                    c.moveToFirst()
                    c.getInt(0)
                }

        val actualCounts = MigrationCounts(
            environments = countOf("environments"),
            routes = countOf("connection_routes"),
            remoteDpopTokens = countOf("remote_dpop_tokens"),
            clientCacheRows = countOf("client_cache"),
            clientPreferencesRows = countOf("client_preferences"),
            composerDrafts = countOf("composer_drafts"),
            pendingTombstones = countOf("pending_tombstones"),
            threadOutboxMessages = countOf("thread_outbox"),
            incomingShares = countOf("incoming_shares"),
            attachments = countOf("attachments"),
        )
        if (actualCounts != expectedCounts) {
            throw MigrationException(
                MigrationErrorCode.VALIDATION_FAILED,
                "Staged generation row count mismatch",
            )
        }

        if (expectedDpopKey != null) {
            db.rawQuery(
                "SELECT thumbprint, wrapped_private_jwk FROM dpop_keys WHERE generation = ?",
                arrayOf(generation.toString()),
            ).use { c ->
                if (!c.moveToFirst()) {
                    throw MigrationException(MigrationErrorCode.VALIDATION_FAILED, "Missing staged DPoP key row")
                }
                val storedTp = c.getString(0)
                val wrapped = c.getBlob(1)
                if (storedTp != expectedDpopKey.thumbprint) {
                    throw MigrationException(MigrationErrorCode.DPOP_THUMBPRINT_MISMATCH, "Stored DPoP thumbprint mismatch")
                }
                DpopKeyMaterial.verifyRewrappedKey(secretBox, generation, expectedDpopKey.thumbprint, wrapped)
            }
            db.rawQuery(
                "SELECT dpop_thumbprint FROM remote_dpop_tokens WHERE generation = ?",
                arrayOf(generation.toString()),
            ).use { c ->
                while (c.moveToNext()) {
                    val tokenTp = c.getString(0)
                    if (tokenTp != expectedDpopKey.thumbprint) {
                        throw MigrationException(
                            MigrationErrorCode.DPOP_THUMBPRINT_MISMATCH,
                            "Remote DPoP token thumbprint does not match migrated DPoP key",
                        )
                    }
                }
            }
        } else if (actualCounts.remoteDpopTokens > 0) {
            throw MigrationException(
                MigrationErrorCode.DPOP_THUMBPRINT_MISMATCH,
                "Remote DPoP tokens present without migrated DPoP proof key",
            )
        }

        val stagedByName = LinkedHashMap<String, StagedAttachment>()
        db.rawQuery(
            "SELECT file_name, staged_path, size_bytes, sha256 FROM attachments WHERE generation = ?",
            arrayOf(generation.toString()),
        ).use { c ->
            while (c.moveToNext()) {
                stagedByName[c.getString(0)] = StagedAttachment(
                    fileName = c.getString(0),
                    stagedPath = c.getString(1),
                    sizeBytes = c.getLong(2),
                    sha256 = c.getString(3),
                )
            }
        }
        val allRefs = buildSet {
            files.drafts.forEach { addAll(it.referencedAttachments) }
            files.outboxMessages.forEach { addAll(it.referencedAttachments) }
            files.incomingShares.forEach { addAll(it.referencedAttachments) }
        }
        for (refName in allRefs) {
            val att = stagedByName[refName]
                ?: throw MigrationException(MigrationErrorCode.VALIDATION_FAILED, "Missing staged attachment row for reference")
            val f = File(att.stagedPath)
            if (!f.isFile || f.length() != att.sizeBytes || PathSecurity.sha256Hex(f) != att.sha256) {
                throw MigrationException(MigrationErrorCode.ATTACHMENT_MISSING_OR_CORRUPT, "Staged attachment failed integrity verification")
            }
        }
    }

    fun readableDatabase(): SQLiteDatabase = database()
    fun writableDatabase(): SQLiteDatabase = database()

    @Synchronized
    fun close() {
        openDb?.close()
        openDb = null
    }

    private fun deleteGenerationData(db: SQLiteDatabase, generation: Long) {
        val args = arrayOf(generation.toString())
        val tables = listOf(
            "environments",
            "connection_routes",
            "remote_dpop_tokens",
            "dpop_keys",
            "device_identity",
            "client_cache",
            "client_preferences",
            "composer_drafts",
            "composer_draft_meta",
            "pending_tombstones",
            "thread_outbox",
            "incoming_shares",
            "attachments",
        )
        for (table in tables) {
            db.delete(table, "generation = ?", args)
        }
    }

    private fun ensureSchema(db: SQLiteDatabase) {
        val version = db.rawQuery("PRAGMA user_version", null).use { c ->
            if (c.moveToFirst()) c.getInt(0) else 0
        }
        if (version >= SCHEMA_VERSION) return
        db.beginTransaction()
        try {
            db.execSQL(
                """
                CREATE TABLE IF NOT EXISTS migration_control (
                    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
                    active_generation INTEGER NOT NULL,
                    status TEXT NOT NULL,
                    source TEXT NOT NULL,
                    committed_at_ms INTEGER,
                    dpop_thumbprint TEXT,
                    manifest_json TEXT
                )
                """.trimIndent(),
            )
            db.execSQL(
                """
                CREATE TABLE IF NOT EXISTS migration_generations (
                    generation INTEGER PRIMARY KEY,
                    state TEXT NOT NULL,
                    started_at_ms INTEGER NOT NULL,
                    committed_at_ms INTEGER,
                    counts_json TEXT,
                    error_code TEXT
                )
                """.trimIndent(),
            )
            db.execSQL(
                """
                CREATE TABLE IF NOT EXISTS environments (
                    generation INTEGER NOT NULL,
                    environment_id TEXT NOT NULL,
                    label TEXT NOT NULL,
                    enabled INTEGER NOT NULL,
                    primary_connection_id TEXT,
                    metadata_json TEXT NOT NULL,
                    PRIMARY KEY (generation, environment_id)
                )
                """.trimIndent(),
            )
            db.execSQL(
                """
                CREATE TABLE IF NOT EXISTS connection_routes (
                    generation INTEGER NOT NULL,
                    connection_id TEXT NOT NULL,
                    environment_id TEXT NOT NULL,
                    target_tag TEXT NOT NULL,
                    http_base_url TEXT,
                    ws_base_url TEXT,
                    network_hint TEXT,
                    learned INTEGER NOT NULL,
                    credential_blob BLOB,
                    PRIMARY KEY (generation, connection_id)
                )
                """.trimIndent(),
            )
            db.execSQL(
                """
                CREATE TABLE IF NOT EXISTS remote_dpop_tokens (
                    generation INTEGER NOT NULL,
                    environment_id TEXT NOT NULL,
                    account_id TEXT,
                    label TEXT NOT NULL,
                    endpoint_json TEXT NOT NULL,
                    dpop_thumbprint TEXT NOT NULL,
                    expires_at_ms INTEGER NOT NULL,
                    token_blob BLOB NOT NULL,
                    PRIMARY KEY (generation, environment_id)
                )
                """.trimIndent(),
            )
            db.execSQL(
                """
                CREATE TABLE IF NOT EXISTS dpop_keys (
                    generation INTEGER PRIMARY KEY,
                    thumbprint TEXT NOT NULL,
                    public_jwk_json TEXT NOT NULL,
                    wrapped_private_jwk BLOB NOT NULL,
                    created_at_ms INTEGER NOT NULL
                )
                """.trimIndent(),
            )
            db.execSQL(
                """
                CREATE TABLE IF NOT EXISTS device_identity (
                    generation INTEGER PRIMARY KEY,
                    agent_awareness_device_id TEXT
                )
                """.trimIndent(),
            )
            db.execSQL(
                """
                CREATE TABLE IF NOT EXISTS client_cache (
                    generation INTEGER NOT NULL,
                    environment_id TEXT NOT NULL,
                    kind TEXT NOT NULL,
                    cache_key TEXT NOT NULL,
                    schema_version INTEGER NOT NULL,
                    payload TEXT NOT NULL,
                    updated_at INTEGER NOT NULL,
                    PRIMARY KEY (generation, environment_id, kind, cache_key)
                )
                """.trimIndent(),
            )
            db.execSQL(
                """
                CREATE TABLE IF NOT EXISTS client_preferences (
                    generation INTEGER PRIMARY KEY,
                    payload TEXT NOT NULL,
                    updated_at INTEGER NOT NULL
                )
                """.trimIndent(),
            )
            db.execSQL(
                """
                CREATE TABLE IF NOT EXISTS composer_drafts (
                    generation INTEGER NOT NULL,
                    draft_key TEXT NOT NULL,
                    payload_json TEXT NOT NULL,
                    sync_updated_at_ms INTEGER,
                    PRIMARY KEY (generation, draft_key)
                )
                """.trimIndent(),
            )
            db.execSQL(
                """
                CREATE TABLE IF NOT EXISTS composer_draft_meta (
                    generation INTEGER PRIMARY KEY,
                    sticky_model_json TEXT,
                    model_option_memory_json TEXT,
                    cloud_account_id TEXT,
                    signed_out_drafts_json TEXT
                )
                """.trimIndent(),
            )
            if (version == 1) db.execSQL("ALTER TABLE pending_tombstones RENAME TO old_tombstones")
            db.execSQL(
                """
                CREATE TABLE IF NOT EXISTS pending_tombstones (
                    generation INTEGER NOT NULL,
                    draft_key TEXT NOT NULL,
                    environment_id TEXT NOT NULL,
                    thread_id TEXT NOT NULL,
                    deleted_at_ms INTEGER NOT NULL,
                    payload_json TEXT NOT NULL,
                    PRIMARY KEY (generation, environment_id, draft_key)
                )
                """.trimIndent(),
            )
            if (version == 1) {
                db.execSQL("INSERT INTO pending_tombstones SELECT * FROM old_tombstones")
                db.execSQL("DROP TABLE old_tombstones")
            }
            db.execSQL(
                """
                CREATE TABLE IF NOT EXISTS thread_outbox (
                    generation INTEGER NOT NULL,
                    message_id TEXT NOT NULL,
                    environment_id TEXT NOT NULL,
                    thread_id TEXT NOT NULL,
                    schema_version INTEGER NOT NULL,
                    created_at TEXT NOT NULL,
                    payload_json TEXT NOT NULL,
                    PRIMARY KEY (generation, message_id)
                )
                """.trimIndent(),
            )
            db.execSQL(
                """
                CREATE TABLE IF NOT EXISTS incoming_shares (
                    generation INTEGER NOT NULL,
                    share_id TEXT NOT NULL,
                    created_at TEXT NOT NULL,
                    payload_json TEXT NOT NULL,
                    PRIMARY KEY (generation, share_id)
                )
                """.trimIndent(),
            )
            db.execSQL(
                """
                CREATE TABLE IF NOT EXISTS attachments (
                    generation INTEGER NOT NULL,
                    file_name TEXT NOT NULL,
                    staged_path TEXT NOT NULL,
                    size_bytes INTEGER NOT NULL,
                    sha256 TEXT NOT NULL,
                    PRIMARY KEY (generation, file_name)
                )
                """.trimIndent(),
            )
            db.execSQL("PRAGMA user_version = $SCHEMA_VERSION")
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    companion object {
        const val NATIVE_ROOT_DIR_NAME = "canicode-native"
        private const val DB_NAME = "canicode.db"
        private const val SCHEMA_VERSION = 2
        const val STATUS_STAGING = "STAGING"
        const val STATUS_COMMITTED = "COMMITTED"
        const val STATUS_FAILED = "FAILED"
        const val STATUS_ABORTED = "ABORTED"

        fun routeCredentialAad(generation: Long, connectionId: String): ByteArray =
            "route-cred:v1:gen=$generation:conn=$connectionId".toByteArray(StandardCharsets.UTF_8)

        fun remoteDpopTokenAad(generation: Long, environmentId: String, thumbprint: String): ByteArray =
            "remote-dpop:v1:gen=$generation:env=$environmentId:tp=$thumbprint".toByteArray(StandardCharsets.UTF_8)
    }
}

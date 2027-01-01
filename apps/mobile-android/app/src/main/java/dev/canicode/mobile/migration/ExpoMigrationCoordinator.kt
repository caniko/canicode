package dev.canicode.mobile.migration

import android.content.Context
import android.database.sqlite.SQLiteDatabase
import java.io.File

/**
 * Coordinates pre-connection Expo -> native Kotlin/Compose migration.
 *
 * Guarantees:
 * - Runs synchronously BEFORE any network connection, RPC session, or WorkManager background job.
 * - Never deletes or modifies original Expo SecureStore / SQLite / file artifacts.
 * - Stages under a fresh generation, validates counts, DPoP thumbprint, and attachment refs,
 *   and commits atomically in 1 SQLite transaction.
 * - Recovers cleanly from prior interrupted/aborted staging runs.
 * - Never reports empty success on any decrypt, parse, path-escape, or validation failure.
 * - Never exposes raw tokens, private JWKs, prompts, or draft content in diagnostics or errors.
 */
class ExpoMigrationCoordinator(
    private val filesDir: File,
    private val cacheDir: File?,
    private val secureStoreReader: ExpoSecureStoreReader,
    private val store: MigrationStore,
    private val secretBox: SecretBox,
    private val clockMs: () -> Long = System::currentTimeMillis,
) {
    constructor(context: Context, store: MigrationStore = MigrationStore(context)) : this(
        filesDir = context.filesDir,
        cacheDir = context.cacheDir,
        secureStoreReader = ExpoSecureStoreReader(context),
        store = store,
        secretBox = AndroidKeystoreSecretBox(),
    )

    @Volatile
    private var state: MigrationState = MigrationState.Pending

    fun currentState(): MigrationState = state

    @Synchronized
    fun runIfNeeded(
        beforeCommitHook: ((SQLiteDatabase, Long) -> Unit)? = null,
    ): MigrationState {
        return try {
            migrate(beforeCommitHook)
        } catch (e: MigrationException) {
            MigrationState.Failed(e.code, e.safeMessage).also { state = it }
        } catch (_: Exception) {
            MigrationState.Failed(MigrationErrorCode.COMMIT_FAILED, "Cannot prepare migration storage").also { state = it }
        }
    }

    private fun migrate(beforeCommitHook: ((SQLiteDatabase, Long) -> Unit)?): MigrationState {
        // 1. Clean up any interrupted staging runs first.
        val recoveredCount = store.recoverInterruptedGenerations()

        // 2. If a committed generation already exists, we are done.
        store.readCommittedReceipt()?.let { existing ->
            val ready = MigrationState.Ready(existing)
            state = ready
            return ready
        }

        val generation = store.allocateNextGeneration()
        val startedAt = clockMs()
        store.markGenerationStaging(generation, startedAt)

        return try {
            val hasSecureKeys = secureStoreReader.hasAnyKnownKey(KNOWN_SECURE_KEYS)
            val hasSqlite = ExpoSqliteReader.hasDatabase(filesDir)
            val hasFiles = ExpoFileImporters.hasAnyLegacyFiles(filesDir)

            if (!hasSecureKeys && !hasSqlite && !hasFiles) {
                val receipt = store.stageValidateAndCommit(
                    generation = generation,
                    source = "fresh_install",
                    catalog = ParsedConnectionCatalog(CatalogSource.NONE, emptyList(), emptyList(), emptyList()),
                    dpopKey = null,
                    deviceId = null,
                    sqliteSnapshot = ExpoSqliteSnapshot(false, emptyList(), null),
                    files = ExpoFileImportResult(false, emptyList(), null, emptyList(), emptyList(), emptyList(), emptyList()),
                    secretBox = secretBox,
                    recoveredInterruptedCount = recoveredCount,
                    committedAtMs = clockMs(),
                    beforeCommitHook = beforeCommitHook,
                )
                MigrationState.Ready(receipt).also { state = it }
            } else {
                // 3. Read SecureStore entries (fail-closed: ANY decrypt error aborts migration!)
                val catalog = readConnectionCatalog()
                val dpopKey = readDpopProofKey()
                val deviceId = readDeviceId()

                // 4. Read Expo SQLite DB (replaying WAL on a staging copy without mutating source)
                PathSecurity.removeStagingTree(store.scratchDir)
                val sqliteSnapshot = try {
                    ExpoSqliteReader.readSnapshot(filesDir, store.scratchDir)
                } finally {
                    PathSecurity.removeStagingTree(store.scratchDir)
                }

                // 5. Read Expo files & stage attachments into generation directory
                val stagedAttachmentsDir = store.generationAttachmentsDir(generation)
                val fileImports = ExpoFileImporters.importAndStage(
                    filesDir = filesDir,
                    cacheDir = cacheDir,
                    generationAttachmentsDir = stagedAttachmentsDir,
                )

                // 6. Stage, validate counts/thumbprint/refs, and commit atomically in 1 transaction
                val receipt = store.stageValidateAndCommit(
                    generation = generation,
                    source = "expo_production_upgrade",
                    catalog = catalog,
                    dpopKey = dpopKey,
                    deviceId = deviceId,
                    sqliteSnapshot = sqliteSnapshot,
                    files = fileImports,
                    secretBox = secretBox,
                    recoveredInterruptedCount = recoveredCount,
                    committedAtMs = clockMs(),
                    beforeCommitHook = beforeCommitHook,
                )
                MigrationState.Ready(receipt).also { state = it }
            }
        } catch (e: MigrationException) {
            store.markGenerationFailed(generation, e.code)
            MigrationState.Failed(e.code, e.safeMessage).also { state = it }
        } catch (_: Exception) {
            store.markGenerationFailed(generation, MigrationErrorCode.COMMIT_FAILED)
            MigrationState.Failed(
                MigrationErrorCode.COMMIT_FAILED,
                "Unexpected error during Expo data migration",
            ).also { state = it }
        }
    }

    private fun readConnectionCatalog(): ParsedConnectionCatalog {
        return when (val v1 = secureStoreReader.readItem(ExpoCatalogParser.KEY_CATALOG_V1)) {
            is SecureStoreReadResult.Present -> {
                if (v1.value.isBlank()) {
                    throw MigrationException(
                        MigrationErrorCode.CATALOG_INVALID,
                        "Empty connection catalog payload",
                    )
                }
                ExpoCatalogParser.parseV1(v1.value)
            }
            SecureStoreReadResult.Absent -> {
                when (val legacy = secureStoreReader.readItem(ExpoCatalogParser.KEY_LEGACY_CONNECTIONS)) {
                    is SecureStoreReadResult.Present -> {
                        if (legacy.value.isBlank()) {
                            throw MigrationException(
                                MigrationErrorCode.CATALOG_INVALID,
                                "Empty legacy connections payload",
                            )
                        }
                        ExpoCatalogParser.parseLegacyConnections(legacy.value)
                    }
                    SecureStoreReadResult.Absent -> ParsedConnectionCatalog(
                        source = CatalogSource.NONE,
                        environments = emptyList(),
                        routes = emptyList(),
                        remoteDpopTokens = emptyList(),
                    )
                }
            }
        }
    }

    private fun readDpopProofKey(): ValidatedDpopKey? {
        return when (val res = secureStoreReader.readItem(ExpoCatalogParser.KEY_DPOP_PROOF_KEY)) {
            SecureStoreReadResult.Absent -> null
            is SecureStoreReadResult.Present -> DpopKeyMaterial.parseAndValidate(res.value)
        }
    }

    private fun readDeviceId(): String? {
        return when (val res = secureStoreReader.readItem(ExpoCatalogParser.KEY_DEVICE_ID)) {
            SecureStoreReadResult.Absent -> null
            is SecureStoreReadResult.Present -> res.value.trim().ifEmpty { null }
        }
    }

    companion object {
        val KNOWN_SECURE_KEYS = listOf(
            ExpoCatalogParser.KEY_CATALOG_V1,
            ExpoCatalogParser.KEY_LEGACY_CONNECTIONS,
            ExpoCatalogParser.KEY_DPOP_PROOF_KEY,
            ExpoCatalogParser.KEY_DEVICE_ID,
        )
    }
}

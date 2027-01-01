package dev.canicode.mobile.migration

import android.database.sqlite.SQLiteDatabase
import java.io.File

data class MigratedCacheRow(
    val environmentId: String,
    val kind: String,
    val cacheKey: String,
    val schemaVersion: Int,
    val payload: String,
    val updatedAt: Long,
)

data class MigratedPreferencesRow(
    val payload: String,
    val updatedAt: Long,
)

data class ExpoSqliteSnapshot(
    val present: Boolean,
    val cacheRows: List<MigratedCacheRow>,
    val preferences: MigratedPreferencesRow?,
)

/**
 * Reads `filesDir/SQLite/t3code-client.db` (including committed, uncheckpointed WAL frames) without
 * mutating the original Expo database files.
 */
object ExpoSqliteReader {
    const val EXPO_SQLITE_DIR = "SQLite"
    const val EXPO_DATABASE_NAME = "t3code-client.db"

    fun hasDatabase(filesDir: File): Boolean {
        val sqliteDir = File(filesDir, EXPO_SQLITE_DIR)
        return File(sqliteDir, EXPO_DATABASE_NAME).exists() ||
            File(sqliteDir, "$EXPO_DATABASE_NAME-wal").exists()
    }

    fun readSnapshot(filesDir: File, stagingScratchDir: File): ExpoSqliteSnapshot {
        val sqliteDir = File(filesDir, EXPO_SQLITE_DIR)
        val dbFile = File(sqliteDir, EXPO_DATABASE_NAME)
        val walFile = File(sqliteDir, "$EXPO_DATABASE_NAME-wal")
        if (!dbFile.exists()) {
            if (walFile.exists()) {
                throw MigrationException(
                    MigrationErrorCode.SQLITE_IMPORT_FAILED,
                    "Orphan SQLite WAL file without base database",
                )
            }
            return ExpoSqliteSnapshot(present = false, cacheRows = emptyList(), preferences = null)
        }

        val safeSqliteDir = PathSecurity.requireContainedDirectory(filesDir, sqliteDir)
        val safeDbFile = PathSecurity.requireContainedRegularFile(safeSqliteDir, dbFile)
        val safeWalFile = if (walFile.exists()) {
            PathSecurity.requireContainedRegularFile(safeSqliteDir, walFile)
        } else {
            null
        }

        val copyDir = File(stagingScratchDir, "expo-sqlite-copy")
        PathSecurity.requireContainedDirectory(stagingScratchDir, copyDir)
        PathSecurity.removeStagingTree(copyDir)
        if (!copyDir.mkdirs()) {
            throw MigrationException(MigrationErrorCode.SQLITE_IMPORT_FAILED, "Could not create SQLite staging directory")
        }

        try {
            val stagedDb = File(copyDir, EXPO_DATABASE_NAME)
            safeDbFile.copyTo(stagedDb, overwrite = true)
            if (safeWalFile != null) {
                safeWalFile.copyTo(File(copyDir, "$EXPO_DATABASE_NAME-wal"), overwrite = true)
            }
            return openAndExtract(stagedDb)
        } catch (e: MigrationException) {
            throw e
        } catch (e: Exception) {
            throw MigrationException(
                MigrationErrorCode.SQLITE_IMPORT_FAILED,
                "Failed reading Expo SQLite database",
                e,
            )
        } finally {
            PathSecurity.removeStagingTree(copyDir)
        }
    }

    private fun openAndExtract(stagedDb: File): ExpoSqliteSnapshot {
        val db = SQLiteDatabase.openDatabase(
            stagedDb.absolutePath,
            null,
            SQLiteDatabase.OPEN_READWRITE,
        )
        return db.use { conn ->
            // Replay WAL frames cleanly into the staged copy and verify DB integrity.
            conn.rawQuery("PRAGMA wal_checkpoint(TRUNCATE)", null).use { cursor ->
                cursor.moveToFirst()
            }
            conn.rawQuery("PRAGMA integrity_check", null).use { cursor ->
                if (!cursor.moveToFirst() || cursor.getString(0) != "ok") {
                    throw MigrationException(
                        MigrationErrorCode.SQLITE_IMPORT_FAILED,
                        "Expo SQLite integrity_check failed",
                    )
                }
            }

            val existingTables = mutableSetOf<String>()
            conn.rawQuery("SELECT name FROM sqlite_master WHERE type = 'table'", null).use { cursor ->
                while (cursor.moveToNext()) {
                    existingTables.add(cursor.getString(0))
                }
            }

            val cacheRows = mutableListOf<MigratedCacheRow>()
            if ("client_cache" in existingTables) {
                conn.rawQuery(
                    """SELECT environment_id, kind, cache_key, schema_version,
                       CASE WHEN length(CAST(payload AS BLOB)) < 524288 THEN payload END, updated_at FROM client_cache""",
                    null,
                ).use { cursor ->
                    while (cursor.moveToNext()) {
                        cacheRows.add(
                            MigratedCacheRow(
                                environmentId = cursor.getString(0),
                                kind = cursor.getString(1),
                                cacheKey = cursor.getString(2),
                                schemaVersion = cursor.getInt(3),
                                // SQLiteStatement reads a scalar without the device's CursorWindow limit.
                                payload = cursor.getString(4) ?: android.database.DatabaseUtils.stringForQuery(
                                    conn, "SELECT payload FROM client_cache WHERE environment_id=? AND kind=? AND cache_key=?",
                                    arrayOf(cursor.getString(0), cursor.getString(1), cursor.getString(2)),
                                ),
                                updatedAt = cursor.getLong(5),
                            ),
                        )
                    }
                }
            }

            var preferences: MigratedPreferencesRow? = null
            if ("client_preferences" in existingTables) {
                conn.rawQuery(
                    "SELECT updated_at FROM client_preferences WHERE singleton = 1",
                    null,
                ).use { cursor ->
                    if (cursor.moveToFirst()) {
                        preferences = MigratedPreferencesRow(
                            payload = android.database.DatabaseUtils.stringForQuery(
                                conn, "SELECT payload FROM client_preferences WHERE singleton = 1", null,
                            ),
                            updatedAt = cursor.getLong(0),
                        )
                    }
                }
            }

            ExpoSqliteSnapshot(
                present = true,
                cacheRows = cacheRows,
                preferences = preferences,
            )
        }
    }
}

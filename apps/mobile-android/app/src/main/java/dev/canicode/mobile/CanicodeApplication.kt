package dev.canicode.mobile

import android.app.Application
import androidx.work.Configuration
import androidx.work.WorkManager
import dev.canicode.mobile.data.AppRepository
import dev.canicode.mobile.data.FailoverConnector
import dev.canicode.mobile.migration.ExpoMigrationCoordinator
import dev.canicode.mobile.migration.MigrationState
import dev.canicode.mobile.migration.MigrationStore

/**
 * Application entry point enforcing strict pre-connection Expo migration ordering:
 * 1. `ExpoMigrationCoordinator.runIfNeeded()` completes synchronously before ANY network client
 *    or WorkManager background job is initialized.
 * 2. WorkManager is initialized ONLY after migration commits cleanly.
 */
class CanicodeApplication : Application() {
    lateinit var migrationStore: MigrationStore
        private set

    lateinit var migrationCoordinator: ExpoMigrationCoordinator
        private set

    lateinit var repository: AppRepository
        private set

    val failoverConnector: FailoverConnector = FailoverConnector()

    @Volatile
    var migrationState: MigrationState = MigrationState.Pending
        private set

    override fun onCreate() {
        super.onCreate()
        migrationStore = MigrationStore(this)
        migrationCoordinator = ExpoMigrationCoordinator(this, migrationStore)
        repository = AppRepository(migrationStore)

        // Pre-connection gate: run Expo migration before WorkManager or any network connection.
        val result = migrationCoordinator.runIfNeeded()
        migrationState = result
        when (result) {
            is MigrationState.Ready -> {
                android.util.Log.i("CanicodeUpgrade", "migration_ready ${result.receipt.toSafeJson()}")
                ensureWorkManagerInitialized()
            }
            is MigrationState.Failed -> {
                android.util.Log.w("CanicodeUpgrade", "migration_blocked code=${result.code.wireCode}")
            }
            MigrationState.Pending -> Unit
        }
    }

    @Synchronized
    fun retryMigration(): MigrationState {
        val result = migrationCoordinator.runIfNeeded()
        migrationState = result
        if (result is MigrationState.Ready) {
            ensureWorkManagerInitialized()
        }
        return result
    }

    private fun ensureWorkManagerInitialized() {
        if (!WorkManager.isInitialized()) {
            WorkManager.initialize(
                this,
                Configuration.Builder()
                    .setMinimumLoggingLevel(android.util.Log.WARN)
                    .build(),
            )
        }
    }
}

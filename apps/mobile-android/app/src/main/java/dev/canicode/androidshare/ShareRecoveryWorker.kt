package dev.canicode.androidshare

import android.content.Context
import android.content.SharedPreferences
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.Data
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters

data class ShareRecoveryRecord(
    val reason: String,
    val fgsType: Int,
    val interruptedAtEpochMs: Long,
    val reconciledAtEpochMs: Long?,
    val manualResumeRequired: Boolean,
)

/**
 * Persists non-secret recovery state after an Android 15 `dataSync` FGS timeout or Doze interruption.
 * NEVER stores one-time `wsTicket`, bearer tokens, or private keys.
 */
object ShareRecoveryStore {
    private const val PREFS_NAME = "canicode_share_recovery"
    private const val KEY_REASON = "reason"
    private const val KEY_FGS_TYPE = "fgs_type"
    private const val KEY_INTERRUPTED_AT = "interrupted_at_ms"
    private const val KEY_RECONCILED_AT = "reconciled_at_ms"
    private const val KEY_MANUAL_RESUME = "manual_resume_required"

    private fun prefs(context: Context): SharedPreferences =
        context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    fun recordInterruption(
        context: Context,
        reason: String,
        fgsType: Int,
        nowEpochMs: Long = System.currentTimeMillis(),
    ) {
        prefs(context).edit()
            .putString(KEY_REASON, reason)
            .putInt(KEY_FGS_TYPE, fgsType)
            .putLong(KEY_INTERRUPTED_AT, nowEpochMs)
            .remove(KEY_RECONCILED_AT)
            .putBoolean(KEY_MANUAL_RESUME, true)
            .apply()
    }

    fun markReconciled(context: Context, nowEpochMs: Long = System.currentTimeMillis()) {
        prefs(context).edit()
            .putLong(KEY_RECONCILED_AT, nowEpochMs)
            .putBoolean(KEY_MANUAL_RESUME, true)
            .apply()
    }

    fun clear(context: Context) {
        prefs(context).edit().clear().apply()
    }

    fun read(context: Context): ShareRecoveryRecord? {
        val p = prefs(context)
        val reason = p.getString(KEY_REASON, null) ?: return null
        val interruptedAt = p.getLong(KEY_INTERRUPTED_AT, 0L)
        if (interruptedAt <= 0L) return null
        val reconciled = if (p.contains(KEY_RECONCILED_AT)) p.getLong(KEY_RECONCILED_AT, 0L) else null
        return ShareRecoveryRecord(
            reason = reason,
            fgsType = p.getInt(KEY_FGS_TYPE, 0),
            interruptedAtEpochMs = interruptedAt,
            reconciledAtEpochMs = reconciled,
            manualResumeRequired = p.getBoolean(KEY_MANUAL_RESUME, true),
        )
    }
}

fun interface ShareRecoveryScheduler {
    fun scheduleRecovery(context: Context, reason: String, fgsType: Int): Boolean
}

object WorkManagerShareRecoveryScheduler : ShareRecoveryScheduler {
    const val UNIQUE_WORK_NAME = "canicode_android_share_recovery"
    const val WORK_TAG = "canicode_share_recovery"
    const val INPUT_REASON = "reason"
    const val INPUT_FGS_TYPE = "fgs_type"

    override fun scheduleRecovery(context: Context, reason: String, fgsType: Int): Boolean {
        return try {
            val request = OneTimeWorkRequestBuilder<ShareRecoveryWorker>()
                .addTag(WORK_TAG)
                .setConstraints(
                    Constraints.Builder()
                        .setRequiredNetworkType(NetworkType.CONNECTED)
                        .build(),
                )
                .setInputData(
                    Data.Builder()
                        .putString(INPUT_REASON, reason)
                        .putInt(INPUT_FGS_TYPE, fgsType)
                        .build(),
                )
                .build()
            WorkManager.getInstance(context.applicationContext).enqueueUniqueWork(
                UNIQUE_WORK_NAME,
                ExistingWorkPolicy.REPLACE,
                request,
            )
            true
        } catch (_: IllegalStateException) {
            // WorkManager intentionally uninitialized (e.g. while pre-connection migration is blocked).
            false
        }
    }
}

/**
 * Reconciles interrupted sharing sessions once the device exits Doze and network connectivity returns.
 * Attended sharing NEVER auto-reconnects or reuses a ticket; this worker records clean reconciliation
 * so the UI prompts the user to manually start a fresh session when unlocked.
 */
class ShareRecoveryWorker(
    appContext: Context,
    params: WorkerParameters,
) : CoroutineWorker(appContext, params) {

    override suspend fun doWork(): Result {
        val reason = inputData.getString(WorkManagerShareRecoveryScheduler.INPUT_REASON) ?: "fgs_timeout"
        val fgsType = inputData.getInt(WorkManagerShareRecoveryScheduler.INPUT_FGS_TYPE, 0)
        val existing = ShareRecoveryStore.read(applicationContext)
        if (existing == null) {
            ShareRecoveryStore.recordInterruption(applicationContext, reason, fgsType)
        }
        ShareRecoveryStore.markReconciled(applicationContext)
        return Result.success(
            Data.Builder()
                .putString(WorkManagerShareRecoveryScheduler.INPUT_REASON, reason)
                .putBoolean("manual_resume_required", true)
                .build(),
        )
    }
}

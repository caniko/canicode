package dev.canicode.androidshare

import android.Manifest
import android.app.Activity
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.net.Network
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import okhttp3.Request
import okhttp3.WebSocket
import java.lang.ref.WeakReference

typealias ShareEvent = Map<String, Any?>

enum class NotificationFallbackState {
    VISIBLE,
    PERMISSION_DENIED,
    APP_NOTIFICATIONS_DISABLED,
    CHANNEL_BLOCKED,
    UNSUPPORTED_API,
}

private fun event(
    lifecycle: String,
    expires: Long? = null,
    reason: String? = null,
    blockers: List<EligibilityBlocker> = emptyList(),
    recoveryScheduled: Boolean = false,
): ShareEvent = mapOf(
    "lifecycleState" to lifecycle,
    "blockers" to blockers.map { it.wireCode },
    "activeSessionExpiresAtEpochMs" to expires,
    "reason" to reason,
    "recoveryScheduled" to recoveryScheduled,
)

private fun Activity?.visible() = this != null && !isFinishing && !isDestroyed && hasWindowFocus()

/**
 * Attended Android device sharing foreground service.
 *
 * - A start intent is only a rendezvous with an in-memory grant; it never carries a ticket.
 * - Declares `connectedDevice|dataSync` FGS types and handles Android 14/15 `onTimeout` cleanly
 *   before the OS kills the process, scheduling `ShareRecoveryWorker` via WorkManager.
 * - Fails closed when `POST_NOTIFICATIONS` is denied or notifications/channel are blocked.
 */
class AndroidShareService : Service() {
    private var attached: Session? = null
    private var activeStartId: Int = 0

    override fun onBind(intent: Intent?) = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        activeStartId = startId
        val session = current
        if (session == null) {
            stopSelf(startId)
        } else if (intent?.getIntExtra(EXTRA_ID, 0) == session.id) {
            when (intent.action) {
                STOP -> session.stop("manual_stop")
                START -> if (session.service == null) {
                    attached = session
                    session.attach(this)
                }
            }
        }
        return START_NOT_STICKY
    }

    /** Android 14 (API 34) short-service timeout callback. */
    override fun onTimeout(startId: Int) {
        handleForegroundTimeout(startId, activeForegroundServiceType())
    }

    /** Android 15 (API 35+) typed FGS timeout callback (including `dataSync` timeout). */
    override fun onTimeout(startId: Int, fgsType: Int) {
        handleForegroundTimeout(startId, fgsType)
    }

    internal fun handleForegroundTimeout(startId: Int, fgsType: Int) {
        android.util.Log.i("CanicodeShare", "onTimeout startId=$startId fgsType=$fgsType")
        val session = attached ?: current
        ShareRecoveryStore.recordInterruption(this, REASON_FGS_TIMEOUT, fgsType)
        val scheduled = recoveryScheduler.scheduleRecovery(this, REASON_FGS_TIMEOUT, fgsType)
        if (session != null) {
            session.stop(REASON_FGS_TIMEOUT, recoveryScheduled = scheduled)
        }
        attached = null
        stopForegroundCompat()
        stopSelf(startId)
    }

    override fun onDestroy() {
        attached?.stop("service_destroyed")
        super.onDestroy()
    }

    internal fun stopForegroundCompat() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            stopForeground(STOP_FOREGROUND_REMOVE)
        } else {
            @Suppress("DEPRECATION")
            stopForeground(true)
        }
    }

    private fun activeForegroundServiceType(): Int =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
        } else {
            0
        }

    private fun notification(session: Session, label: String?): Notification {
        val stop = PendingIntent.getService(
            this,
            session.id,
            Intent(this, AndroidShareService::class.java).setAction(STOP).putExtra(EXTRA_ID, session.id),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        return NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(android.R.drawable.stat_sys_upload)
            .setContentTitle("Sharing this phone")
            .setContentText(if (label.isNullOrBlank()) "Android wireless debugging" else "Thread: $label")
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .setWhen(minOf(session.expires, System.currentTimeMillis() + session.deadline - SystemClock.elapsedRealtime()))
            .setUsesChronometer(true)
            .setChronometerCountDown(true)
            .setDeleteIntent(stop)
            .addAction(0, "Stop sharing", stop)
            .build()
    }

    private class Session(
        val id: Int,
        activity: Activity,
        val monitor: ShareNetworkMonitor,
        val query: ShareQuery,
        val approved: EligibilityDecision.Eligible,
        val expires: Long,
        val deadline: Long,
        val request: Request,
        val client: (Network, SharePolicy) -> WebSocket.Factory,
        val evaluate: (ShareQuery) -> EligibilityDecision,
        val defaultNetworkProvider: () -> Network?,
        val emit: (ShareEvent) -> Unit,
    ) {
        val main = Handler(Looper.getMainLooper())
        val source = WeakReference(activity)
        val vpn = checkNotNull(defaultNetworkProvider())
        val addresses = monitor.wifiAddresses()
        var service: AndroidShareService? = null
        var discovery: DebugDiscovery? = null
        var relay: VpnBoundShareRelay? = null
        var state = event("pairing")

        val check = object : Runnable {
            override fun run() {
                if (admitted()) {
                    main.postDelayed(this, minOf(1000L, maxOf(1L, deadline - SystemClock.elapsedRealtime())))
                }
            }
        }

        fun admitted(): Boolean {
            if (current !== this) return false
            val decision = evaluate(query)
            when {
                SystemClock.elapsedRealtime() >= deadline ->
                    stop("session_expired", listOf(EligibilityBlocker.SESSION_EXPIRED))
                decision is EligibilityDecision.Blocked -> {
                    val isDoze = monitor.isDeviceIdleMode
                    val scheduled = if (isDoze && service != null) {
                        val svc = service!!
                        ShareRecoveryStore.recordInterruption(svc, REASON_DOZE_INTERRUPTED, svc.activeForegroundServiceType())
                        recoveryScheduler.scheduleRecovery(svc, REASON_DOZE_INTERRUPTED, svc.activeForegroundServiceType())
                    } else {
                        false
                    }
                    stop(
                        reason = if (isDoze) REASON_DOZE_INTERRUPTED else decision.blockers.first().wireCode,
                        blockers = decision.blockers,
                        recoveryScheduled = scheduled,
                    )
                }
                decision != approved || defaultNetworkProvider() != vpn || monitor.wifiAddresses() != addresses ->
                    stop("network_replaced")
                else -> return true
            }
            return false
        }

        fun attach(owner: AndroidShareService) {
            service = owner
            if (!admitted()) return
            if (!source.get().visible()) {
                stop("app_not_visible")
                return
            }
            try {
                val fgsType = owner.activeForegroundServiceType()
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    owner.startForeground(NOTIFICATION, owner.notification(this, null), fgsType)
                } else {
                    owner.startForeground(NOTIFICATION, owner.notification(this, null))
                }
            } catch (_: RuntimeException) {
                stop("foreground_unavailable")
                return
            }
            ShareRecoveryStore.clear(owner)
            discovery = DebugDiscovery(owner, approved.physicalWifiNetworkId, addresses) { endpoint ->
                if (!admitted()) return@DebugDiscovery
                if (endpoint == null) {
                    stop("wireless_debugging_unavailable")
                    return@DebugDiscovery
                }
                val transport = VpnBoundShareRelay(client(vpn, query.policy), deadline, ::update, { stop(it) })
                relay = transport
                transport.start(endpoint, request, ::admitted)
            }
            discovery?.start()
        }

        fun update(lifecycle: String, label: String?) {
            if (!admitted()) return
            val owner = service ?: return
            try {
                owner.getSystemService(NotificationManager::class.java)
                    .notify(NOTIFICATION, owner.notification(this, label))
            } catch (_: SecurityException) {
                stop("notification_visibility_denied", listOf(EligibilityBlocker.NOTIFICATION_VISIBILITY_DENIED))
                return
            }
            state = event(lifecycle, expires)
            emit(state)
        }

        fun stop(
            reason: String,
            blockers: List<EligibilityBlocker> = emptyList(),
            recoveryScheduled: Boolean = false,
        ): ShareEvent {
            if (current !== this) return state
            relay?.cancel()
            relay = null
            current = null
            monitor.onChange = null
            monitor.onDozeChanged = null
            main.removeCallbacksAndMessages(null)
            discovery?.cancel()
            discovery = null
            service?.apply {
                attached = null
                stopForegroundCompat()
                stopSelf()
            }
            service = null
            state = event("not_sharing", reason = reason, blockers = blockers, recoveryScheduled = recoveryScheduled)
            emit(state)
            return state
        }
    }

    companion object {
        const val CHANNEL = "android-device-sharing"
        const val REASON_FGS_TIMEOUT = "fgs_timeout"
        const val REASON_DOZE_INTERRUPTED = "doze_interrupted"
        private const val NOTIFICATION = 0x413442
        private const val EXTRA_ID = "grant"
        private const val START = "dev.canicode.androidshare.START"
        private const val STOP = "dev.canicode.androidshare.STOP"
        private var nextId = 0
        private var current: Session? = null

        @Volatile
        internal var recoveryScheduler: ShareRecoveryScheduler = WorkManagerShareRecoveryScheduler

        fun createChannel(context: Context) {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
            context.getSystemService(NotificationManager::class.java).createNotificationChannel(
                NotificationChannel(CHANNEL, "Android device sharing", NotificationManager.IMPORTANCE_LOW),
            )
        }

        fun notificationFallbackState(context: Context): NotificationFallbackState {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
                return NotificationFallbackState.UNSUPPORTED_API
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
                ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
            ) {
                return NotificationFallbackState.PERMISSION_DENIED
            }
            val manager = context.getSystemService(NotificationManager::class.java)
            if (!manager.areNotificationsEnabled()) {
                return NotificationFallbackState.APP_NOTIFICATIONS_DISABLED
            }
            val channel = manager.getNotificationChannel(CHANNEL)
                ?: return NotificationFallbackState.CHANNEL_BLOCKED
            val groupBlocked = channel.group?.let { manager.getNotificationChannelGroup(it)?.isBlocked } == true
            if (channel.importance < NotificationManager.IMPORTANCE_LOW || groupBlocked) {
                return NotificationFallbackState.CHANNEL_BLOCKED
            }
            return NotificationFallbackState.VISIBLE
        }

        fun notificationsVisible(context: Context): Boolean =
            notificationFallbackState(context) == NotificationFallbackState.VISIBLE

        fun start(
            activity: Activity?,
            monitor: ShareNetworkMonitor,
            query: ShareQuery,
            serverWsUrl: String,
            authToken: String?,
            client: (Network, SharePolicy) -> WebSocket.Factory = ::shareClient,
            evaluate: (ShareQuery) -> EligibilityDecision = monitor::evaluate,
            defaultNetworkProvider: () -> Network? = { monitor.defaultNetwork },
            emit: (ShareEvent) -> Unit,
        ): ShareEvent {
            current?.let { return it.state }
            val decision = evaluate(query)
            if (decision !is EligibilityDecision.Eligible) {
                return event("not_sharing", reason = decision.blockers.first().wireCode, blockers = decision.blockers)
            }
            if (activity == null || !activity.visible()) {
                return event("not_sharing", reason = "app_not_visible")
            }
            val expires = checkNotNull(query.grant.expiresAtEpochMs)
            val remaining = expires - System.currentTimeMillis()
            if (remaining !in 1..3_600_000L) {
                return event("not_sharing", reason = "invalid_duration")
            }
            val request = shareRequest(query.policy, serverWsUrl, authToken)
                ?.newBuilder()
                ?.header("x-canicode-share-grant-expires-at", java.time.Instant.ofEpochMilli(expires).toString())
                ?.build() ?: return event("not_sharing", reason = "invalid_media_ticket")
            val session = Session(
                ++nextId,
                activity,
                monitor,
                query,
                decision,
                expires,
                SystemClock.elapsedRealtime() + remaining,
                request,
                client,
                evaluate,
                defaultNetworkProvider,
                emit,
            )
            current = session
            monitor.onChange = { session.admitted() }
            monitor.onDozeChanged = { idle -> if (idle) session.admitted() }
            val intent = Intent(activity, AndroidShareService::class.java)
                .setAction(START)
                .putExtra(EXTRA_ID, session.id)
            try {
                ContextCompat.startForegroundService(activity, intent)
            } catch (_: RuntimeException) {
                return session.stop("foreground_unavailable")
            }
            session.main.postDelayed(session.check, minOf(1000L, remaining))
            session.main.postDelayed({ if (session.service == null) session.stop("start_timeout") }, 5_000)
            emit(session.state)
            return session.state
        }

        fun stop(reason: String): ShareEvent =
            current?.stop(reason) ?: event("not_sharing", reason = reason)

        fun detach(monitor: ShareNetworkMonitor) {
            current?.takeIf { it.monitor === monitor }?.stop("module_destroyed")
            monitor.close()
        }
    }
}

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
import java.lang.ref.WeakReference
import okhttp3.Request
import okhttp3.WebSocket

internal typealias ShareEvent = Map<String, Any?>

private fun event(
  lifecycle: String,
  expires: Long? = null,
  reason: String? = null,
  blockers: List<EligibilityBlocker> = emptyList(),
): ShareEvent = mapOf(
  "lifecycleState" to lifecycle,
  "blockers" to blockers.map { it.wireCode },
  "activeSessionExpiresAtEpochMs" to expires,
  "reason" to reason,
)

private fun Activity?.visible() = this != null && !isFinishing && !isDestroyed && hasWindowFocus()

/** A start intent is only a rendezvous with an in-memory grant; it never carries a ticket. */
class AndroidShareService : Service() {
  private var attached: Session? = null

  override fun onBind(intent: Intent?) = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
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

  override fun onDestroy() {
    attached?.stop("service_destroyed")
    super.onDestroy()
  }

  private fun notification(session: Session, label: String?): Notification {
    val stop = PendingIntent.getService(
      this, session.id, Intent(this, AndroidShareService::class.java).setAction(STOP).putExtra(EXTRA_ID, session.id),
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
    val emit: (ShareEvent) -> Unit,
  ) {
    val main = Handler(Looper.getMainLooper())
    val source = WeakReference(activity)
    val vpn = checkNotNull(monitor.defaultNetwork)
    val addresses = monitor.wifiAddresses()
    var service: AndroidShareService? = null
    var discovery: DebugDiscovery? = null
    var relay: VpnBoundShareRelay? = null
    var state = event("pairing")

    // Keyguard listeners require a privileged permission. Recheck even without screen broadcasts,
    // and cap wall-clock expiry with elapsed realtime so moving the clock back cannot renew a grant.
    val check = object : Runnable {
      override fun run() {
        if (admitted()) main.postDelayed(this, minOf(1000L, deadline - SystemClock.elapsedRealtime()))
      }
    }

    fun admitted(): Boolean {
      if (current !== this) return false
      val decision = monitor.evaluate(query)
      when {
        SystemClock.elapsedRealtime() >= deadline -> stop("session_expired", listOf(EligibilityBlocker.SESSION_EXPIRED))
        decision is EligibilityDecision.Blocked -> stop(decision.blockers.first().wireCode, decision.blockers)
        decision != approved || monitor.defaultNetwork != vpn || monitor.wifiAddresses() != addresses -> stop("network_replaced")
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
        owner.startForeground(
          NOTIFICATION, owner.notification(this, null), ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE,
        )
      } catch (_: RuntimeException) {
        stop("foreground_unavailable")
        return
      }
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
        owner.getSystemService(NotificationManager::class.java).notify(NOTIFICATION, owner.notification(this, label))
      } catch (_: SecurityException) {
        stop("notification_visibility_denied", listOf(EligibilityBlocker.NOTIFICATION_VISIBILITY_DENIED))
        return
      }
      state = event(lifecycle, expires)
      emit(state)
    }

    fun stop(reason: String, blockers: List<EligibilityBlocker> = emptyList()): ShareEvent {
      if (current !== this) return state
      relay?.cancel()
      relay = null
      current = null
      monitor.onChange = null
      main.removeCallbacksAndMessages(null)
      discovery?.cancel()
      discovery = null
      service?.apply {
        attached = null
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
      }
      service = null
      state = event("not_sharing", reason = reason, blockers = blockers)
      emit(state)
      return state
    }
  }

  internal companion object {
    private const val CHANNEL = "android-device-sharing"
    private const val NOTIFICATION = 0x413442
    private const val EXTRA_ID = "grant"
    private const val START = "dev.canicode.androidshare.START"
    private const val STOP = "dev.canicode.androidshare.STOP"
    private var nextId = 0
    private var current: Session? = null

    fun createChannel(context: Context) {
      context.getSystemService(NotificationManager::class.java).createNotificationChannel(
        NotificationChannel(CHANNEL, "Android device sharing", NotificationManager.IMPORTANCE_LOW),
      )
    }

    fun notificationsVisible(context: Context): Boolean {
      if (Build.VERSION.SDK_INT < 30) return false
      if (Build.VERSION.SDK_INT >= 33 &&
        ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
      ) return false
      val manager = context.getSystemService(NotificationManager::class.java)
      val channel = manager.getNotificationChannel(CHANNEL) ?: return false
      return manager.areNotificationsEnabled() && channel.importance >= NotificationManager.IMPORTANCE_LOW &&
        (channel.group == null || manager.getNotificationChannelGroup(channel.group)?.isBlocked == false)
    }

    fun start(
      activity: Activity?,
      monitor: ShareNetworkMonitor,
      query: ShareQuery,
      serverWsUrl: String,
      authToken: String?,
      client: (Network, SharePolicy) -> WebSocket.Factory = ::shareClient,
      emit: (ShareEvent) -> Unit,
    ): ShareEvent {
      current?.let { return it.state }
      val decision = monitor.evaluate(query)
      if (decision !is EligibilityDecision.Eligible) {
        return event("not_sharing", reason = decision.blockers.first().wireCode, blockers = decision.blockers)
      }
      if (activity == null || !activity.visible()) return event("not_sharing", reason = "app_not_visible")
      val expires = checkNotNull(query.grant.expiresAtEpochMs)
      val remaining = expires - System.currentTimeMillis()
      if (remaining !in 1..3_600_000L) {
        return event("not_sharing", reason = "invalid_duration")
      }
      val request = shareRequest(query.policy, serverWsUrl, authToken)
        ?: return event("not_sharing", reason = "invalid_media_ticket")
      val session = Session(
        ++nextId, activity, monitor, query, decision, expires, SystemClock.elapsedRealtime() + remaining,
        request, client, emit,
      )
      current = session
      monitor.onChange = { session.admitted() }
      val intent = Intent(activity, AndroidShareService::class.java).setAction(START).putExtra(EXTRA_ID, session.id)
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

    fun stop(reason: String): ShareEvent = current?.stop(reason) ?: event("not_sharing", reason = reason)

    fun detach(monitor: ShareNetworkMonitor) {
      current?.takeIf { it.monitor === monitor }?.stop("module_destroyed")
      monitor.close()
    }
  }
}

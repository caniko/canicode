package dev.canicode.androidshare

import android.Manifest
import android.app.Activity
import android.app.Application
import android.app.KeyguardManager
import android.app.Notification
import android.app.NotificationManager
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.IpPrefix
import android.net.LinkAddress
import android.net.LinkProperties
import android.net.Network
import android.net.NetworkCapabilities
import android.net.RouteInfo
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.os.Looper
import android.provider.Settings
import java.io.DataInputStream
import java.net.InetAddress
import java.net.Proxy
import java.net.ServerSocket
import java.net.Socket
import java.net.UnknownHostException
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import javax.net.SocketFactory
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.Buffer
import okio.ByteString
import okio.ByteString.Companion.encodeUtf8
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowNetwork
import org.robolectric.shadows.ShadowNetworkCapabilities
import org.robolectric.util.ReflectionHelpers.callConstructor
import org.robolectric.util.ReflectionHelpers.ClassParameter.from

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36], manifest = Config.NONE)
class AndroidShareServiceTest {
  private val app: Application = RuntimeEnvironment.getApplication()
  private val main = shadowOf(Looper.getMainLooper())
  private val keyguard = shadowOf(app.getSystemService(KeyguardManager::class.java))
  private val notifications = app.getSystemService(NotificationManager::class.java)
  private val nsd = shadowOf(app.getSystemService(NsdManager::class.java))
  private val activity = Robolectric.buildActivity(Activity::class.java)
  private val monitor = ShareNetworkMonitor(app)
  private val wifi = ShadowNetwork.newInstance(101)
  private val vpn = ShadowNetwork.newInstance(102)
  private val physical = monitor.physicalCallback
  private val default = monitor.defaultCallback
  private val policy = SharePolicy("10.12.0.2", "10.12.0.1", "https://wg.example.org")
  private val url = "wss://wg.example.org/api/android-share"
  private val events = mutableListOf<ShareEvent>()
  private val ws = RecordingWebSocket()
  private var peer: Socket? = null
  private lateinit var service: AndroidShareService

  private fun grant(ms: Long = 60_000) = ShareQuery(
    policy, policy.origin, ShareGrantSnapshot(true, System.currentTimeMillis() + ms),
  )

  @Before fun setup() {
    activity.setup().windowFocusChanged(true)
    shadowOf(app).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
    shadowOf(notifications).setNotificationsEnabled(true)
    Settings.Global.putInt(app.contentResolver, Settings.Global.AIRPLANE_MODE_ON, 1)
    shadowOf(app.getSystemService(ConnectivityManager::class.java)).setNetworkCallbacksEnabled(false)
    monitor.start()
    main.idle()
    shadowOf(app).clearStartedServices()
  }

  @After fun cleanup() {
    AndroidShareService.detach(monitor)
    peer?.close()
    activity.pause().stop().destroy()
  }

  private fun caps(isVpn: Boolean, metered: Boolean = false) = ShadowNetworkCapabilities.newInstance().apply {
    val shadow = shadowOf(this)
    shadow.addTransportType(if (isVpn) NetworkCapabilities.TRANSPORT_VPN else NetworkCapabilities.TRANSPORT_WIFI)
    shadow.addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
    shadow.addCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
    shadow.addCapability(NetworkCapabilities.NET_CAPABILITY_NOT_SUSPENDED)
    if (isVpn) shadow.removeCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)
    else shadow.addCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)
    if (!metered) shadow.addCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)
  }

  private fun links(isVpn: Boolean) = LinkProperties().apply {
    val address = InetAddress.getByName(if (isVpn) policy.phoneAddress else "192.168.1.5")
    setLinkAddresses(listOf(callConstructor(LinkAddress::class.java,
      from(InetAddress::class.java, address), from(Int::class.javaPrimitiveType!!, 24))))
    if (isVpn) addRoute(callConstructor(RouteInfo::class.java,
      from(IpPrefix::class.java, IpPrefix(InetAddress.getByName(policy.proxyAddress), 32)),
      from(InetAddress::class.java, null), from(String::class.java, null)))
  }

  private fun observe(callback: ConnectivityManager.NetworkCallback, network: Network, isVpn: Boolean) {
    callback.onAvailable(network)
    callback.onBlockedStatusChanged(network, false)
    callback.onCapabilitiesChanged(network, caps(isVpn))
    callback.onLinkPropertiesChanged(network, links(isVpn))
  }

  private fun eligible() {
    observe(physical, wifi, false)
    observe(default, vpn, true)
    assertEquals(EligibilityDecision.Eligible(wifi.networkHandle, vpn.networkHandle), monitor.evaluate(grant()))
  }

  @Test fun requiresBothCallbacksAndBlockedStatusForTheSameIdentityAndStream() {
    physical.onAvailable(wifi)
    physical.onCapabilitiesChanged(wifi, caps(false))
    physical.onBlockedStatusChanged(wifi, false)
    observe(default, vpn, true)
    assertTrue(EligibilityBlocker.UNKNOWN_NETWORK_STATE in monitor.evaluate(grant()).blockers)
    physical.onLinkPropertiesChanged(wifi, links(false))
    assertTrue(monitor.evaluate(grant()).eligible)
    val replacement = ShadowNetwork.newInstance(103)
    shadowOf(app.getSystemService(ConnectivityManager::class.java)).apply {
      setNetworkCapabilities(replacement, caps(true))
      setLinkProperties(replacement, links(true))
    }
    default.onAvailable(replacement)
    assertFalse(monitor.evaluate(grant()).eligible)
    default.onCapabilitiesChanged(replacement, caps(true))
    default.onLinkPropertiesChanged(vpn, links(true))
    default.onBlockedStatusChanged(vpn, false)
    default.onLost(vpn)
    assertFalse(monitor.evaluate(grant()).eligible)
    default.onLinkPropertiesChanged(replacement, links(true))
    assertFalse(monitor.evaluate(grant()).eligible)
    default.onBlockedStatusChanged(replacement, false)
    assertEquals(EligibilityDecision.Eligible(wifi.networkHandle, replacement.networkHandle), monitor.evaluate(grant()))
    physical.onAvailable(replacement)
    assertTrue(EligibilityBlocker.UNKNOWN_NETWORK_STATE in monitor.evaluate(grant()).blockers)
    physical.onLost(replacement)
    default.onAvailable(wifi)
    assertFalse(monitor.evaluate(grant()).eligible)
  }

  private fun start(query: ShareQuery = grant()): ShareEvent = AndroidShareService.start(
    activity.get(), monitor, query, url, "one-use-ticket", { network, _ ->
      assertSame(vpn, network)
      ws
    },
  ) {
    if (it["lifecycleState"] == "not_sharing" && ws.opened) assertTrue("cancel before emit", ws.cancelled)
    events.add(it)
  }

  @Test fun deniedNotificationPermissionAndBlockedChannelRefuseEvenAnUnlockedStart() {
    eligible()
    shadowOf(app).denyPermissions(Manifest.permission.POST_NOTIFICATIONS)
    assertEquals("notification_visibility_denied", start()["reason"])
    shadowOf(app).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
    shadowOf(notifications).setNotificationsEnabled(false)
    assertEquals("notification_visibility_denied", start()["reason"])
    shadowOf(notifications).setNotificationsEnabled(true)
    notifications.deleteNotificationChannel(notifications.notificationChannels.single().id)
    assertEquals("notification_visibility_denied", start()["reason"])
    assertNull(shadowOf(app).nextStartedService)
  }

  @Test fun lockedBackgroundAndExcessiveGrantsNeverLaunch() {
    eligible()
    keyguard.setIsDeviceLocked(true)
    assertEquals("phone_locked", start()["reason"])
    keyguard.setIsDeviceLocked(false)
    assertEquals("session_expired", start(grant(-1))["reason"])
    assertEquals("invalid_duration", start(grant(3_700_000))["reason"])
    activity.windowFocusChanged(false)
    assertEquals("app_not_visible", start()["reason"])
    assertNull(shadowOf(app).nextStartedService)
  }

  @Test fun expiredPendingLaunchCannotBeConsumedByALateService() {
    eligible()
    start(grant(500))
    val intent = shadowOf(app).nextStartedService
    main.idleFor(500, TimeUnit.MILLISECONDS)
    assertEquals("session_expired", events.last()["reason"])
    service = Robolectric.buildService(AndroidShareService::class.java).create().get()
    service.onStartCommand(intent, 0, 1)
    assertNull(shadowOf(service).lastForegroundNotification)
    assertFalse(ws.opened)
  }

  @Test fun noRestartOrAdmissionAfterALockBetweenRequestAndServiceStart() {
    eligible()
    start()
    keyguard.setKeyguardLocked(true)
    service = Robolectric.buildService(AndroidShareService::class.java).create().get()
    assertEquals(Service.START_NOT_STICKY, service.onStartCommand(shadowOf(app).nextStartedService, 0, 1))
    assertEquals("phone_locked", events.last()["reason"])
    assertNull(shadowOf(service).lastForegroundNotification)
    assertEquals(Service.START_NOT_STICKY, service.onStartCommand(null, 0, 2))
    assertFalse(ws.opened)
  }

  @Suppress("DEPRECATION")
  private fun advertisement(port: Int) = NsdServiceInfo().apply {
    serviceType = "_adb-tls-connect._tcp."
    serviceName = "adb-phone-random"
    host = InetAddress.getByName("192.168.1.5")
    this.port = port
    network = wifi
  }

  @Test fun onlyLocalDynamicConnectAdvertisementsCanSelectLoopback() {
    val addresses = listOf("192.168.1.5")
    fun endpoint(info: NsdServiceInfo) = localDebugEndpoint(info, wifi.networkHandle, addresses)
    assertEquals("127.0.0.1", endpoint(advertisement(43127))!!.address.hostAddress)
    assertNull(endpoint(advertisement(5555)))
    assertNull(endpoint(advertisement(5037)))
    assertNull(endpoint(advertisement(43127).apply { serviceType = "_adb-tls-pairing._tcp." }))
    assertNull(endpoint(advertisement(43127).apply { network = vpn }))
    assertNull(localDebugEndpoint(advertisement(43127), wifi.networkHandle, listOf("192.168.1.6")))
  }

  private fun running(ms: Long = 60_000): Socket {
    eligible()
    assertEquals("pairing", start(grant(ms))["lifecycleState"])
    val intent = shadowOf(app).nextStartedService
    assertFalse(intent.toUri(0).contains("one-use-ticket"))
    service = Robolectric.buildService(AndroidShareService::class.java).create().get()
    assertEquals(Service.START_NOT_STICKY, service.onStartCommand(intent, 0, 1))
    assertEquals(ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE, service.foregroundServiceType)
    val listener = nsd.getDiscoveryListeners("_adb-tls-connect._tcp.").orEmpty().single()
    ServerSocket(0, 1, InetAddress.getByName("127.0.0.1")).use { server ->
      server.soTimeout = 3000
      val info = advertisement(server.localPort)
      listener.onServiceFound(info)
      main.idle()
      nsd.getResolveListeners(info).orEmpty().single().onServiceResolved(info)
      main.idle()
      peer = server.accept().apply { soTimeout = 2000 }
    }
    val until = System.nanoTime() + TimeUnit.SECONDS.toNanos(2)
    while (!ws.opened && System.nanoTime() < until) {
      main.idle()
      Thread.yield()
    }
    assertTrue("one VPN WebSocket opened", ws.opened)
    return peer!!
  }

  private fun stopped(reason: String) {
    assertTrue(ws.cancelled)
    assertTrue(shadowOf(service).isForegroundStopped)
    assertEquals("not_sharing", events.last()["lifecycleState"])
    assertEquals(reason, events.last()["reason"])
    assertNull(events.last()["activeSessionExpiresAtEpochMs"])
    ws.listener.onMessage(ws, "late".encodeUtf8())
    ws.listener.onMessage(ws, """{"lifecycleState":"in_use","threadLabel":"late"}""")
    assertEquals(-1, peer!!.getInputStream().read())
    main.idleFor(12, TimeUnit.SECONDS)
    assertTrue(ws.messages.isEmpty())
    assertEquals(1, ws.opens)
    assertEquals(reason, events.last()["reason"])
  }

  @Test fun wifiLossCancelsBothDirectionsBeforeEmittingAndIgnoresRestoration() {
    val local = running()
    val host = packet(0x4e584e43, "host::features=shell_v2")
    ws.listener.onMessage(ws, host.substring(0, 10))
    ws.listener.onMessage(ws, host.substring(10))
    val bytes = ByteArray(host.size)
    DataInputStream(local.getInputStream()).readFully(bytes)
    assertArrayEquals(host.toByteArray(), bytes)
    val upgrade = packet(0x534c5453, "")
    upgrade.write(local.getOutputStream())
    assertEquals(upgrade, ws.messages.poll(2, TimeUnit.SECONDS))
    "opaque".encodeUtf8().write(local.getOutputStream())
    assertEquals("opaque".encodeUtf8(), ws.messages.poll(2, TimeUnit.SECONDS))
    physical.onLost(wifi)
    observe(physical, wifi, false)
    stopped("non_wifi_physical_network")
  }

  @Test fun rejectsArbitraryLoopbackTrafficBeforeAnyLocalWrite() {
    running()
    ws.listener.onMessage(ws, "GET / HTTP/1.1\r\nHost: local\r\n\r\n".encodeUtf8())
    main.idle()
    stopped("invalid_debug_handshake")
  }

  @Test fun localServiceMustProveAnAdbTlsUpgradeBeforeAnyUpload() {
    val local = running()
    val host = packet(0x4e584e43, "host::")
    ws.listener.onMessage(ws, host)
    DataInputStream(local.getInputStream()).readFully(ByteArray(host.size))
    packet(0x4e584e43, "device::").write(local.getOutputStream())
    assertEquals(-1, local.getInputStream().read())
    val until = System.nanoTime() + TimeUnit.SECONDS.toNanos(2)
    while (events.last()["reason"] == null && System.nanoTime() < until) {
      main.idle()
      Thread.yield()
    }
    stopped("not_wireless_debugging")
  }

  @Test fun notificationRevocationCancelsAnActiveSession() {
    running()
    shadowOf(notifications).setNotificationsEnabled(false)
    app.sendBroadcast(Intent(NotificationManager.ACTION_APP_BLOCK_STATE_CHANGED))
    main.idle()
    stopped("notification_visibility_denied")
  }

  @Test fun meteredWifiImmediatelyCancels() {
    running()
    physical.onCapabilitiesChanged(wifi, caps(false, metered = true))
    stopped("metered_wifi")
  }

  @Test fun vpnReplacementDoesNotWaitForOldNetworkLoss() {
    running()
    default.onAvailable(ShadowNetwork.newInstance(105))
    stopped("vpn_missing")
  }

  @Test fun blockedVpnImmediatelyCancels() {
    running()
    default.onBlockedStatusChanged(vpn, true)
    stopped("blocked_or_suspended_network")
  }

  @Test fun airplaneModeObserverImmediatelyCancels() {
    running()
    Settings.Global.putInt(app.contentResolver, Settings.Global.AIRPLANE_MODE_ON, 0)
    main.idle()
    stopped("airplane_mode_off")
  }

  @Test fun screenOffCancelsBeforeKeyguardCatchesUp() {
    running()
    app.sendBroadcast(Intent(Intent.ACTION_SCREEN_OFF))
    main.idle()
    stopped("phone_locked")
  }

  @Test fun lockWithoutScreenBroadcastCancels() {
    running()
    keyguard.setIsDeviceLocked(true)
    main.idleFor(1, TimeUnit.SECONDS)
    stopped("phone_locked")
  }

  @Test fun expiryCannotBeExtendedByASecondStart() {
    running(2500)
    start(grant(60_000))
    main.idleFor(2500, TimeUnit.MILLISECONDS)
    stopped("session_expired")
  }

  @Test fun notificationShowsLiveOwnerCountdownAndStopsWhileActivityIsBackgrounded() {
    running()
    activity.windowFocusChanged(false)
    ws.listener.onMessage(ws, """{"lifecycleState":"in_use","owner":{"threadLabel":"Install check"}}""")
    main.idle()
    val notification = notifications.activeNotifications.single().notification
    assertTrue(notification.flags and Notification.FLAG_ONGOING_EVENT != 0)
    assertTrue(notification.extras.getBoolean(Notification.EXTRA_SHOW_CHRONOMETER))
    assertTrue(notification.extras.getBoolean(Notification.EXTRA_CHRONOMETER_COUNT_DOWN))
    assertEquals("Thread: Install check", notification.extras.getCharSequence(Notification.EXTRA_TEXT).toString())
    val stop = notification.actions.single()
    assertEquals("Stop sharing", stop.title)
    stop.actionIntent.send()
    service.onStartCommand(shadowOf(app).nextStartedService, 0, 2)
    stopped("manual_stop")
  }

  @Test fun socketLossNeverSendsAClosingMessageOrReconnects() {
    running()
    ws.listener.onClosing(ws, 1000, "remote message must not be forwarded")
    assertTrue(ws.cancelled)
    main.idle()
    stopped("socket_lost")
  }

  @Test fun clientUsesOnlyVpnPinnedDnsAndPlatformTlsWithNoRetryOrProxy() {
    val vpnFactory = object : SocketFactory() {
      override fun createSocket(host: String, port: Int) = error("unexpected connect")
      override fun createSocket(host: String, port: Int, address: InetAddress, local: Int) = error("unexpected connect")
      override fun createSocket(host: InetAddress, port: Int) = error("unexpected connect")
      override fun createSocket(host: InetAddress, port: Int, address: InetAddress, local: Int) = error("unexpected connect")
    }
    shadowOf(vpn).setSocketFactory(vpnFactory)
    shadowOf(wifi).setSocketFactory(SocketFactory.getDefault())
    val client = shareClient(vpn, policy)
    assertSame(vpnFactory, client.socketFactory)
    assertNotSame(wifi.socketFactory, client.socketFactory)
    assertSame(Proxy.NO_PROXY, client.proxy)
    assertFalse(client.retryOnConnectionFailure)
    assertFalse(client.followRedirects)
    assertFalse(client.followSslRedirects)
    assertEquals(0, client.pingIntervalMillis)
    assertSame(OkHttpClient().hostnameVerifier, client.hostnameVerifier)
    assertEquals(policy.proxyAddress, client.dns.lookup("wg.example.org").single().hostAddress)
    assertThrows(UnknownHostException::class.java) { client.dns.lookup("other.example.org") }
    val request = shareRequest(policy, url, "a+b")!!
    assertEquals("https", request.url.scheme)
    assertEquals("wg.example.org", request.url.host)
    assertEquals("/api/android-share", request.url.encodedPath)
    assertEquals("a+b", request.url.queryParameter("wsTicket"))
    assertNull(shareRequest(policy, url, null))
    assertNull(shareRequest(policy, url.replace("wss:", "ws:"), "ticket"))
    assertNull(shareRequest(policy, url.replace("wg.", "evil."), "ticket"))
    assertNull(shareRequest(policy, "$url?wsTicket=x&port=5555", null))
    assertEquals(request.url, shareRequest(policy, "$url?wsTicket=a%2Bb", null)!!.url)
  }

  private fun packet(command: Int, text: String): ByteString = Buffer()
    .writeIntLe(command).writeIntLe(0x01000000).writeIntLe(if (command == 0x4e584e43) 1048576 else 0)
    .writeIntLe(text.length)
    .writeIntLe(0).writeIntLe(command.inv()).writeUtf8(text).readByteString()

  private class RecordingWebSocket : WebSocket, WebSocket.Factory {
    lateinit var listener: WebSocketListener
    private lateinit var handshake: Request
    val messages = LinkedBlockingQueue<ByteString>()
    var opens = 0
    val opened get() = opens > 0
    var cancelled = false
    override fun newWebSocket(request: Request, listener: WebSocketListener): WebSocket {
      this.listener = listener
      handshake = request
      opens++
      return this
    }
    override fun request() = handshake
    override fun queueSize() = 0L
    override fun send(bytes: ByteString) = messages.offer(bytes)
    override fun send(text: String) = error("Unexpected text upload")
    override fun close(code: Int, reason: String?) = error("Stop must cancel, not send a close frame")
    override fun cancel() { cancelled = true }
  }
}

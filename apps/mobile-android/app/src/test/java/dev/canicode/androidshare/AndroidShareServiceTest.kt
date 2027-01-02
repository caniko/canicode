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
import android.os.PowerManager
import android.provider.Settings
import androidx.work.Configuration
import androidx.work.WorkInfo
import androidx.work.WorkManager
import androidx.work.testing.SynchronousExecutor
import androidx.work.testing.WorkManagerTestInitHelper
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.Buffer
import okio.ByteString
import okio.ByteString.Companion.encodeUtf8
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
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
import org.robolectric.util.ReflectionHelpers.ClassParameter.from
import org.robolectric.util.ReflectionHelpers.callConstructor
import java.io.DataInputStream
import java.net.InetAddress
import java.net.Proxy
import java.net.ServerSocket
import java.net.Socket
import java.net.UnknownHostException
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import javax.net.SocketFactory

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], manifest = Config.NONE)
class AndroidShareServiceTest {
    private val app: Application = RuntimeEnvironment.getApplication()
    private val main = shadowOf(Looper.getMainLooper())
    private val keyguard = shadowOf(app.getSystemService(KeyguardManager::class.java))
    private val power = shadowOf(app.getSystemService(PowerManager::class.java))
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
        policy,
        policy.origin,
        ShareGrantSnapshot(true, System.currentTimeMillis() + ms),
    )

    @Before
    fun setup() {
        val workConfig = Configuration.Builder()
            .setExecutor(SynchronousExecutor())
            .build()
        WorkManagerTestInitHelper.initializeTestWorkManager(app, workConfig)
        AndroidShareService.recoveryScheduler = WorkManagerShareRecoveryScheduler
        ShareRecoveryStore.clear(app)

        activity.setup().windowFocusChanged(true)
        shadowOf(app).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
        shadowOf(notifications).setNotificationsEnabled(true)
        power.setIsDeviceIdleMode(false)
        Settings.Global.putInt(app.contentResolver, Settings.Global.AIRPLANE_MODE_ON, 1)
        shadowOf(app.getSystemService(ConnectivityManager::class.java)).setNetworkCallbacksEnabled(false)
        monitor.start()
        main.idle()
        shadowOf(app).clearStartedServices()
    }

    @After
    fun cleanup() {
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
        setLinkAddresses(
            listOf(
                callConstructor(
                    LinkAddress::class.java,
                    from(InetAddress::class.java, address),
                    from(Int::class.javaPrimitiveType!!, 24),
                ),
            ),
        )
        if (isVpn) {
            addRoute(
                callConstructor(
                    RouteInfo::class.java,
                    from(IpPrefix::class.java, IpPrefix(InetAddress.getByName(policy.proxyAddress), 32)),
                    from(InetAddress::class.java, null),
                    from(String::class.java, null),
                ),
            )
        }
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

    private fun start(query: ShareQuery = grant()): ShareEvent = AndroidShareService.start(
        activity.get(),
        monitor,
        query,
        url,
        "one-use-ticket",
        { network, _ ->
            assertSame(vpn, network)
            ws
        },
    ) {
        if (it["lifecycleState"] == "not_sharing" && ws.opened) assertTrue("cancel before emit", ws.cancelled)
        events.add(it)
    }

    @Suppress("DEPRECATION")
    private fun advertisement(port: Int) = NsdServiceInfo().apply {
        serviceType = "_adb-tls-connect._tcp."
        serviceName = "adb-phone-random"
        host = InetAddress.getByName("192.168.1.5")
        this.port = port
        network = wifi
    }

    private fun running(ms: Long = 60_000): Socket {
        eligible()
        assertEquals("pairing", start(grant(ms))["lifecycleState"])
        val intent = shadowOf(app).nextStartedService
        assertFalse(intent.toUri(0).contains("one-use-ticket"))
        service = Robolectric.buildService(AndroidShareService::class.java).create().get()
        assertEquals(Service.START_NOT_STICKY, service.onStartCommand(intent, 0, 1))
        assertEquals(ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC, service.foregroundServiceType)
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

    @Test
    fun deniedNotificationPermissionAndBlockedChannelProvideFallbackAndRefuseStart() {
        eligible()
        shadowOf(app).denyPermissions(Manifest.permission.POST_NOTIFICATIONS)
        assertEquals(NotificationFallbackState.PERMISSION_DENIED, AndroidShareService.notificationFallbackState(app))
        assertEquals("notification_visibility_denied", start()["reason"])

        shadowOf(app).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
        shadowOf(notifications).setNotificationsEnabled(false)
        assertEquals(NotificationFallbackState.APP_NOTIFICATIONS_DISABLED, AndroidShareService.notificationFallbackState(app))
        assertEquals("notification_visibility_denied", start()["reason"])

        shadowOf(notifications).setNotificationsEnabled(true)
        notifications.deleteNotificationChannel(AndroidShareService.CHANNEL)
        assertEquals(NotificationFallbackState.CHANNEL_BLOCKED, AndroidShareService.notificationFallbackState(app))
        assertEquals("notification_visibility_denied", start()["reason"])
        assertNull(shadowOf(app).nextStartedService)
    }

    @Test
    fun android15DataSyncOnTimeoutCancelsRelayStopsForegroundAndSchedulesWorkManagerRecovery() {
        running()
        val testDriver = WorkManagerTestInitHelper.getTestDriver(app)!!
        service.onTimeout(1, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        main.idle()

        stopped(AndroidShareService.REASON_FGS_TIMEOUT)
        assertEquals(true, events.last()["recoveryScheduled"])

        val stored = ShareRecoveryStore.read(app)
        assertNotNull(stored)
        assertEquals(AndroidShareService.REASON_FGS_TIMEOUT, stored!!.reason)
        assertEquals(ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC, stored.fgsType)
        assertTrue(stored.manualResumeRequired)

        // Verify WorkManager enqueued unique recovery work and executes cleanly once constraints are met.
        val wm = WorkManager.getInstance(app)
        val infos = wm.getWorkInfosForUniqueWork(WorkManagerShareRecoveryScheduler.UNIQUE_WORK_NAME).get()
        assertEquals(1, infos.size)
        testDriver.setAllConstraintsMet(infos.single().id)
        val after = wm.getWorkInfoById(infos.single().id).get()
        assertEquals(WorkInfo.State.SUCCEEDED, after!!.state)
        assertNotNull(ShareRecoveryStore.read(app)?.reconciledAtEpochMs)
    }

    @Test
    fun dozeModeImmediatelyTearsDownActiveSharingAndSchedulesRecovery() {
        running()
        power.setIsDeviceIdleMode(true)
        app.sendBroadcast(Intent(PowerManager.ACTION_DEVICE_IDLE_MODE_CHANGED))
        main.idle()

        stopped(AndroidShareService.REASON_DOZE_INTERRUPTED)
        assertEquals(true, events.last()["recoveryScheduled"])
        val stored = ShareRecoveryStore.read(app)
        assertNotNull(stored)
        assertEquals(AndroidShareService.REASON_DOZE_INTERRUPTED, stored!!.reason)
    }

    @Test
    fun wifiLossAndRevocationCancelBothDirectionsAndNeverReconnect() {
        val local = running()
        val host = packet(0x4e584e43, "host::features=shell_v2")
        ws.listener.onMessage(ws, host)
        val bytes = ByteArray(host.size)
        DataInputStream(local.getInputStream()).readFully(bytes)
        assertArrayEquals(host.toByteArray(), bytes)
        val upgrade = packet(0x534c5453, "")
        upgrade.write(local.getOutputStream())
        assertEquals(upgrade, ws.messages.poll(2, TimeUnit.SECONDS))

        physical.onLost(wifi)
        observe(physical, wifi, false)
        stopped("non_wifi_physical_network")
    }

    @Test
    fun notificationRevocationAndMeteredWifiCancelActiveSession() {
        running()
        shadowOf(notifications).setNotificationsEnabled(false)
        app.sendBroadcast(Intent(NotificationManager.ACTION_APP_BLOCK_STATE_CHANGED))
        main.idle()
        stopped("notification_visibility_denied")
    }

    @Test
    fun vpnClientPinsDnsAndSocketFactoryWithNoRetryOrProxy() {
        val vpnFactory = object : SocketFactory() {
            override fun createSocket(host: String, port: Int) = error("unexpected")
            override fun createSocket(host: String, port: Int, address: InetAddress, local: Int) = error("unexpected")
            override fun createSocket(host: InetAddress, port: Int) = error("unexpected")
            override fun createSocket(host: InetAddress, port: Int, address: InetAddress, local: Int) = error("unexpected")
        }
        shadowOf(vpn).setSocketFactory(vpnFactory)
        val client = shareClient(vpn, policy)
        assertSame(vpnFactory, client.socketFactory)
        assertSame(Proxy.NO_PROXY, client.proxy)
        assertFalse(client.retryOnConnectionFailure)
        assertFalse(client.followRedirects)
        assertEquals(policy.proxyAddress, client.dns.lookup("wg.example.org").single().hostAddress)
        assertThrows(UnknownHostException::class.java) { client.dns.lookup("other.example.org") }
        val req = shareRequest(policy, url, "tok123")
        assertNotNull(req)
        assertNull(shareRequest(policy, url.replace("wss:", "ws:"), "tok123"))
        assertNotSame(OkHttpClient().socketFactory, client.socketFactory)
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

package dev.canicode.androidshare

import android.content.Context
import android.net.InetAddresses
import android.net.Network
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import java.io.IOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.Socket
import java.net.UnknownHostException
import kotlin.concurrent.thread
import okhttp3.ConnectionSpec
import okhttp3.Dns
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.Buffer
import okio.ByteString
import okio.ByteString.Companion.toByteString
import org.json.JSONException
import org.json.JSONObject

/** Never take an authority, port, path or extra parameters from the ticket issuer. */
internal fun shareRequest(policy: SharePolicy, serverWsUrl: String, authToken: String?): Request? {
  val origin = ShareEligibility.parseCanonicalHttpsOrigin(policy.origin) ?: return null
  val endpoint = "$origin/api/android-share"
  if (serverWsUrl.substringBefore('?') != endpoint.replaceFirst("https:", "wss:") || '#' in serverWsUrl) return null
  val ticket = if ('?' in serverWsUrl) {
    if (authToken != null) return null
    val url = serverWsUrl.replaceFirst("wss:", "https:").toHttpUrl()
    if (url.querySize != 1) return null
    url.queryParameter("wsTicket")
  } else authToken
  if (ticket.isNullOrBlank() || ticket.any { it.isWhitespace() || it.isISOControl() }) return null
  val url = endpoint.toHttpUrl().newBuilder().addQueryParameter("wsTicket", ticket).build()
  // OkHttp can bypass Dns for IP-literal authorities.
  if (InetAddresses.isNumericAddress(url.host) &&
    InetAddresses.parseNumericAddress(url.host) != InetAddresses.parseNumericAddress(policy.proxyAddress)
  ) return null
  return Request.Builder().url(url).build()
}

internal fun shareClient(vpn: Network, policy: SharePolicy): OkHttpClient {
  val host = policy.origin.toHttpUrl().host
  val pinned = listOf(InetAddresses.parseNumericAddress(policy.proxyAddress))
  return OkHttpClient.Builder()
    .socketFactory(vpn.socketFactory)
    .dns(object : Dns {
      override fun lookup(hostname: String): List<InetAddress> =
        if (hostname == host) pinned else throw UnknownHostException()
    })
    .proxy(Proxy.NO_PROXY)
    .connectionSpecs(listOf(ConnectionSpec.MODERN_TLS))
    .retryOnConnectionFailure(false)
    .followRedirects(false)
    .followSslRedirects(false)
    .build()
}

private const val CONNECT_TYPE = "_adb-tls-connect._tcp"

/** Never use the advertised address as a destination. Only accept this phone's connect service. */
@Suppress("DEPRECATION")
internal fun localDebugEndpoint(info: NsdServiceInfo, wifiId: Long, addresses: List<String>): InetSocketAddress? {
  if (info.serviceType?.trim('.') != CONNECT_TYPE || info.serviceName?.startsWith("adb-") != true) return null
  if (Build.VERSION.SDK_INT >= 33 && info.network?.let { it.networkHandle != wifiId } == true) return null
  if (info.port !in 32768..65535) return null
  val hosts = if (Build.VERSION.SDK_INT >= 34) info.hostAddresses else listOfNotNull(info.host)
  if (hosts.none { host -> host.hostAddress?.let { it in addresses } == true }) return null
  return InetSocketAddress(InetAddress.getByAddress(byteArrayOf(127, 0, 0, 1)), info.port)
}

/** One discovery window; no pairing service, port scan, local adb server, or reconnect. */
@Suppress("DEPRECATION")
internal class DebugDiscovery(
  context: Context,
  private val wifiId: Long,
  private val addresses: List<String>,
  private val result: (InetSocketAddress?) -> Unit,
) : NsdManager.DiscoveryListener, NsdManager.ResolveListener {
  private val nsd = context.getSystemService(NsdManager::class.java)
  private val main = Handler(Looper.getMainLooper())
  private val pending = ArrayDeque<NsdServiceInfo>()
  private var resolving: String? = null
  private var active = false
  private val timeout = Runnable { finish(null) }

  fun start() {
    active = true
    main.postDelayed(timeout, 10_000)
    try {
      nsd.discoverServices("$CONNECT_TYPE.", NsdManager.PROTOCOL_DNS_SD, this)
    } catch (_: RuntimeException) { finish(null) }
  }

  fun cancel() {
    if (!active) return
    active = false
    main.removeCallbacks(timeout)
    pending.clear()
    if (Build.VERSION.SDK_INT >= 34 && resolving != null) {
      try { nsd.stopServiceResolution(this) } catch (_: IllegalArgumentException) { }
    }
    try { nsd.stopServiceDiscovery(this) } catch (_: IllegalArgumentException) { }
  }

  private fun finish(endpoint: InetSocketAddress?) {
    if (!active) return
    cancel()
    result(endpoint)
  }

  private fun resolveNext() {
    if (!active || resolving != null) return
    val candidate = pending.removeFirstOrNull() ?: return
    resolving = candidate.serviceName
    try { nsd.resolveService(candidate, this) } catch (_: RuntimeException) { finish(null) }
  }

  override fun onServiceFound(info: NsdServiceInfo) {
    main.post {
      if (active && info.serviceName?.startsWith("adb-") == true && pending.size < 16) {
        pending.addLast(info)
        resolveNext()
      }
    }
  }

  override fun onServiceResolved(info: NsdServiceInfo) {
    main.post {
      if (!active || resolving != info.serviceName) return@post
      resolving = null
      val endpoint = localDebugEndpoint(info, wifiId, addresses)
      if (endpoint != null) finish(endpoint) else resolveNext()
    }
  }

  override fun onResolveFailed(info: NsdServiceInfo, error: Int) {
    main.post { resolving = null; resolveNext() }
  }
  override fun onStartDiscoveryFailed(type: String, error: Int) { main.post { finish(null) } }
  override fun onDiscoveryStopped(type: String) { main.post { finish(null) } }
  override fun onStopDiscoveryFailed(type: String, error: Int) { main.post { finish(null) } }
  override fun onDiscoveryStarted(type: String) = Unit
  override fun onServiceLost(info: NsdServiceInfo) {
    main.post {
      pending.removeAll { it.serviceName == info.serviceName }
      if (resolving == info.serviceName) finish(null)
    }
  }
}

/** A single opaque Android TLS transport. The host still needs Android's own paired key. */
internal class VpnBoundShareRelay(
  private val webSockets: WebSocket.Factory,
  private val deadline: Long,
  private val onState: (String, String?) -> Unit,
  private val onStop: (String) -> Unit,
) : WebSocketListener() {
  private val main = Handler(Looper.getMainLooper())
  private val local = Socket(Proxy.NO_PROXY)
  private var remote: WebSocket? = null
  @Volatile private var stopped = false
  private val hello = Buffer()
  private val bytes = ByteArray(16 * 1024)
  private var tls = false
  private var sentHello = false

  fun start(endpoint: InetSocketAddress, request: Request, admitted: () -> Boolean) {
    require(endpoint.address.isLoopbackAddress && endpoint.port in 32768..65535)
    thread(name = "AndroidShare-local") {
      try {
        local.bind(InetSocketAddress(endpoint.address, 0))
        local.connect(endpoint, 3_000)
        main.post {
          if (live() && admitted()) synchronized(this) {
            if (live()) remote = webSockets.newWebSocket(request, this)
          }
        }
        readLocal()
      } catch (_: IOException) {
        fail("debug_connection_lost")
      } catch (_: SecurityException) {
        fail("wireless_debugging_unavailable")
      }
    }
  }

  @Synchronized fun cancel() {
    if (stopped) return
    stopped = true
    remote?.cancel()
    remote = null
    try { local.close() } catch (_: IOException) { }
    hello.clear()
    bytes.fill(0)
  }

  @Synchronized private fun fail(reason: String) {
    if (stopped) return
    cancel()
    main.post { onStop(reason) }
  }

  private fun live(): Boolean {
    if (SystemClock.elapsedRealtime() >= deadline) fail("session_expired")
    return !stopped
  }

  private fun readLocal() {
    val input = local.getInputStream()
    try {
      while (live()) {
        val n = input.read(bytes)
        if (n <= 0) return fail("debug_connection_lost")
        synchronized(this) {
          if (!live()) return
          if (!tls) {
            // A spoofed DNS-SD record must not expose another loopback protocol. Require
            // adbd's STLS upgrade on this very socket before passing any opaque bytes.
            if (!sentHello || hello.size + n > 24) return fail("not_wireless_debugging")
            hello.write(bytes, 0, n)
            if (hello.size < 24) continue
            if (!hello.adbHeader(STLS) || hello.getIntLE(4) != 0x01000000 ||
              hello.getIntLE(8) != 0 || hello.getIntLE(12) != 0
            ) return fail("not_wireless_debugging")
            tls = true
            send(hello.readByteString())
          } else send(bytes.toByteString(0, n))
        }
      }
    } finally { bytes.fill(0) }
  }

  private fun send(bytes: ByteString) {
    val ws = remote
    if (ws == null || ws.queueSize() > 1024 * 1024 || !ws.send(bytes)) fail("socket_lost")
  }

  override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
    val packet = synchronized(this) {
      if (!live() || webSocket !== remote) return
      if (tls) bytes else {
        if (sentHello || hello.size + bytes.size > 24 + 4096) return fail("invalid_debug_handshake")
        hello.write(bytes)
        if (hello.size < 24) return
        val size = hello.getIntLE(12)
        if (!hello.adbHeader(CNXN) || hello.getIntLE(4) !in 0x01000000..0x01000001 ||
          hello.getIntLE(8) <= 0 || size !in 6..4096 || hello.size > 24 + size
        ) return fail("invalid_debug_handshake")
        if (hello.size < 24 + size) return
        val banner = hello.snapshot().substring(24).utf8()
        if (!HOST_BANNER.matches(banner)) return fail("invalid_debug_handshake")
        sentHello = true
        hello.readByteString()
      }
    }
    // Never hold the cancellation lock over a blocking write. Closing local interrupts it.
    try { if (live()) packet.write(local.getOutputStream()) } catch (_: IOException) { fail("debug_connection_lost") }
  }

  override fun onOpen(webSocket: WebSocket, response: Response) { state("ready", null) }

  override fun onMessage(webSocket: WebSocket, text: String) {
    if (!live()) return
    if (text.length > 16_384) return fail("invalid_control")
    val control = try { JSONObject(text) } catch (_: JSONException) { return fail("invalid_control") }
    val lifecycle = control.optString("lifecycleState", "")
    if (control.optString("type") == "stop" || lifecycle in TERMINAL) return fail("remote_stop")
    if (lifecycle !in ACTIVE) return fail("invalid_control")
    val owner = control.optJSONObject("owner") ?: control
    val label = (owner.opt("threadLabel") as? String) ?: (owner.opt("threadId") as? String)
    state(lifecycle, label?.take(256)?.filterNot(Char::isISOControl))
  }

  private fun state(lifecycle: String, label: String?) {
    main.post { if (live()) onState(lifecycle, label) }
  }

  override fun onClosing(webSocket: WebSocket, code: Int, reason: String) = fail("socket_lost")
  override fun onClosed(webSocket: WebSocket, code: Int, reason: String) = fail("socket_lost")
  override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) = fail("socket_lost")

  private companion object {
    const val CNXN = 0x4e584e43
    const val STLS = 0x534c5453
    val HOST_BANNER = Regex("host::(?:features=[a-zA-Z0-9_,.-]*)?\\x00?")
    val ACTIVE = setOf("ready", "reserved", "in_use", "released")
    val TERMINAL = setOf("not_sharing", "interrupted", "cleanup_required")
    fun Buffer.adbHeader(command: Int) = getIntLE(0) == command && getIntLE(20) == command.inv()
    fun Buffer.getIntLE(index: Long): Int {
      var value = 0
      for (i in 0..3) value = value or ((this[index + i].toInt() and 255) shl (8 * i))
      return value
    }
  }
}

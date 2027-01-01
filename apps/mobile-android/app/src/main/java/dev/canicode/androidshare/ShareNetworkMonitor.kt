package dev.canicode.androidshare

import android.app.KeyguardManager
import android.app.NotificationManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.database.ContentObserver
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.net.RouteInfo
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.provider.Settings
import androidx.core.content.ContextCompat

data class ShareQuery(
    val policy: SharePolicy,
    val pairedOrigin: String?,
    val grant: ShareGrantSnapshot,
)

/** Callback state, admission and service lifecycle all run on the main looper. */
class ShareNetworkMonitor(private val context: Context) {
    private val main = Handler(Looper.getMainLooper())
    private val connectivity = context.getSystemService(ConnectivityManager::class.java)
    private val keyguard = context.getSystemService(KeyguardManager::class.java)
    private val power = context.getSystemService(PowerManager::class.java)
    private var observing = false
    private var screenOff = false
    var onChange: (() -> Unit)? = null
    var onDozeChanged: ((Boolean) -> Unit)? = null

    private class Observation {
        var capabilities: NetworkCapabilitiesSnapshot? = null
        var links: NetworkLinkPropertiesSnapshot? = null
        var blocked: Boolean? = null
    }

    // Keep the two streams separate even when Android reports the same Network to both.
    private val defaults = mutableMapOf<Network, Observation>()
    private val physical = mutableMapOf<Network, Observation>()
    val defaultNetwork: Network? get() = defaults.keys.singleOrNull()
    val isDeviceIdleMode: Boolean get() = power?.isDeviceIdleMode == true

    private fun callback(networks: MutableMap<Network, Observation>) =
        object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                if (!observing) return
                if (networks === defaults) networks.clear()
                networks[network] = Observation()
                onChange?.invoke()
            }

            override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) {
                val observation = networks[network] ?: return
                observation.capabilities = caps.snapshot(network.networkHandle)
                onChange?.invoke()
            }

            override fun onLinkPropertiesChanged(network: Network, links: LinkProperties) {
                val observation = networks[network] ?: return
                observation.links = NetworkLinkPropertiesSnapshot(
                    network.networkHandle,
                    links.linkAddresses.mapNotNull { it.address.hostAddress },
                    links.routes.map { route ->
                        val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                            when (route.type) {
                                RouteInfo.RTN_UNICAST -> RouteType.UNICAST
                                RouteInfo.RTN_THROW -> RouteType.THROW
                                RouteInfo.RTN_UNREACHABLE -> RouteType.UNREACHABLE
                                else -> RouteType.OTHER
                            }
                        } else {
                            RouteType.UNICAST
                        }
                        VpnRoute(route.destination.address.hostAddress.orEmpty(), route.destination.prefixLength, type)
                    },
                )
                onChange?.invoke()
            }

            override fun onBlockedStatusChanged(network: Network, blocked: Boolean) {
                val observation = networks[network] ?: return
                observation.blocked = blocked
                onChange?.invoke()
            }

            override fun onLost(network: Network) {
                if (networks.remove(network) != null) onChange?.invoke()
            }
        }

    val defaultCallback: ConnectivityManager.NetworkCallback = callback(defaults)
    val physicalCallback: ConnectivityManager.NetworkCallback = callback(physical)

    private val airplane = object : ContentObserver(main) {
        override fun onChange(selfChange: Boolean) { onChange?.invoke() }
    }
    private val receiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            when (intent.action) {
                Intent.ACTION_SCREEN_OFF -> screenOff = true
                Intent.ACTION_USER_PRESENT, Intent.ACTION_SCREEN_ON -> screenOff = false
                PowerManager.ACTION_DEVICE_IDLE_MODE_CHANGED -> {
                    onDozeChanged?.invoke(isDeviceIdleMode)
                }
            }
            onChange?.invoke()
        }
    }

    fun start() {
        // Wireless debugging and route types both require Android 11.
        if (observing || Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return
        try {
            AndroidShareService.createChannel(context)
            ContextCompat.registerReceiver(
                context,
                receiver,
                IntentFilter().apply {
                    addAction(Intent.ACTION_SCREEN_OFF)
                    addAction(Intent.ACTION_SCREEN_ON)
                    addAction(Intent.ACTION_USER_PRESENT)
                    addAction(Intent.ACTION_TIME_CHANGED)
                    addAction(PowerManager.ACTION_DEVICE_IDLE_MODE_CHANGED)
                    addAction(NotificationManager.ACTION_APP_BLOCK_STATE_CHANGED)
                    addAction(NotificationManager.ACTION_NOTIFICATION_CHANNEL_BLOCK_STATE_CHANGED)
                },
                ContextCompat.RECEIVER_NOT_EXPORTED,
            )
            context.contentResolver.registerContentObserver(
                Settings.Global.getUriFor(Settings.Global.AIRPLANE_MODE_ON),
                false,
                airplane,
            )
            val request = NetworkRequest.Builder().clearCapabilities()
                .addCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)
                .build()
            connectivity.registerNetworkCallback(request, physicalCallback, main)
            connectivity.registerDefaultNetworkCallback(defaultCallback, main)
            observing = true
        } catch (_: RuntimeException) {
            close()
        }
    }

    fun close() {
        observing = false
        defaults.clear()
        physical.clear()
        onChange?.invoke()
        onChange = null
        onDozeChanged = null
        for (callback in listOf(defaultCallback, physicalCallback)) {
            try {
                connectivity.unregisterNetworkCallback(callback)
            } catch (_: IllegalArgumentException) {
            }
        }
        context.contentResolver.unregisterContentObserver(airplane)
        try {
            context.unregisterReceiver(receiver)
        } catch (_: IllegalArgumentException) {
        }
    }

    fun evaluate(query: ShareQuery): EligibilityDecision {
        val mode = try {
            Settings.Global.getInt(context.contentResolver, Settings.Global.AIRPLANE_MODE_ON, -1)
                .takeIf { it == 0 || it == 1 }
        } catch (_: SecurityException) {
            null
        }
        val state = EligibilitySnapshot(
            airplaneModeOn = mode,
            network = snapshot(),
            isDeviceUnlocked = !screenOff && !isDeviceIdleMode &&
                power.isInteractive && !keyguard.isKeyguardLocked && !keyguard.isDeviceLocked,
            notificationsVisible = AndroidShareService.notificationsVisible(context),
            pairedOrigin = query.pairedOrigin,
            grant = query.grant,
            nowEpochMs = System.currentTimeMillis(),
        )
        return ShareEligibility.evaluate(state, query.policy)
    }

    fun wifiAddresses(): List<String> = physical.values.singleOrNull()?.links?.linkAddresses.orEmpty()

    private fun snapshot(): NetworkObservationSnapshot? {
        if (!observing) return null
        val ids = mutableSetOf<Long>()
        val capabilities = mutableMapOf<Long, NetworkCapabilitiesSnapshot>()
        val links = mutableMapOf<Long, NetworkLinkPropertiesSnapshot>()
        for (stream in listOf(defaults, physical)) {
            for ((network, observation) in stream) {
                val id = network.networkHandle
                val caps = observation.capabilities
                if (stream === defaults && caps?.isNotVpn == true) continue
                if (!ids.add(id)) return null
                val lp = observation.links ?: continue
                if (caps == null || stream === physical && !caps.isNotVpn) continue
                if (stream === defaults && (!caps.hasInternet || caps.hasCaptivePortal)) continue
                capabilities[id] = caps.copy(isBlocked = observation.blocked)
                links[id] = lp
            }
        }
        return NetworkObservationSnapshot(true, ids, capabilities, links)
    }
}

private fun NetworkCapabilities.snapshot(id: Long): NetworkCapabilitiesSnapshot {
    val maxTransport = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.VANILLA_ICE_CREAM) {
        NetworkCapabilities.TRANSPORT_SATELLITE
    } else {
        NetworkCapabilities.TRANSPORT_USB
    }
    return NetworkCapabilitiesSnapshot(
        networkId = id,
        transports = buildSet {
            for (transport in 0..maxTransport) {
                if (!hasTransport(transport)) continue
                add(
                    when (transport) {
                        NetworkCapabilities.TRANSPORT_VPN -> NetworkTransport.VPN
                        NetworkCapabilities.TRANSPORT_WIFI -> NetworkTransport.WIFI
                        else -> NetworkTransport.OTHER
                    },
                )
            }
        },
        hasInternet = hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET),
        isValidated = hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED),
        isNotVpn = hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN),
        isNotMetered = hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED),
        hasCaptivePortal = hasCapability(NetworkCapabilities.NET_CAPABILITY_CAPTIVE_PORTAL),
        isNotSuspended = hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_SUSPENDED),
    )
}

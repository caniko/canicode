package dev.canicode.androidshare

import android.os.Handler
import android.os.Looper
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class AndroidShareModule : Module() {
  private val main = Handler(Looper.getMainLooper())
  private val monitor by lazy {
    ShareNetworkMonitor(checkNotNull(appContext.reactContext).applicationContext)
  }

  override fun definition() = ModuleDefinition {
    Name("T3AndroidShare")
    Events("onStateChange")

    OnCreate { main.post { monitor.start() } }
    OnDestroy { main.post { AndroidShareService.detach(monitor) } }

    AsyncFunction("getEligibility") { params: Map<String, Any?>? ->
      val decision = monitor.evaluate(params.orEmpty().query())
      val match = decision as? EligibilityDecision.Eligible
      mapOf(
        "eligible" to decision.eligible,
        "blockers" to decision.blockers.map { it.wireCode },
        "physicalWifiNetworkId" to match?.physicalWifiNetworkId,
        "vpnNetworkId" to match?.vpnNetworkId,
      )
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("startSharing") { params: Map<String, Any?> ->
      AndroidShareService.start(
        appContext.currentActivity,
        monitor,
        params.query(starting = true),
        params["serverWsUrl"] as? String ?: "",
        params["authToken"] as? String,
      ) { sendEvent("onStateChange", it) }
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("stopSharing") { reason: String? ->
      AndroidShareService.stop(reason ?: "manual_stop")
    }.runOnQueue(Queues.MAIN)
  }
}

private fun Map<String, Any?>.query(starting: Boolean = false): ShareQuery {
  val policy = this["policy"] as? Map<*, *>
  return ShareQuery(
    SharePolicy(
      phoneAddress = policy?.get("phoneAddress") as? String ?: "",
      proxyAddress = policy?.get("proxyAddress") as? String ?: "",
      origin = policy?.get("origin") as? String ?: "",
    ),
    this["pairedOrigin"] as? String,
    ShareGrantSnapshot(starting || this["granted"] == true, (this["expiresAtEpochMs"] as? Number)?.toLong()),
  )
}

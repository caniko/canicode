package dev.canicode.androidshare

/**
 * Pure, deterministic phone-side eligibility reducer for Android device sharing over WireGuard.
 *
 * This file intentionally has zero Android framework dependencies (`android.*`) and performs no
 * I/O or DNS resolution. Callers (e.g. `ShareNetworkMonitor`) translate OS callbacks into
 * immutable [EligibilitySnapshot] values and invoke [ShareEligibility.evaluate].
 *
 * Fail-closed invariant: ANY failed, missing, partial, mismatched, or unknown precondition
 * produces [EligibilityDecision.Blocked] with deduplicated, canonically ordered blockers.
 */

enum class NetworkTransport {
  WIFI,
  VPN,
  CELLULAR,
  ETHERNET,
  BLUETOOTH,
  WIFI_AWARE,
  LOWPAN,
  USB,
  THREAD,
  SATELLITE,
  OTHER,
}

enum class RouteType {
  UNICAST,
  THROW,
  UNREACHABLE,
  OTHER,
}

data class VpnRoute(
  val destinationAddress: String,
  val prefixLength: Int,
  val type: RouteType = RouteType.UNICAST,
)

data class NetworkCapabilitiesSnapshot(
  val networkId: Long,
  val transports: Set<NetworkTransport>,
  val hasInternet: Boolean,
  val isValidated: Boolean,
  val isNotVpn: Boolean,
  val isNotMetered: Boolean,
  /**
   * Explicitly tracked so callers can pass Android's `NET_CAPABILITY_TEMPORARILY_NOT_METERED`,
   * while [ShareEligibility.evaluate] strictly gives it ZERO credit.
   */
  val isTemporarilyNotMetered: Boolean = false,
  val hasCaptivePortal: Boolean = false,
  val isNotSuspended: Boolean = true,
  /**
   * Observed blocked status from `onBlockedStatusChanged`. `null` means not yet observed on this
   * snapshot (resolved with [NetworkObservationSnapshot.blockedByNetworkId]; if still `null`,
   * fails closed as [EligibilityBlocker.UNKNOWN_NETWORK_STATE]).
   */
  val isBlocked: Boolean? = null,
  /**
   * Optional VPN underlay network IDs if reported by Android. Absence (`null` or empty) is not
   * itself a conflict; any positive non-Wi-Fi or mismatched underlay evidence fails closed with
   * [EligibilityBlocker.CONFLICTING_VPN_UNDERLAY].
   */
  val underlyingNetworkIds: Set<Long>? = null,
  /**
   * Optional VPN underlay transports if reported by Android. Any transport other than
   * [NetworkTransport.WIFI] is positive evidence of [EligibilityBlocker.CONFLICTING_VPN_UNDERLAY].
   */
  val underlyingTransports: Set<NetworkTransport>? = null,
)

data class NetworkLinkPropertiesSnapshot(
  val networkId: Long,
  val linkAddresses: List<String>,
  val routes: List<VpnRoute>,
)

data class NetworkObservationSnapshot(
  val initialized: Boolean,
  val observedNetworkIds: Set<Long> = emptySet(),
  val capabilitiesByNetworkId: Map<Long, NetworkCapabilitiesSnapshot> = emptyMap(),
  val linkPropertiesByNetworkId: Map<Long, NetworkLinkPropertiesSnapshot> = emptyMap(),
  val blockedByNetworkId: Map<Long, Boolean> = emptyMap(),
)

data class ShareGrantSnapshot(
  val granted: Boolean,
  val expiresAtEpochMs: Long?,
)

data class SharePolicy(
  val phoneAddress: String,
  val proxyAddress: String,
  val origin: String,
)

data class EligibilitySnapshot(
  /** Value of `Settings.Global.AIRPLANE_MODE_ON` (`1` = enabled, `0` = disabled, `null` = unknown). */
  val airplaneModeOn: Int?,
  /** Latest immutable ConnectivityManager callback snapshot (`null` = unavailable/unknown). */
  val network: NetworkObservationSnapshot?,
  /** `true` only when the phone is confirmed unlocked (`KeyguardManager`). `null` = unknown. */
  val isDeviceUnlocked: Boolean?,
  /** `true` only when persistent sharing notifications are allowed and visible. `null` = unknown. */
  val notificationsVisible: Boolean?,
  /** Currently paired Canicode environment HTTPS origin. Must exactly equal [SharePolicy.origin]. */
  val pairedOrigin: String?,
  /** Active user sharing permission and expiry timestamp. */
  val grant: ShareGrantSnapshot?,
  /** Current wall-clock epoch milliseconds used to evaluate [ShareGrantSnapshot.expiresAtEpochMs]. */
  val nowEpochMs: Long?,
)

/**
 * Exhaustive fail-closed eligibility blockers matching `ANDROID_SHARE_ELIGIBILITY_BLOCKERS` in
 * `packages/contracts/src/androidShare.ts`.
 */
enum class EligibilityBlocker(
  val wireCode: String,
  val message: String,
  val actionLabel: String? = null,
) {
  AIRPLANE_MODE_OFF(
    wireCode = "airplane_mode_off",
    message = "Enable airplane mode with Wi-Fi on before sharing this phone.",
  ),
  NON_WIFI_PHYSICAL_NETWORK(
    wireCode = "non_wifi_physical_network",
    message = "Connect over Wi-Fi as the sole physical network.",
  ),
  UNVALIDATED_NETWORK(
    wireCode = "unvalidated_network",
    message = "Active Wi-Fi network has not passed internet validation.",
  ),
  METERED_WIFI(
    wireCode = "metered_wifi",
    message = "Active Wi-Fi network is marked metered.",
  ),
  CAPTIVE_PORTAL(
    wireCode = "captive_portal",
    message = "Active Wi-Fi network requires captive-portal sign-in.",
  ),
  BLOCKED_OR_SUSPENDED_NETWORK(
    wireCode = "blocked_or_suspended_network",
    message = "Active network is blocked or suspended.",
  ),
  CELLULAR_OR_ALTERNATE_UPSTREAM_PRESENT(
    wireCode = "cellular_or_alternate_upstream_present",
    message = "Cellular or another non-Wi-Fi upstream network is active.",
  ),
  MULTIPLE_PHYSICAL_INTERNET_PATHS(
    wireCode = "multiple_physical_internet_paths",
    message = "Multiple physical internet paths are active.",
  ),
  VPN_MISSING(
    wireCode = "vpn_missing",
    message = "WireGuard VPN tunnel is not active.",
  ),
  VPN_MISSING_PHONE_ADDRESS(
    wireCode = "vpn_missing_phone_address",
    message = "WireGuard VPN interface is missing the configured phone address.",
  ),
  VPN_ROUTES_MISSING_PROXY_ADDRESS(
    wireCode = "vpn_routes_missing_proxy_address",
    message = "WireGuard VPN routes do not cover the configured proxy address.",
  ),
  CONFLICTING_VPN_UNDERLAY(
    wireCode = "conflicting_vpn_underlay",
    message = "VPN underlay conflicts with the required Wi-Fi transport.",
  ),
  UNKNOWN_NETWORK_STATE(
    wireCode = "unknown_network_state",
    message = "Network eligibility state could not be determined.",
  ),
  PHONE_LOCKED(
    wireCode = "phone_locked",
    message = "Unlock the phone to share it.",
  ),
  NOTIFICATION_VISIBILITY_DENIED(
    wireCode = "notification_visibility_denied",
    message = "Allow persistent sharing notifications so active sessions stay visible.",
  ),
  WRONG_HTTPS_ORIGIN(
    wireCode = "wrong_https_origin",
    message = "${ShareEligibility.WRONG_ORIGIN_ACTION_LABEL} to use the required HTTPS origin.",
    actionLabel = ShareEligibility.WRONG_ORIGIN_ACTION_LABEL,
  ),
  SESSION_UNGRANTED(
    wireCode = "session_ungranted",
    message = "Phone sharing has not been granted.",
  ),
  SESSION_EXPIRED(
    wireCode = "session_expired",
    message = "Sharing session expired; start a new session manually.",
  ),
}

sealed interface EligibilityDecision {
  val eligible: Boolean
  val blockers: List<EligibilityBlocker>

  data class Eligible(
    val physicalWifiNetworkId: Long,
    val vpnNetworkId: Long,
  ) : EligibilityDecision {
    override val eligible: Boolean = true
    override val blockers: List<EligibilityBlocker> = emptyList()
  }

  data class Blocked(
    override val blockers: List<EligibilityBlocker>,
  ) : EligibilityDecision {
    init {
      require(blockers.isNotEmpty()) { "Blocked decision must contain at least one blocker." }
    }

    override val eligible: Boolean = false
  }
}

object ShareEligibility {
  const val WRONG_ORIGIN_ACTION_LABEL: String = "Connect via wg-home"

  private val NON_WIFI_PHYSICAL_TRANSPORTS: Set<NetworkTransport> =
    NetworkTransport.entries.toSet() - setOf(NetworkTransport.WIFI, NetworkTransport.VPN)

  fun evaluate(state: EligibilitySnapshot, policy: SharePolicy): EligibilityDecision {
    val blockers = LinkedHashSet<EligibilityBlocker>()

    evaluateAirplaneMode(state.airplaneModeOn, blockers)
    evaluateAttendanceAndGrant(state, policy, blockers)

    val parsedPhoneIp = parseTunnelIp(policy.phoneAddress)
    val parsedProxyIp = parseTunnelIp(policy.proxyAddress)
    if (parsedPhoneIp == null) {
      blockers.add(EligibilityBlocker.UNKNOWN_NETWORK_STATE)
      blockers.add(EligibilityBlocker.VPN_MISSING_PHONE_ADDRESS)
    }
    if (parsedProxyIp == null) {
      blockers.add(EligibilityBlocker.UNKNOWN_NETWORK_STATE)
      blockers.add(EligibilityBlocker.VPN_ROUTES_MISSING_PROXY_ADDRESS)
    }
    if (parsedPhoneIp != null && parsedProxyIp != null && parsedPhoneIp == parsedProxyIp) {
      blockers.add(EligibilityBlocker.UNKNOWN_NETWORK_STATE)
    }

    val matchedNetworks = evaluateNetworks(
      network = state.network,
      parsedPhoneIp = parsedPhoneIp,
      parsedProxyIp = parsedProxyIp,
      blockers = blockers,
    )

    if (blockers.isNotEmpty() || matchedNetworks == null) {
      if (blockers.isEmpty()) {
        blockers.add(EligibilityBlocker.UNKNOWN_NETWORK_STATE)
      }
      return EligibilityDecision.Blocked(blockers.sortedBy { it.ordinal })
    }

    return EligibilityDecision.Eligible(
      physicalWifiNetworkId = matchedNetworks.first,
      vpnNetworkId = matchedNetworks.second,
    )
  }

  private fun evaluateAirplaneMode(
    airplaneModeOn: Int?,
    blockers: MutableSet<EligibilityBlocker>,
  ) {
    when (airplaneModeOn) {
      1 -> Unit
      null -> {
        blockers.add(EligibilityBlocker.AIRPLANE_MODE_OFF)
        blockers.add(EligibilityBlocker.UNKNOWN_NETWORK_STATE)
      }
      else -> blockers.add(EligibilityBlocker.AIRPLANE_MODE_OFF)
    }
  }

  private fun evaluateAttendanceAndGrant(
    state: EligibilitySnapshot,
    policy: SharePolicy,
    blockers: MutableSet<EligibilityBlocker>,
  ) {
    if (state.isDeviceUnlocked != true) {
      blockers.add(EligibilityBlocker.PHONE_LOCKED)
    }

    if (state.notificationsVisible != true) {
      blockers.add(EligibilityBlocker.NOTIFICATION_VISIBILITY_DENIED)
    }

    val validPolicyOrigin = parseCanonicalHttpsOrigin(policy.origin)
    val validPairedOrigin = state.pairedOrigin?.let(::parseCanonicalHttpsOrigin)
    if (validPolicyOrigin == null) {
      blockers.add(EligibilityBlocker.UNKNOWN_NETWORK_STATE)
      blockers.add(EligibilityBlocker.WRONG_HTTPS_ORIGIN)
    } else if (validPairedOrigin == null || validPairedOrigin != validPolicyOrigin) {
      blockers.add(EligibilityBlocker.WRONG_HTTPS_ORIGIN)
    }

    val grant = state.grant
    if (grant == null || !grant.granted) {
      blockers.add(EligibilityBlocker.SESSION_UNGRANTED)
    } else {
      val expiresAt = grant.expiresAtEpochMs
      val now = state.nowEpochMs
      if (expiresAt == null || expiresAt <= 0L || now == null || now <= 0L || now >= expiresAt) {
        blockers.add(EligibilityBlocker.SESSION_EXPIRED)
      }
    }
  }

  private fun evaluateNetworks(
    network: NetworkObservationSnapshot?,
    parsedPhoneIp: ParsedIp?,
    parsedProxyIp: ParsedIp?,
    blockers: MutableSet<EligibilityBlocker>,
  ): Pair<Long, Long>? {
    if (network == null || !network.initialized) {
      blockers.add(EligibilityBlocker.UNKNOWN_NETWORK_STATE)
      return null
    }

    val validCaps = LinkedHashMap<Long, NetworkCapabilitiesSnapshot>()
    for ((key, caps) in network.capabilitiesByNetworkId) {
      if (key != caps.networkId || caps.transports.isEmpty()) {
        blockers.add(EligibilityBlocker.UNKNOWN_NETWORK_STATE)
        continue
      }
      val hasVpnTransport = NetworkTransport.VPN in caps.transports
      if (hasVpnTransport == caps.isNotVpn) {
        // Contradictory TRANSPORT_VPN vs NET_CAPABILITY_NOT_VPN state.
        blockers.add(EligibilityBlocker.UNKNOWN_NETWORK_STATE)
        continue
      }
      validCaps[key] = caps
    }

    val validLinkProps = LinkedHashMap<Long, NetworkLinkPropertiesSnapshot>()
    for ((key, lp) in network.linkPropertiesByNetworkId) {
      if (key != lp.networkId) {
        blockers.add(EligibilityBlocker.UNKNOWN_NETWORK_STATE)
        continue
      }
      validLinkProps[key] = lp
    }

    // Any observed network ID, link properties entry, or blocked-status entry without matching
    // capabilities is an incomplete callback snapshot -> fail closed.
    val hasPartialObservation =
      network.observedNetworkIds.any { it !in validCaps } ||
        network.linkPropertiesByNetworkId.keys.any { it !in validCaps } ||
        network.blockedByNetworkId.keys.any { it !in validCaps }
    if (hasPartialObservation) {
      blockers.add(EligibilityBlocker.UNKNOWN_NETWORK_STATE)
    }

    val physicalNetworks = validCaps.values.filter { it.isNotVpn }
    val vpnNetworks = validCaps.values.filter { !it.isNotVpn }

    // Any non-Wi-Fi physical transport anywhere (cellular, Ethernet, Bluetooth PAN, USB, satellite,
    // etc.) is forbidden, even if it does not advertise NET_CAPABILITY_INTERNET.
    val hasNonWifiPhysicalTransport = physicalNetworks.any { caps ->
      caps.transports.any { it in NON_WIFI_PHYSICAL_TRANSPORTS }
    }
    if (hasNonWifiPhysicalTransport) {
      blockers.add(EligibilityBlocker.CELLULAR_OR_ALTERNATE_UPSTREAM_PRESENT)
    }

    val physicalWifiId = evaluatePhysicalNetworks(
      physicalNetworks = physicalNetworks,
      blockedByNetworkId = network.blockedByNetworkId,
      blockers = blockers,
    )

    val matchedVpnId = evaluateVpnNetworks(
      vpnNetworks = vpnNetworks,
      validLinkProps = validLinkProps,
      validCaps = validCaps,
      blockedByNetworkId = network.blockedByNetworkId,
      solePhysicalWifiId = physicalWifiId,
      parsedPhoneIp = parsedPhoneIp,
      parsedProxyIp = parsedProxyIp,
      blockers = blockers,
    )

    if (physicalWifiId == null || matchedVpnId == null) {
      return null
    }
    return physicalWifiId to matchedVpnId
  }

  private fun evaluatePhysicalNetworks(
    physicalNetworks: List<NetworkCapabilitiesSnapshot>,
    blockedByNetworkId: Map<Long, Boolean>,
    blockers: MutableSet<EligibilityBlocker>,
  ): Long? {
    val physicalInternetNetworks = physicalNetworks.filter { it.hasInternet }

    if (physicalInternetNetworks.isEmpty()) {
      blockers.add(EligibilityBlocker.NON_WIFI_PHYSICAL_NETWORK)
      // Surface additional Wi-Fi blockers if a physical Wi-Fi network is present without INTERNET
      // (e.g. captive portal or suspended Wi-Fi).
      val nonInternetWifi = physicalNetworks.filter { NetworkTransport.WIFI in it.transports }
      for (wifi in nonInternetWifi) {
        if (wifi.hasCaptivePortal) blockers.add(EligibilityBlocker.CAPTIVE_PORTAL)
        if (!wifi.isValidated) blockers.add(EligibilityBlocker.UNVALIDATED_NETWORK)
        if (!wifi.isNotMetered) blockers.add(EligibilityBlocker.METERED_WIFI)
        val blocked = resolveBlocked(wifi, blockedByNetworkId)
        if (blocked == null) {
          blockers.add(EligibilityBlocker.UNKNOWN_NETWORK_STATE)
        } else if (blocked || !wifi.isNotSuspended) {
          blockers.add(EligibilityBlocker.BLOCKED_OR_SUSPENDED_NETWORK)
        }
      }
      return null
    }

    if (physicalInternetNetworks.size > 1) {
      blockers.add(EligibilityBlocker.MULTIPLE_PHYSICAL_INTERNET_PATHS)
      if (physicalInternetNetworks.none { it.transports == setOf(NetworkTransport.WIFI) }) {
        blockers.add(EligibilityBlocker.NON_WIFI_PHYSICAL_NETWORK)
      }
      return null
    }

    val physical = physicalInternetNetworks.single()
    var physicalValid = true

    if (physical.transports != setOf(NetworkTransport.WIFI)) {
      blockers.add(EligibilityBlocker.NON_WIFI_PHYSICAL_NETWORK)
      physicalValid = false
    }

    if (!physical.isValidated) {
      blockers.add(EligibilityBlocker.UNVALIDATED_NETWORK)
      physicalValid = false
    }

    // Explicitly give ZERO credit for `physical.isTemporarilyNotMetered`.
    if (!physical.isNotMetered) {
      blockers.add(EligibilityBlocker.METERED_WIFI)
      physicalValid = false
    }

    if (physical.hasCaptivePortal) {
      blockers.add(EligibilityBlocker.CAPTIVE_PORTAL)
      physicalValid = false
    }

    val blocked = resolveBlocked(physical, blockedByNetworkId)
    if (blocked == null) {
      blockers.add(EligibilityBlocker.UNKNOWN_NETWORK_STATE)
      physicalValid = false
    } else if (blocked || !physical.isNotSuspended) {
      blockers.add(EligibilityBlocker.BLOCKED_OR_SUSPENDED_NETWORK)
      physicalValid = false
    }

    return if (physicalValid) physical.networkId else null
  }

  private data class VpnEvaluation(
    val networkId: Long,
    val hasPhoneAddress: Boolean,
    val coversProxyAddress: Boolean,
    val hasConflictingUnderlay: Boolean,
    val hasAlternatePhysicalTransport: Boolean,
    val isBlockedOrSuspended: Boolean,
    val hasUnknownBlocked: Boolean,
  ) {
    val isFullyValid: Boolean
      get() =
        hasPhoneAddress &&
          coversProxyAddress &&
          !hasConflictingUnderlay &&
          !hasAlternatePhysicalTransport &&
          !isBlockedOrSuspended &&
          !hasUnknownBlocked
  }

  private fun evaluateVpnNetworks(
    vpnNetworks: List<NetworkCapabilitiesSnapshot>,
    validLinkProps: Map<Long, NetworkLinkPropertiesSnapshot>,
    validCaps: Map<Long, NetworkCapabilitiesSnapshot>,
    blockedByNetworkId: Map<Long, Boolean>,
    solePhysicalWifiId: Long?,
    parsedPhoneIp: ParsedIp?,
    parsedProxyIp: ParsedIp?,
    blockers: MutableSet<EligibilityBlocker>,
  ): Long? {
    if (vpnNetworks.isEmpty()) {
      blockers.add(EligibilityBlocker.VPN_MISSING)
      return null
    }

    // Any VPN capabilities without link properties for the SAME networkId is a partial callback
    // state -> fail closed.
    val hasIncompleteVpn = vpnNetworks.any { it.networkId !in validLinkProps }
    if (hasIncompleteVpn) {
      blockers.add(EligibilityBlocker.UNKNOWN_NETWORK_STATE)
    }

    val completeVpns = vpnNetworks.mapNotNull { caps ->
      validLinkProps[caps.networkId]?.let { lp -> caps to lp }
    }

    if (completeVpns.isEmpty()) {
      blockers.add(EligibilityBlocker.VPN_MISSING)
      return null
    }

    val evaluations = completeVpns.map { (caps, lp) ->
      val hasPhoneAddress =
        parsedPhoneIp != null && lp.linkAddresses.any { parseIpAddress(it) == parsedPhoneIp }
      val coversProxyAddress =
        parsedProxyIp != null && routesCoverAddress(lp.routes, parsedProxyIp)
      val hasAlternatePhysicalTransport =
        caps.transports.any { it in NON_WIFI_PHYSICAL_TRANSPORTS }
      val hasConflictingUnderlay =
        hasConflictingVpnUnderlay(
          vpnCaps = caps,
          solePhysicalWifiId = solePhysicalWifiId,
          validCaps = validCaps,
        )
      val blocked = resolveBlocked(caps, blockedByNetworkId)
      VpnEvaluation(
        networkId = caps.networkId,
        hasPhoneAddress = hasPhoneAddress,
        coversProxyAddress = coversProxyAddress,
        hasConflictingUnderlay = hasConflictingUnderlay,
        hasAlternatePhysicalTransport = hasAlternatePhysicalTransport,
        isBlockedOrSuspended = (blocked == true) || !caps.isNotSuspended,
        hasUnknownBlocked = blocked == null,
      )
    }

    if (evaluations.size == 1) {
      val eval = evaluations.single()
      emitVpnBlockers(eval, blockers)
      return if (eval.isFullyValid) eval.networkId else null
    }

    val validMatches = evaluations.filter { it.isFullyValid }
    if (validMatches.size == 1) {
      // Even when one VPN matches, if another active VPN exposes conflicting underlay,
      // alternate physical transport, or unknown blocked status, fail closed.
      var secondaryBlocked = false
      if (evaluations.any { it.hasAlternatePhysicalTransport }) {
        blockers.add(EligibilityBlocker.CELLULAR_OR_ALTERNATE_UPSTREAM_PRESENT)
        secondaryBlocked = true
      }
      if (evaluations.any { it.hasConflictingUnderlay }) {
        blockers.add(EligibilityBlocker.CONFLICTING_VPN_UNDERLAY)
        secondaryBlocked = true
      }
      if (evaluations.any { it.hasUnknownBlocked }) {
        blockers.add(EligibilityBlocker.UNKNOWN_NETWORK_STATE)
        secondaryBlocked = true
      }
      if (secondaryBlocked) {
        return null
      }
      return validMatches.single().networkId
    }

    if (validMatches.size > 1) {
      // Multiple active VPNs simultaneously matching the policy is ambiguous -> fail closed.
      blockers.add(EligibilityBlocker.UNKNOWN_NETWORK_STATE)
      return null
    }

    // Multiple complete VPNs, none individually satisfies every condition. Never combine
    // phoneAddress from one VPN with routes from another VPN.
    if (evaluations.none { it.hasPhoneAddress }) {
      blockers.add(EligibilityBlocker.VPN_MISSING_PHONE_ADDRESS)
    }
    if (evaluations.none { it.coversProxyAddress }) {
      blockers.add(EligibilityBlocker.VPN_ROUTES_MISSING_PROXY_ADDRESS)
    }
    if (evaluations.any { it.hasConflictingUnderlay }) {
      blockers.add(EligibilityBlocker.CONFLICTING_VPN_UNDERLAY)
    }
    if (evaluations.any { it.hasAlternatePhysicalTransport }) {
      blockers.add(EligibilityBlocker.CELLULAR_OR_ALTERNATE_UPSTREAM_PRESENT)
    }
    if (evaluations.any { it.isBlockedOrSuspended }) {
      blockers.add(EligibilityBlocker.BLOCKED_OR_SUSPENDED_NETWORK)
    }
    if (evaluations.any { it.hasUnknownBlocked }) {
      blockers.add(EligibilityBlocker.UNKNOWN_NETWORK_STATE)
    }
    // If VPN A had phoneAddress and VPN B had proxyAddress route (split across network IDs),
    // neither single VPN is complete -> ensure a concrete blocker is always emitted.
    if (
      EligibilityBlocker.VPN_MISSING_PHONE_ADDRESS !in blockers &&
      EligibilityBlocker.VPN_ROUTES_MISSING_PROXY_ADDRESS !in blockers &&
      EligibilityBlocker.CONFLICTING_VPN_UNDERLAY !in blockers &&
      EligibilityBlocker.BLOCKED_OR_SUSPENDED_NETWORK !in blockers &&
      EligibilityBlocker.UNKNOWN_NETWORK_STATE !in blockers
    ) {
      blockers.add(EligibilityBlocker.VPN_MISSING_PHONE_ADDRESS)
      blockers.add(EligibilityBlocker.VPN_ROUTES_MISSING_PROXY_ADDRESS)
    }
    return null
  }

  private fun emitVpnBlockers(
    eval: VpnEvaluation,
    blockers: MutableSet<EligibilityBlocker>,
  ) {
    if (!eval.hasPhoneAddress) {
      blockers.add(EligibilityBlocker.VPN_MISSING_PHONE_ADDRESS)
    }
    if (!eval.coversProxyAddress) {
      blockers.add(EligibilityBlocker.VPN_ROUTES_MISSING_PROXY_ADDRESS)
    }
    if (eval.hasConflictingUnderlay) {
      blockers.add(EligibilityBlocker.CONFLICTING_VPN_UNDERLAY)
    }
    if (eval.hasAlternatePhysicalTransport) {
      blockers.add(EligibilityBlocker.CELLULAR_OR_ALTERNATE_UPSTREAM_PRESENT)
    }
    if (eval.isBlockedOrSuspended) {
      blockers.add(EligibilityBlocker.BLOCKED_OR_SUSPENDED_NETWORK)
    }
    if (eval.hasUnknownBlocked) {
      blockers.add(EligibilityBlocker.UNKNOWN_NETWORK_STATE)
    }
  }

  private fun hasConflictingVpnUnderlay(
    vpnCaps: NetworkCapabilitiesSnapshot,
    solePhysicalWifiId: Long?,
    validCaps: Map<Long, NetworkCapabilitiesSnapshot>,
  ): Boolean {
    if (vpnCaps.transports.any { it != NetworkTransport.VPN && it != NetworkTransport.WIFI }) {
      return true
    }

    val underlyingTransports = vpnCaps.underlyingTransports
    if (!underlyingTransports.isNullOrEmpty()) {
      if (underlyingTransports.any { it != NetworkTransport.WIFI }) {
        return true
      }
    }

    val underlyingIds = vpnCaps.underlyingNetworkIds
    if (!underlyingIds.isNullOrEmpty()) {
      for (underlayId in underlyingIds) {
        if (underlayId == vpnCaps.networkId) {
          return true
        }
        if (solePhysicalWifiId != null) {
          if (underlayId != solePhysicalWifiId) {
            return true
          }
        } else {
          val underlayCaps = validCaps[underlayId]
          if (underlayCaps == null || !underlayCaps.isNotVpn || underlayCaps.transports != setOf(NetworkTransport.WIFI)) {
            return true
          }
        }
      }
    }

    return false
  }

  private fun resolveBlocked(
    caps: NetworkCapabilitiesSnapshot,
    blockedByNetworkId: Map<Long, Boolean>,
  ): Boolean? {
    val fromMap = blockedByNetworkId[caps.networkId]
    val fromCaps = caps.isBlocked
    if (fromMap == true || fromCaps == true) {
      return true
    }
    if (fromMap == false || fromCaps == false) {
      return false
    }
    return null
  }

  // ---- Pure IP & CIDR Route Matching (zero java.net.InetAddress / DNS) ----

  internal enum class IpFamily(val byteLength: Int, val bitLength: Int) {
    IPV4(4, 32),
    IPV6(16, 128),
  }

  internal data class ParsedIp(
    val family: IpFamily,
    val bytes: ByteArray,
  ) {
    override fun equals(other: Any?): Boolean {
      if (this === other) return true
      if (other !is ParsedIp) return false
      return family == other.family && bytes.contentEquals(other.bytes)
    }

    override fun hashCode(): Int = 31 * family.hashCode() + bytes.contentHashCode()
  }

  /**
   * Longest-prefix-match check across [routes] for [target].
   *
   * - Only routes matching [target]'s address family (IPv4 vs IPv6) are considered.
   * - Malformed destination addresses or out-of-range prefix lengths are ignored.
   * - If the most-specific matching prefix includes any non-[RouteType.UNICAST] route (such as
   *   Android's excluded `RTN_THROW` or `RTN_UNREACHABLE`), fails closed (`false`).
   */
  internal fun routesCoverAddress(routes: List<VpnRoute>, target: ParsedIp): Boolean {
    var bestPrefix = -1
    var hasUnicastAtBest = false
    var hasNonUnicastAtBest = false

    for (route in routes) {
      val dest = parseIpAddress(route.destinationAddress) ?: continue
      if (dest.family != target.family) continue
      if (route.prefixLength < 0 || route.prefixLength > target.family.bitLength) continue
      if (!prefixContains(dest.bytes, route.prefixLength, target.bytes)) continue

      if (route.prefixLength > bestPrefix) {
        bestPrefix = route.prefixLength
        hasUnicastAtBest = route.type == RouteType.UNICAST
        hasNonUnicastAtBest = route.type != RouteType.UNICAST
      } else if (route.prefixLength == bestPrefix) {
        if (route.type == RouteType.UNICAST) {
          hasUnicastAtBest = true
        } else {
          hasNonUnicastAtBest = true
        }
      }
    }

    return bestPrefix >= 0 && hasUnicastAtBest && !hasNonUnicastAtBest
  }

  private fun prefixContains(prefixBytes: ByteArray, prefixLength: Int, targetBytes: ByteArray): Boolean {
    val fullBytes = prefixLength / 8
    for (i in 0 until fullBytes) {
      if (prefixBytes[i] != targetBytes[i]) return false
    }
    val remainingBits = prefixLength % 8
    if (remainingBits > 0) {
      val mask = (0xFF shl (8 - remainingBits)) and 0xFF
      if ((prefixBytes[fullBytes].toInt() and mask) != (targetBytes[fullBytes].toInt() and mask)) {
        return false
      }
    }
    return true
  }

  /**
   * Parses a routable unicast tunnel IP matching `AndroidShareIpAddress` in
   * `packages/contracts/src/androidShare.ts` (rejecting unspecified, loopback, link-local,
   * IPv4-mapped IPv6, multicast/reserved, CIDR suffixes, ports, and zone IDs).
   */
  internal fun parseTunnelIp(value: String): ParsedIp? {
    if (value.isEmpty() || value != value.trim() || hasControlChars(value)) return null
    val parsed = parseIpAddress(value, requireLowercaseIpv6 = true) ?: return null
    return when (parsed.family) {
      IpFamily.IPV4 -> {
        val o0 = parsed.bytes[0].toInt() and 0xFF
        val o1 = parsed.bytes[1].toInt() and 0xFF
        if (o0 == 0 || o0 == 127 || (o0 == 169 && o1 == 254) || o0 >= 224) {
          null
        } else {
          parsed
        }
      }
      IpFamily.IPV6 -> {
        val b = parsed.bytes
        val isZero = b.all { it == 0.toByte() }
        val isLoopback = (0 until 15).all { b[it] == 0.toByte() } && b[15] == 1.toByte()
        val isIpv4Mapped =
          (0 until 10).all { b[it] == 0.toByte() } &&
            b[10] == 0xFF.toByte() &&
            b[11] == 0xFF.toByte()
        val firstWord = ((b[0].toInt() and 0xFF) shl 8) or (b[1].toInt() and 0xFF)
        val isLinkLocal = (firstWord and 0xFFC0) == 0xFE80
        val isMulticast = (firstWord and 0xFF00) == 0xFF00
        if (isZero || isLoopback || isIpv4Mapped || isLinkLocal || isMulticast) {
          null
        } else {
          parsed
        }
      }
    }
  }

  /**
   * Strictly parses an IPv4 or IPv6 literal without DNS resolution.
   * Rejects CIDR suffixes, ports, zone IDs (`%...`), leading zeros in IPv4 octets, and
   * IPv4-embedded dotted-quad IPv6 notation.
   */
  internal fun parseIpAddress(value: String, requireLowercaseIpv6: Boolean = false): ParsedIp? {
    if (value.isEmpty() || value != value.trim() || hasControlChars(value)) return null
    if ('%' in value || '/' in value) return null
    if (':' in value) {
      val ipv6Bytes = parseIpv6Bytes(value, requireLowercase = requireLowercaseIpv6) ?: return null
      return ParsedIp(IpFamily.IPV6, ipv6Bytes)
    }
    val ipv4Bytes = parseIpv4Bytes(value) ?: return null
    return ParsedIp(IpFamily.IPV4, ipv4Bytes)
  }

  private fun parseIpv4Bytes(value: String): ByteArray? {
    val parts = value.split('.')
    if (parts.size != 4) return null
    val bytes = ByteArray(4)
    for (i in 0 until 4) {
      val segment = parts[i]
      if (segment.isEmpty() || segment.length > 3) return null
      if (segment.length > 1 && segment[0] == '0') return null
      var octet = 0
      for (ch in segment) {
        if (ch !in '0'..'9') return null
        octet = octet * 10 + (ch - '0')
      }
      if (octet > 255) return null
      bytes[i] = octet.toByte()
    }
    return bytes
  }

  private fun parseIpv6Bytes(value: String, requireLowercase: Boolean): ByteArray? {
    if ('.' in value) return null
    if (requireLowercase && value != value.lowercase()) return null
    val halves = value.split("::")
    if (halves.size > 2) return null

    fun parseHalf(half: String): IntArray? {
      if (half.isEmpty()) return IntArray(0)
      val groups = half.split(':')
      val words = IntArray(groups.size)
      for (i in groups.indices) {
        val group = groups[i]
        if (group.isEmpty() || group.length > 4) return null
        var word = 0
        for (ch in group) {
          val digit = when (ch) {
            in '0'..'9' -> ch - '0'
            in 'a'..'f' -> ch - 'a' + 10
            in 'A'..'F' -> if (requireLowercase) return null else ch - 'A' + 10
            else -> return null
          }
          word = (word shl 4) or digit
        }
        words[i] = word
      }
      return words
    }

    val left = parseHalf(halves[0]) ?: return null
    val fullWords: IntArray = if (halves.size == 1) {
      if (left.size != 8) return null
      left
    } else {
      val right = parseHalf(halves[1]) ?: return null
      val missing = 8 - left.size - right.size
      if (missing < 1) return null
      IntArray(8).apply {
        left.copyInto(this, destinationOffset = 0)
        right.copyInto(this, destinationOffset = left.size + missing)
      }
    }

    val bytes = ByteArray(16)
    for (i in 0 until 8) {
      bytes[i * 2] = ((fullWords[i] ushr 8) and 0xFF).toByte()
      bytes[i * 2 + 1] = (fullWords[i] and 0xFF).toByte()
    }
    return bytes
  }

  /**
   * Validates a canonical non-loopback HTTPS origin matching `AndroidShareHttpsOrigin` in
   * `packages/contracts/src/androidShare.ts` (no path, query, fragment, userinfo, default `:443`
   * port, uppercase scheme/host, localhost, or non-routable IP).
   */
  internal fun parseCanonicalHttpsOrigin(value: String): String? {
    if (value.isEmpty() || value != value.trim() || hasControlChars(value)) return null
    if (!value.startsWith("https://")) return null

    val authority = value.substring("https://".length)
    if (authority.isEmpty()) return null
    for (ch in authority) {
      if (ch == '/' || ch == '?' || ch == '#' || ch == '@' || ch == '\\' || ch.isWhitespace()) {
        return null
      }
    }

    val host: String
    val portStr: String?
    if (authority.startsWith("[")) {
      val closeIdx = authority.indexOf(']')
      if (closeIdx <= 1) return null
      val bareIpv6 = authority.substring(1, closeIdx)
      val parsedIpv6 = parseTunnelIp(bareIpv6) ?: return null
      if (parsedIpv6.family != IpFamily.IPV6) return null
      if (bareIpv6 != formatCanonicalIpv6(parsedIpv6.bytes)) return null
      host = bareIpv6
      val remainder = authority.substring(closeIdx + 1)
      portStr = when {
        remainder.isEmpty() -> null
        remainder.startsWith(":") -> remainder.substring(1)
        else -> return null
      }
    } else {
      val firstColon = authority.indexOf(':')
      if (firstColon >= 0) {
        if (authority.indexOf(':', firstColon + 1) >= 0) return null
        host = authority.substring(0, firstColon)
        portStr = authority.substring(firstColon + 1)
      } else {
        host = authority
        portStr = null
      }
      if (!isValidCanonicalOriginHost(host)) return null
    }

    if (portStr != null) {
      if (portStr.isEmpty() || portStr.length > 5 || portStr[0] == '0') return null
      var port = 0
      for (ch in portStr) {
        if (ch !in '0'..'9') return null
        port = port * 10 + (ch - '0')
      }
      if (port !in 1..65535 || port == 443) return null
    }

    return value
  }

  private fun formatCanonicalIpv6(bytes: ByteArray): String {
    val words = IntArray(8) { i ->
      ((bytes[i * 2].toInt() and 0xFF) shl 8) or (bytes[i * 2 + 1].toInt() and 0xFF)
    }
    var bestStart = -1
    var bestLen = 0
    var curStart = -1
    var curLen = 0
    for (i in 0 until 8) {
      if (words[i] == 0) {
        if (curStart == -1) {
          curStart = i
          curLen = 1
        } else {
          curLen++
        }
        if (curLen > bestLen) {
          bestStart = curStart
          bestLen = curLen
        }
      } else {
        curStart = -1
        curLen = 0
      }
    }
    if (bestLen < 2) {
      bestStart = -1
      bestLen = 0
    }

    val sb = StringBuilder()
    var i = 0
    while (i < 8) {
      if (i == bestStart) {
        sb.append("::")
        i += bestLen
        continue
      }
      if (i > 0 && i != bestStart + bestLen) {
        sb.append(':')
      }
      sb.append(words[i].toString(16))
      i++
    }
    return sb.toString()
  }

  private fun isValidCanonicalOriginHost(host: String): Boolean {
    if (host.isEmpty() || host != host.lowercase()) return false
    val hasTrailingDot = host.endsWith('.')
    val normalizedHost = if (hasTrailingDot) host.dropLast(1) else host
    if (normalizedHost.isEmpty() || normalizedHost.length > 253) return false
    if (normalizedHost == "localhost" || normalizedHost.endsWith(".localhost")) return false

    // If strict dotted-quad IPv4, WHATWG URL strips trailing dots (so IPv4 with trailing dot is
    // non-canonical); otherwise require a routable unicast tunnel IP.
    if (parseIpv4Bytes(normalizedHost) != null) {
      return !hasTrailingDot && parseTunnelIp(normalizedHost) != null
    }

    if (normalizedHost.startsWith('.') || normalizedHost.endsWith('.')) return false
    val labels = normalizedHost.split('.')
    if (labels.isEmpty()) return false
    for (label in labels) {
      if (label.isEmpty() || label.length > 63) return false
      if (label.first() == '-' || label.last() == '-') return false
      for (ch in label) {
        if (ch !in 'a'..'z' && ch !in '0'..'9' && ch != '-') return false
      }
    }
    // Reject all-numeric final label (blocks shorthand/octal/decimal IPv4 literals like 127.1 or
    // 2130706433, with or without a trailing dot).
    val lastLabel = labels.last()
    if (lastLabel.all { it in '0'..'9' }) return false
    // Reject hex IPv4 literal forms such as 0x7f000001 or 0x7f.0.0.0x1.
    if (
      lastLabel.startsWith("0x") &&
      lastLabel.length > 2 &&
      lastLabel.substring(2).all { it in '0'..'9' || it in 'a'..'f' }
    ) {
      return false
    }
    return true
  }

  private fun hasControlChars(value: String): Boolean =
    value.any { ch -> ch.code <= 0x1F || ch.code == 0x7F }
}

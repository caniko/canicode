package dev.canicode.androidshare

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ShareEligibilityTest {

  private val defaultWifiId = 100L
  private val defaultVpnId = 200L
  private val nowMs = 1_750_000_000_000L
  private val validExpiryMs = nowMs + 1_800_000L

  private val defaultPolicy = SharePolicy(
    phoneAddress = "10.100.0.2",
    proxyAddress = "10.100.0.5",
    origin = "https://wg-home.canicode.dev",
  )

  private fun validWifiCaps(
    networkId: Long = defaultWifiId,
    transports: Set<NetworkTransport> = setOf(NetworkTransport.WIFI),
    hasInternet: Boolean = true,
    isValidated: Boolean = true,
    isNotVpn: Boolean = true,
    isNotMetered: Boolean = true,
    isTemporarilyNotMetered: Boolean = false,
    hasCaptivePortal: Boolean = false,
    isNotSuspended: Boolean = true,
    isBlocked: Boolean? = false,
  ) = NetworkCapabilitiesSnapshot(
    networkId = networkId,
    transports = transports,
    hasInternet = hasInternet,
    isValidated = isValidated,
    isNotVpn = isNotVpn,
    isNotMetered = isNotMetered,
    isTemporarilyNotMetered = isTemporarilyNotMetered,
    hasCaptivePortal = hasCaptivePortal,
    isNotSuspended = isNotSuspended,
    isBlocked = isBlocked,
  )

  private fun validVpnCaps(
    networkId: Long = defaultVpnId,
    transports: Set<NetworkTransport> = setOf(NetworkTransport.VPN),
    hasInternet: Boolean = false,
    isValidated: Boolean = false,
    isNotVpn: Boolean = false,
    isNotMetered: Boolean = true,
    isNotSuspended: Boolean = true,
    isBlocked: Boolean? = false,
    underlyingNetworkIds: Set<Long>? = null,
    underlyingTransports: Set<NetworkTransport>? = null,
  ) = NetworkCapabilitiesSnapshot(
    networkId = networkId,
    transports = transports,
    hasInternet = hasInternet,
    isValidated = isValidated,
    isNotVpn = isNotVpn,
    isNotMetered = isNotMetered,
    isNotSuspended = isNotSuspended,
    isBlocked = isBlocked,
    underlyingNetworkIds = underlyingNetworkIds,
    underlyingTransports = underlyingTransports,
  )

  private fun validVpnLinkProps(
    networkId: Long = defaultVpnId,
    linkAddresses: List<String> = listOf(defaultPolicy.phoneAddress),
    routes: List<VpnRoute> = listOf(VpnRoute("10.100.0.0", 24)),
  ) = NetworkLinkPropertiesSnapshot(
    networkId = networkId,
    linkAddresses = linkAddresses,
    routes = routes,
  )

  private fun validSnapshot(
    airplaneModeOn: Int? = 1,
    network: NetworkObservationSnapshot? = NetworkObservationSnapshot(
      initialized = true,
      observedNetworkIds = setOf(defaultWifiId, defaultVpnId),
      capabilitiesByNetworkId = mapOf(
        defaultWifiId to validWifiCaps(),
        defaultVpnId to validVpnCaps(),
      ),
      linkPropertiesByNetworkId = mapOf(
        defaultVpnId to validVpnLinkProps(),
      ),
    ),
    isDeviceUnlocked: Boolean? = true,
    notificationsVisible: Boolean? = true,
    pairedOrigin: String? = defaultPolicy.origin,
    grant: ShareGrantSnapshot? = ShareGrantSnapshot(granted = true, expiresAtEpochMs = validExpiryMs),
    nowEpochMs: Long? = nowMs,
  ) = EligibilitySnapshot(
    airplaneModeOn = airplaneModeOn,
    network = network,
    isDeviceUnlocked = isDeviceUnlocked,
    notificationsVisible = notificationsVisible,
    pairedOrigin = pairedOrigin,
    grant = grant,
    nowEpochMs = nowEpochMs,
  )

  private fun assertBlockedWith(
    decision: EligibilityDecision,
    vararg expected: EligibilityBlocker,
  ) {
    assertFalse("Expected Blocked decision, got $decision", decision.eligible)
    assertTrue(decision is EligibilityDecision.Blocked)
    for (blocker in expected) {
      assertTrue(
        "Expected blocker $blocker in ${decision.blockers}",
        blocker in decision.blockers,
      )
    }
    assertEquals(
      "Blockers must be deduplicated",
      decision.blockers.size,
      decision.blockers.toSet().size,
    )
  }

  // ---- Happy Paths ----

  @Test
  fun validHappyPathIpv4SplitTunnelIsEligible() {
    val decision = ShareEligibility.evaluate(validSnapshot(), defaultPolicy)
    assertEquals(
      EligibilityDecision.Eligible(
        physicalWifiNetworkId = defaultWifiId,
        vpnNetworkId = defaultVpnId,
      ),
      decision,
    )
    assertTrue(decision.eligible)
    assertTrue(decision.blockers.isEmpty())
  }

  @Test
  fun validHappyPathWithExplicitWifiUnderlayAndBlockedMap() {
    val snapshot = validSnapshot(
      network = NetworkObservationSnapshot(
        initialized = true,
        observedNetworkIds = setOf(defaultWifiId, defaultVpnId),
        capabilitiesByNetworkId = mapOf(
          defaultWifiId to validWifiCaps(isBlocked = null),
          defaultVpnId to validVpnCaps(
            isBlocked = null,
            underlyingNetworkIds = setOf(defaultWifiId),
            underlyingTransports = setOf(NetworkTransport.WIFI),
          ),
        ),
        linkPropertiesByNetworkId = mapOf(
          defaultWifiId to NetworkLinkPropertiesSnapshot(
            networkId = defaultWifiId,
            linkAddresses = listOf("192.168.1.42"),
            routes = listOf(VpnRoute("0.0.0.0", 0)),
          ),
          defaultVpnId to validVpnLinkProps(
            routes = listOf(VpnRoute("10.100.0.5", 32)),
          ),
        ),
        blockedByNetworkId = mapOf(
          defaultWifiId to false,
          defaultVpnId to false,
        ),
      ),
    )

    val decision = ShareEligibility.evaluate(snapshot, defaultPolicy)
    assertEquals(
      EligibilityDecision.Eligible(defaultWifiId, defaultVpnId),
      decision,
    )
  }

  @Test
  fun validHappyPathIpv6CanonicalAndExpandedMatch() {
    val ipv6Policy = SharePolicy(
      phoneAddress = "fd00:100::2",
      proxyAddress = "fd00:100::5",
      origin = "https://[fd00:100::1]:8443",
    )
    val snapshot = validSnapshot(
      pairedOrigin = ipv6Policy.origin,
      network = NetworkObservationSnapshot(
        initialized = true,
        observedNetworkIds = setOf(defaultWifiId, defaultVpnId),
        capabilitiesByNetworkId = mapOf(
          defaultWifiId to validWifiCaps(),
          defaultVpnId to validVpnCaps(),
        ),
        linkPropertiesByNetworkId = mapOf(
          defaultVpnId to validVpnLinkProps(
            linkAddresses = listOf("fd00:0100:0000:0000:0000:0000:0000:0002"),
            routes = listOf(VpnRoute("fd00:100::", 64)),
          ),
        ),
      ),
    )

    val decision = ShareEligibility.evaluate(snapshot, ipv6Policy)
    assertEquals(EligibilityDecision.Eligible(defaultWifiId, defaultVpnId), decision)
  }

  // ---- Airplane Mode ----

  @Test
  fun airplaneModeOffBlocks() {
    val decision = ShareEligibility.evaluate(validSnapshot(airplaneModeOn = 0), defaultPolicy)
    assertEquals(EligibilityDecision.Blocked(listOf(EligibilityBlocker.AIRPLANE_MODE_OFF)), decision)
  }

  @Test
  fun airplaneModeUnknownNullBlocksFailClosed() {
    val decision = ShareEligibility.evaluate(validSnapshot(airplaneModeOn = null), defaultPolicy)
    assertBlockedWith(
      decision,
      EligibilityBlocker.AIRPLANE_MODE_OFF,
      EligibilityBlocker.UNKNOWN_NETWORK_STATE,
    )
  }

  @Test
  fun airplaneModeUnexpectedValueBlocks() {
    val decision = ShareEligibility.evaluate(validSnapshot(airplaneModeOn = 2), defaultPolicy)
    assertBlockedWith(decision, EligibilityBlocker.AIRPLANE_MODE_OFF)
  }

  // ---- Physical Wi-Fi & Metering / Captive Portal / Blocking / Suspension ----

  @Test
  fun meteredWifiBlocks() {
    val snapshot = validSnapshot(
      network = NetworkObservationSnapshot(
        initialized = true,
        capabilitiesByNetworkId = mapOf(
          defaultWifiId to validWifiCaps(isNotMetered = false),
          defaultVpnId to validVpnCaps(),
        ),
        linkPropertiesByNetworkId = mapOf(defaultVpnId to validVpnLinkProps()),
      ),
    )
    val decision = ShareEligibility.evaluate(snapshot, defaultPolicy)
    assertEquals(EligibilityDecision.Blocked(listOf(EligibilityBlocker.METERED_WIFI)), decision)
  }

  @Test
  fun temporarilyNotMeteredGivesZeroCreditAndStillBlocks() {
    val snapshot = validSnapshot(
      network = NetworkObservationSnapshot(
        initialized = true,
        capabilitiesByNetworkId = mapOf(
          defaultWifiId to validWifiCaps(
            isNotMetered = false,
            isTemporarilyNotMetered = true,
          ),
          defaultVpnId to validVpnCaps(),
        ),
        linkPropertiesByNetworkId = mapOf(defaultVpnId to validVpnLinkProps()),
      ),
    )
    val decision = ShareEligibility.evaluate(snapshot, defaultPolicy)
    assertEquals(EligibilityDecision.Blocked(listOf(EligibilityBlocker.METERED_WIFI)), decision)
  }

  @Test
  fun unvalidatedWifiBlocks() {
    val snapshot = validSnapshot(
      network = NetworkObservationSnapshot(
        initialized = true,
        capabilitiesByNetworkId = mapOf(
          defaultWifiId to validWifiCaps(isValidated = false),
          defaultVpnId to validVpnCaps(),
        ),
        linkPropertiesByNetworkId = mapOf(defaultVpnId to validVpnLinkProps()),
      ),
    )
    val decision = ShareEligibility.evaluate(snapshot, defaultPolicy)
    assertEquals(EligibilityDecision.Blocked(listOf(EligibilityBlocker.UNVALIDATED_NETWORK)), decision)
  }

  @Test
  fun captivePortalWifiBlocks() {
    val snapshot = validSnapshot(
      network = NetworkObservationSnapshot(
        initialized = true,
        capabilitiesByNetworkId = mapOf(
          defaultWifiId to validWifiCaps(hasCaptivePortal = true),
          defaultVpnId to validVpnCaps(),
        ),
        linkPropertiesByNetworkId = mapOf(defaultVpnId to validVpnLinkProps()),
      ),
    )
    val decision = ShareEligibility.evaluate(snapshot, defaultPolicy)
    assertEquals(EligibilityDecision.Blocked(listOf(EligibilityBlocker.CAPTIVE_PORTAL)), decision)
  }

  @Test
  fun blockedWifiViaCapabilitiesBlocks() {
    val snapshot = validSnapshot(
      network = NetworkObservationSnapshot(
        initialized = true,
        capabilitiesByNetworkId = mapOf(
          defaultWifiId to validWifiCaps(isBlocked = true),
          defaultVpnId to validVpnCaps(),
        ),
        linkPropertiesByNetworkId = mapOf(defaultVpnId to validVpnLinkProps()),
      ),
    )
    val decision = ShareEligibility.evaluate(snapshot, defaultPolicy)
    assertEquals(
      EligibilityDecision.Blocked(listOf(EligibilityBlocker.BLOCKED_OR_SUSPENDED_NETWORK)),
      decision,
    )
  }

  @Test
  fun blockedWifiViaMapOverridesFalseOnCapabilitiesFailClosed() {
    val snapshot = validSnapshot(
      network = NetworkObservationSnapshot(
        initialized = true,
        capabilitiesByNetworkId = mapOf(
          defaultWifiId to validWifiCaps(isBlocked = false),
          defaultVpnId to validVpnCaps(),
        ),
        linkPropertiesByNetworkId = mapOf(defaultVpnId to validVpnLinkProps()),
        blockedByNetworkId = mapOf(defaultWifiId to true),
      ),
    )
    val decision = ShareEligibility.evaluate(snapshot, defaultPolicy)
    assertEquals(
      EligibilityDecision.Blocked(listOf(EligibilityBlocker.BLOCKED_OR_SUSPENDED_NETWORK)),
      decision,
    )
  }

  @Test
  fun suspendedWifiBlocks() {
    val snapshot = validSnapshot(
      network = NetworkObservationSnapshot(
        initialized = true,
        capabilitiesByNetworkId = mapOf(
          defaultWifiId to validWifiCaps(isNotSuspended = false),
          defaultVpnId to validVpnCaps(),
        ),
        linkPropertiesByNetworkId = mapOf(defaultVpnId to validVpnLinkProps()),
      ),
    )
    val decision = ShareEligibility.evaluate(snapshot, defaultPolicy)
    assertEquals(
      EligibilityDecision.Blocked(listOf(EligibilityBlocker.BLOCKED_OR_SUSPENDED_NETWORK)),
      decision,
    )
  }

  @Test
  fun unknownBlockedStatusOnWifiFailsClosed() {
    val snapshot = validSnapshot(
      network = NetworkObservationSnapshot(
        initialized = true,
        capabilitiesByNetworkId = mapOf(
          defaultWifiId to validWifiCaps(isBlocked = null),
          defaultVpnId to validVpnCaps(),
        ),
        linkPropertiesByNetworkId = mapOf(defaultVpnId to validVpnLinkProps()),
      ),
    )
    val decision = ShareEligibility.evaluate(snapshot, defaultPolicy)
    assertEquals(
      EligibilityDecision.Blocked(listOf(EligibilityBlocker.UNKNOWN_NETWORK_STATE)),
      decision,
    )
  }

  @Test
  fun wifiWithoutInternetCapabilityBlocks() {
    val snapshot = validSnapshot(
      network = NetworkObservationSnapshot(
        initialized = true,
        capabilitiesByNetworkId = mapOf(
          defaultWifiId to validWifiCaps(hasInternet = false),
          defaultVpnId to validVpnCaps(),
        ),
        linkPropertiesByNetworkId = mapOf(defaultVpnId to validVpnLinkProps()),
      ),
    )
    val decision = ShareEligibility.evaluate(snapshot, defaultPolicy)
    assertBlockedWith(decision, EligibilityBlocker.NON_WIFI_PHYSICAL_NETWORK)
  }

  // ---- Dual Physical Networks, Cellular, Ethernet & VPN Flags Alone ----

  @Test
  fun vpnFlagsAloneGiveZeroCreditWithoutPhysicalWifi() {
    val snapshot = validSnapshot(
      network = NetworkObservationSnapshot(
        initialized = true,
        capabilitiesByNetworkId = mapOf(
          defaultVpnId to validVpnCaps(
            transports = setOf(NetworkTransport.VPN, NetworkTransport.WIFI),
            hasInternet = true,
            isValidated = true,
            isNotMetered = true,
          ),
        ),
        linkPropertiesByNetworkId = mapOf(defaultVpnId to validVpnLinkProps()),
      ),
    )
    val decision = ShareEligibility.evaluate(snapshot, defaultPolicy)
    assertEquals(
      EligibilityDecision.Blocked(listOf(EligibilityBlocker.NON_WIFI_PHYSICAL_NETWORK)),
      decision,
    )
  }

  @Test
  fun dualPhysicalWifiNetworksBlock() {
    val secondWifiId = 101L
    val snapshot = validSnapshot(
      network = NetworkObservationSnapshot(
        initialized = true,
        capabilitiesByNetworkId = mapOf(
          defaultWifiId to validWifiCaps(networkId = defaultWifiId),
          secondWifiId to validWifiCaps(networkId = secondWifiId),
          defaultVpnId to validVpnCaps(),
        ),
        linkPropertiesByNetworkId = mapOf(defaultVpnId to validVpnLinkProps()),
      ),
    )
    val decision = ShareEligibility.evaluate(snapshot, defaultPolicy)
    assertEquals(
      EligibilityDecision.Blocked(listOf(EligibilityBlocker.MULTIPLE_PHYSICAL_INTERNET_PATHS)),
      decision,
    )
  }

  @Test
  fun wifiPlusCellularInternetBlocksBothMultiplePathsAndCellular() {
    val cellId = 300L
    val snapshot = validSnapshot(
      network = NetworkObservationSnapshot(
        initialized = true,
        capabilitiesByNetworkId = mapOf(
          defaultWifiId to validWifiCaps(),
          cellId to validWifiCaps(
            networkId = cellId,
            transports = setOf(NetworkTransport.CELLULAR),
          ),
          defaultVpnId to validVpnCaps(),
        ),
        linkPropertiesByNetworkId = mapOf(defaultVpnId to validVpnLinkProps()),
      ),
    )
    val decision = ShareEligibility.evaluate(snapshot, defaultPolicy)
    assertEquals(
      EligibilityDecision.Blocked(
        listOf(
          EligibilityBlocker.CELLULAR_OR_ALTERNATE_UPSTREAM_PRESENT,
          EligibilityBlocker.MULTIPLE_PHYSICAL_INTERNET_PATHS,
        ),
      ),
      decision,
    )
  }

  @Test
  fun cellularPresenceWithoutInternetStillBlocks() {
    val cellId = 300L
    val snapshot = validSnapshot(
      network = NetworkObservationSnapshot(
        initialized = true,
        capabilitiesByNetworkId = mapOf(
          defaultWifiId to validWifiCaps(),
          cellId to validWifiCaps(
            networkId = cellId,
            transports = setOf(NetworkTransport.CELLULAR),
            hasInternet = false,
          ),
          defaultVpnId to validVpnCaps(),
        ),
        linkPropertiesByNetworkId = mapOf(defaultVpnId to validVpnLinkProps()),
      ),
    )
    val decision = ShareEligibility.evaluate(snapshot, defaultPolicy)
    assertEquals(
      EligibilityDecision.Blocked(listOf(EligibilityBlocker.CELLULAR_OR_ALTERNATE_UPSTREAM_PRESENT)),
      decision,
    )
  }

  @Test
  fun ethernetOnlyPhysicalNetworkBlocks() {
    val ethId = 301L
    val snapshot = validSnapshot(
      network = NetworkObservationSnapshot(
        initialized = true,
        capabilitiesByNetworkId = mapOf(
          ethId to validWifiCaps(
            networkId = ethId,
            transports = setOf(NetworkTransport.ETHERNET),
          ),
          defaultVpnId to validVpnCaps(),
        ),
        linkPropertiesByNetworkId = mapOf(defaultVpnId to validVpnLinkProps()),
      ),
    )
    val decision = ShareEligibility.evaluate(snapshot, defaultPolicy)
    assertEquals(
      EligibilityDecision.Blocked(
        listOf(
          EligibilityBlocker.NON_WIFI_PHYSICAL_NETWORK,
          EligibilityBlocker.CELLULAR_OR_ALTERNATE_UPSTREAM_PRESENT,
        ),
      ),
      decision,
    )
  }

  @Test
  fun alternatePhysicalTransportsBesideWifiBlock() {
    for (transport in listOf(
      NetworkTransport.ETHERNET,
      NetworkTransport.BLUETOOTH,
      NetworkTransport.USB,
      NetworkTransport.SATELLITE,
      NetworkTransport.OTHER,
    )) {
      val altId = 400L
      val snapshot = validSnapshot(
        network = NetworkObservationSnapshot(
          initialized = true,
          capabilitiesByNetworkId = mapOf(
            defaultWifiId to validWifiCaps(),
            altId to validWifiCaps(
              networkId = altId,
              transports = setOf(transport),
              hasInternet = false,
            ),
            defaultVpnId to validVpnCaps(),
          ),
          linkPropertiesByNetworkId = mapOf(defaultVpnId to validVpnLinkProps()),
        ),
      )
      val decision = ShareEligibility.evaluate(snapshot, defaultPolicy)
      assertBlockedWith(decision, EligibilityBlocker.CELLULAR_OR_ALTERNATE_UPSTREAM_PRESENT)
    }
  }

  // ---- Missing / Partial / Mismatched Callback States (unknown = blocked) ----

  @Test
  fun nullNetworkObservationBlocksAsUnknown() {
    val decision = ShareEligibility.evaluate(validSnapshot(network = null), defaultPolicy)
    assertEquals(
      EligibilityDecision.Blocked(listOf(EligibilityBlocker.UNKNOWN_NETWORK_STATE)),
      decision,
    )
  }

  @Test
  fun uninitializedNetworkObservationBlocksAsUnknown() {
    val decision = ShareEligibility.evaluate(
      validSnapshot(network = NetworkObservationSnapshot(initialized = false)),
      defaultPolicy,
    )
    assertEquals(
      EligibilityDecision.Blocked(listOf(EligibilityBlocker.UNKNOWN_NETWORK_STATE)),
      decision,
    )
  }

  @Test
  fun observedNetworkIdWithoutCapabilitiesBlocksAsUnknown() {
    val pendingNetworkId = 999L
    val snapshot = validSnapshot(
      network = NetworkObservationSnapshot(
        initialized = true,
        observedNetworkIds = setOf(defaultWifiId, defaultVpnId, pendingNetworkId),
        capabilitiesByNetworkId = mapOf(
          defaultWifiId to validWifiCaps(),
          defaultVpnId to validVpnCaps(),
        ),
        linkPropertiesByNetworkId = mapOf(defaultVpnId to validVpnLinkProps()),
      ),
    )
    val decision = ShareEligibility.evaluate(snapshot, defaultPolicy)
    assertEquals(
      EligibilityDecision.Blocked(listOf(EligibilityBlocker.UNKNOWN_NETWORK_STATE)),
      decision,
    )
  }

  @Test
  fun vpnCapabilitiesWithoutLinkPropertiesBlocks() {
    val snapshot = validSnapshot(
      network = NetworkObservationSnapshot(
        initialized = true,
        observedNetworkIds = setOf(defaultWifiId, defaultVpnId),
        capabilitiesByNetworkId = mapOf(
          defaultWifiId to validWifiCaps(),
          defaultVpnId to validVpnCaps(),
        ),
        linkPropertiesByNetworkId = emptyMap(),
      ),
    )
    val decision = ShareEligibility.evaluate(snapshot, defaultPolicy)
    assertBlockedWith(
      decision,
      EligibilityBlocker.VPN_MISSING,
      EligibilityBlocker.UNKNOWN_NETWORK_STATE,
    )
  }

  @Test
  fun vpnLinkPropertiesWithoutCapabilitiesBlocks() {
    val snapshot = validSnapshot(
      network = NetworkObservationSnapshot(
        initialized = true,
        observedNetworkIds = setOf(defaultWifiId, defaultVpnId),
        capabilitiesByNetworkId = mapOf(
          defaultWifiId to validWifiCaps(),
        ),
        linkPropertiesByNetworkId = mapOf(defaultVpnId to validVpnLinkProps()),
      ),
    )
    val decision = ShareEligibility.evaluate(snapshot, defaultPolicy)
    assertBlockedWith(
      decision,
      EligibilityBlocker.VPN_MISSING,
      EligibilityBlocker.UNKNOWN_NETWORK_STATE,
    )
  }

  @Test
  fun mismatchedVpnCapabilitiesAndLinkPropertiesNetworkIdsBlock() {
    val otherVpnId = 201L
    val snapshot = validSnapshot(
      network = NetworkObservationSnapshot(
        initialized = true,
        capabilitiesByNetworkId = mapOf(
          defaultWifiId to validWifiCaps(),
          defaultVpnId to validVpnCaps(networkId = defaultVpnId),
        ),
        linkPropertiesByNetworkId = mapOf(
          otherVpnId to validVpnLinkProps(networkId = otherVpnId),
        ),
      ),
    )
    val decision = ShareEligibility.evaluate(snapshot, defaultPolicy)
    assertBlockedWith(
      decision,
      EligibilityBlocker.VPN_MISSING,
      EligibilityBlocker.UNKNOWN_NETWORK_STATE,
    )
  }

  @Test
  fun mismatchedMapKeyAndCapabilitiesNetworkIdBlocks() {
    val snapshot = validSnapshot(
      network = NetworkObservationSnapshot(
        initialized = true,
        capabilitiesByNetworkId = mapOf(
          defaultWifiId to validWifiCaps(),
          defaultVpnId to validVpnCaps(networkId = 999L),
        ),
        linkPropertiesByNetworkId = mapOf(defaultVpnId to validVpnLinkProps()),
      ),
    )
    val decision = ShareEligibility.evaluate(snapshot, defaultPolicy)
    assertBlockedWith(
      decision,
      EligibilityBlocker.VPN_MISSING,
      EligibilityBlocker.UNKNOWN_NETWORK_STATE,
    )
  }

  @Test
  fun mismatchedMapKeyAndLinkPropertiesNetworkIdBlocks() {
    val snapshot = validSnapshot(
      network = NetworkObservationSnapshot(
        initialized = true,
        capabilitiesByNetworkId = mapOf(
          defaultWifiId to validWifiCaps(),
          defaultVpnId to validVpnCaps(),
        ),
        linkPropertiesByNetworkId = mapOf(
          defaultVpnId to validVpnLinkProps(networkId = 999L),
        ),
      ),
    )
    val decision = ShareEligibility.evaluate(snapshot, defaultPolicy)
    assertBlockedWith(
      decision,
      EligibilityBlocker.VPN_MISSING,
      EligibilityBlocker.UNKNOWN_NETWORK_STATE,
    )
  }

  @Test
  fun contradictoryVpnFlagAndTransportBlocksAsUnknown() {
    val snapshot = validSnapshot(
      network = NetworkObservationSnapshot(
        initialized = true,
        capabilitiesByNetworkId = mapOf(
          defaultWifiId to validWifiCaps(),
          defaultVpnId to validVpnCaps(isNotVpn = true),
        ),
        linkPropertiesByNetworkId = mapOf(defaultVpnId to validVpnLinkProps()),
      ),
    )
    val decision = ShareEligibility.evaluate(snapshot, defaultPolicy)
    assertBlockedWith(
      decision,
      EligibilityBlocker.VPN_MISSING,
      EligibilityBlocker.UNKNOWN_NETWORK_STATE,
    )
  }

  @Test
  fun emptyTransportsBlocksAsUnknown() {
    val snapshot = validSnapshot(
      network = NetworkObservationSnapshot(
        initialized = true,
        capabilitiesByNetworkId = mapOf(
          defaultWifiId to validWifiCaps(transports = emptySet()),
          defaultVpnId to validVpnCaps(),
        ),
        linkPropertiesByNetworkId = mapOf(defaultVpnId to validVpnLinkProps()),
      ),
    )
    val decision = ShareEligibility.evaluate(snapshot, defaultPolicy)
    assertBlockedWith(
      decision,
      EligibilityBlocker.NON_WIFI_PHYSICAL_NETWORK,
      EligibilityBlocker.UNKNOWN_NETWORK_STATE,
    )
  }

  @Test
  fun orphanBlockedStatusEntryWithoutCapabilitiesBlocksAsUnknown() {
    val snapshot = validSnapshot(
      network = NetworkObservationSnapshot(
        initialized = true,
        capabilitiesByNetworkId = mapOf(
          defaultWifiId to validWifiCaps(),
          defaultVpnId to validVpnCaps(),
        ),
        linkPropertiesByNetworkId = mapOf(defaultVpnId to validVpnLinkProps()),
        blockedByNetworkId = mapOf(777L to false),
      ),
    )
    val decision = ShareEligibility.evaluate(snapshot, defaultPolicy)
    assertEquals(
      EligibilityDecision.Blocked(listOf(EligibilityBlocker.UNKNOWN_NETWORK_STATE)),
      decision,
    )
  }

  // ---- VPN Addresses, CIDR Routes & Conflicting Underlay ----

  @Test
  fun missingVpnBlocks() {
    val snapshot = validSnapshot(
      network = NetworkObservationSnapshot(
        initialized = true,
        capabilitiesByNetworkId = mapOf(defaultWifiId to validWifiCaps()),
        linkPropertiesByNetworkId = emptyMap(),
      ),
    )
    val decision = ShareEligibility.evaluate(snapshot, defaultPolicy)
    assertEquals(EligibilityDecision.Blocked(listOf(EligibilityBlocker.VPN_MISSING)), decision)
  }

  @Test
  fun wrongVpnPhoneAddressBlocks() {
    val snapshot = validSnapshot(
      network = NetworkObservationSnapshot(
        initialized = true,
        capabilitiesByNetworkId = mapOf(
          defaultWifiId to validWifiCaps(),
          defaultVpnId to validVpnCaps(),
        ),
        linkPropertiesByNetworkId = mapOf(
          defaultVpnId to validVpnLinkProps(linkAddresses = listOf("10.100.0.99")),
        ),
      ),
    )
    val decision = ShareEligibility.evaluate(snapshot, defaultPolicy)
    assertEquals(
      EligibilityDecision.Blocked(listOf(EligibilityBlocker.VPN_MISSING_PHONE_ADDRESS)),
      decision,
    )
  }

  @Test
  fun ipv4MappedIpv6DoesNotMatchIpv4PhoneAddress() {
    val snapshot = validSnapshot(
      network = NetworkObservationSnapshot(
        initialized = true,
        capabilitiesByNetworkId = mapOf(
          defaultWifiId to validWifiCaps(),
          defaultVpnId to validVpnCaps(),
        ),
        linkPropertiesByNetworkId = mapOf(
          defaultVpnId to validVpnLinkProps(
            linkAddresses = listOf("::ffff:10.100.0.2", "::ffff:0a64:0002", "10.100.0.2/32"),
          ),
        ),
      ),
    )
    val decision = ShareEligibility.evaluate(snapshot, defaultPolicy)
    assertEquals(
      EligibilityDecision.Blocked(listOf(EligibilityBlocker.VPN_MISSING_PHONE_ADDRESS)),
      decision,
    )
  }

  @Test
  fun missingRouteToProxyAddressBlocks() {
    val snapshot = validSnapshot(
      network = NetworkObservationSnapshot(
        initialized = true,
        capabilitiesByNetworkId = mapOf(
          defaultWifiId to validWifiCaps(),
          defaultVpnId to validVpnCaps(),
        ),
        linkPropertiesByNetworkId = mapOf(
          defaultVpnId to validVpnLinkProps(
            routes = listOf(VpnRoute("10.200.0.0", 24)),
          ),
        ),
      ),
    )
    val decision = ShareEligibility.evaluate(snapshot, defaultPolicy)
    assertEquals(
      EligibilityDecision.Blocked(listOf(EligibilityBlocker.VPN_ROUTES_MISSING_PROXY_ADDRESS)),
      decision,
    )
  }

  @Test
  fun nonByteAlignedIpv4AndIpv6CidrBoundariesAreExact() {
    // /25 boundary: 10.100.0.128/25 covers .128..255, NOT .127
    val policyInside25 = defaultPolicy.copy(proxyAddress = "10.100.0.129")
    val policyOutside25 = defaultPolicy.copy(proxyAddress = "10.100.0.127")
    val routes25 = listOf(VpnRoute("10.100.0.128", 25))

    val snap25 = validSnapshot(
      network = NetworkObservationSnapshot(
        initialized = true,
        capabilitiesByNetworkId = mapOf(
          defaultWifiId to validWifiCaps(),
          defaultVpnId to validVpnCaps(),
        ),
        linkPropertiesByNetworkId = mapOf(defaultVpnId to validVpnLinkProps(routes = routes25)),
      ),
    )
    assertTrue(ShareEligibility.evaluate(snap25, policyInside25).eligible)
    assertBlockedWith(
      ShareEligibility.evaluate(snap25, policyOutside25),
      EligibilityBlocker.VPN_ROUTES_MISSING_PROXY_ADDRESS,
    )

    // /31 boundary: 10.100.0.4/31 covers .4 and .5, NOT .6
    val policyInside31 = defaultPolicy.copy(proxyAddress = "10.100.0.5")
    val policyOutside31 = defaultPolicy.copy(proxyAddress = "10.100.0.6")
    val snap31 = validSnapshot(
      network = NetworkObservationSnapshot(
        initialized = true,
        capabilitiesByNetworkId = mapOf(
          defaultWifiId to validWifiCaps(),
          defaultVpnId to validVpnCaps(),
        ),
        linkPropertiesByNetworkId = mapOf(
          defaultVpnId to validVpnLinkProps(routes = listOf(VpnRoute("10.100.0.4", 31))),
        ),
      ),
    )
    assertTrue(ShareEligibility.evaluate(snap31, policyInside31).eligible)
    assertBlockedWith(
      ShareEligibility.evaluate(snap31, policyOutside31),
      EligibilityBlocker.VPN_ROUTES_MISSING_PROXY_ADDRESS,
    )

    // IPv6 /33 boundary: fd00:1234::/33 covers fd00:1234:7fff::1, NOT fd00:1234:8000::1
    val ipv6Base = SharePolicy(
      phoneAddress = "fd00:1234::2",
      proxyAddress = "fd00:1234:7fff::1",
      origin = defaultPolicy.origin,
    )
    val ipv6Snap = validSnapshot(
      network = NetworkObservationSnapshot(
        initialized = true,
        capabilitiesByNetworkId = mapOf(
          defaultWifiId to validWifiCaps(),
          defaultVpnId to validVpnCaps(),
        ),
        linkPropertiesByNetworkId = mapOf(
          defaultVpnId to validVpnLinkProps(
            linkAddresses = listOf("fd00:1234::2"),
            routes = listOf(VpnRoute("fd00:1234::", 33)),
          ),
        ),
      ),
    )
    assertTrue(ShareEligibility.evaluate(ipv6Snap, ipv6Base).eligible)
    assertBlockedWith(
      ShareEligibility.evaluate(ipv6Snap, ipv6Base.copy(proxyAddress = "fd00:1234:8000::1")),
      EligibilityBlocker.VPN_ROUTES_MISSING_PROXY_ADDRESS,
    )
  }

  @Test
  fun defaultRouteDoesNotCrossAddressFamilies() {
    val ipv6ProxyPolicy = defaultPolicy.copy(proxyAddress = "fd00:100::5")
    val ipv4DefaultSnap = validSnapshot(
      network = NetworkObservationSnapshot(
        initialized = true,
        capabilitiesByNetworkId = mapOf(
          defaultWifiId to validWifiCaps(),
          defaultVpnId to validVpnCaps(),
        ),
        linkPropertiesByNetworkId = mapOf(
          defaultVpnId to validVpnLinkProps(routes = listOf(VpnRoute("0.0.0.0", 0))),
        ),
      ),
    )
    assertBlockedWith(
      ShareEligibility.evaluate(ipv4DefaultSnap, ipv6ProxyPolicy),
      EligibilityBlocker.VPN_ROUTES_MISSING_PROXY_ADDRESS,
    )

    val ipv6DefaultSnap = validSnapshot(
      network = NetworkObservationSnapshot(
        initialized = true,
        capabilitiesByNetworkId = mapOf(
          defaultWifiId to validWifiCaps(),
          defaultVpnId to validVpnCaps(),
        ),
        linkPropertiesByNetworkId = mapOf(
          defaultVpnId to validVpnLinkProps(routes = listOf(VpnRoute("::", 0))),
        ),
      ),
    )
    assertBlockedWith(
      ShareEligibility.evaluate(ipv6DefaultSnap, defaultPolicy),
      EligibilityBlocker.VPN_ROUTES_MISSING_PROXY_ADDRESS,
    )
  }

  @Test
  fun excludedRouteOverridesBroaderUnicastRouteByLongestPrefixMatch() {
    val excludedSnap = validSnapshot(
      network = NetworkObservationSnapshot(
        initialized = true,
        capabilitiesByNetworkId = mapOf(
          defaultWifiId to validWifiCaps(),
          defaultVpnId to validVpnCaps(),
        ),
        linkPropertiesByNetworkId = mapOf(
          defaultVpnId to validVpnLinkProps(
            routes = listOf(
              VpnRoute("0.0.0.0", 0, RouteType.UNICAST),
              VpnRoute("10.100.0.5", 32, RouteType.THROW),
            ),
          ),
        ),
      ),
    )
    assertBlockedWith(
      ShareEligibility.evaluate(excludedSnap, defaultPolicy),
      EligibilityBlocker.VPN_ROUTES_MISSING_PROXY_ADDRESS,
    )

    // Equal-prefix tie with UNREACHABLE fails closed.
    val tieSnap = validSnapshot(
      network = NetworkObservationSnapshot(
        initialized = true,
        capabilitiesByNetworkId = mapOf(
          defaultWifiId to validWifiCaps(),
          defaultVpnId to validVpnCaps(),
        ),
        linkPropertiesByNetworkId = mapOf(
          defaultVpnId to validVpnLinkProps(
            routes = listOf(
              VpnRoute("10.100.0.5", 32, RouteType.UNICAST),
              VpnRoute("10.100.0.5", 32, RouteType.UNREACHABLE),
            ),
          ),
        ),
      ),
    )
    assertBlockedWith(
      ShareEligibility.evaluate(tieSnap, defaultPolicy),
      EligibilityBlocker.VPN_ROUTES_MISSING_PROXY_ADDRESS,
    )

    // More-specific /32 UNICAST overrides broader /24 THROW.
    val specificIncludeSnap = validSnapshot(
      network = NetworkObservationSnapshot(
        initialized = true,
        capabilitiesByNetworkId = mapOf(
          defaultWifiId to validWifiCaps(),
          defaultVpnId to validVpnCaps(),
        ),
        linkPropertiesByNetworkId = mapOf(
          defaultVpnId to validVpnLinkProps(
            routes = listOf(
              VpnRoute("10.100.0.0", 24, RouteType.THROW),
              VpnRoute("10.100.0.5", 32, RouteType.UNICAST),
            ),
          ),
        ),
      ),
    )
    assertTrue(ShareEligibility.evaluate(specificIncludeSnap, defaultPolicy).eligible)
  }

  @Test
  fun invalidPrefixLengthsInRoutesAreIgnored() {
    val badPrefixSnap = validSnapshot(
      network = NetworkObservationSnapshot(
        initialized = true,
        capabilitiesByNetworkId = mapOf(
          defaultWifiId to validWifiCaps(),
          defaultVpnId to validVpnCaps(),
        ),
        linkPropertiesByNetworkId = mapOf(
          defaultVpnId to validVpnLinkProps(
            routes = listOf(
              VpnRoute("10.100.0.0", -1),
              VpnRoute("10.100.0.0", 33),
              VpnRoute("not-an-ip", 24),
            ),
          ),
        ),
      ),
    )
    assertBlockedWith(
      ShareEligibility.evaluate(badPrefixSnap, defaultPolicy),
      EligibilityBlocker.VPN_ROUTES_MISSING_PROXY_ADDRESS,
    )
  }

  @Test
  fun conflictingVpnUnderlayByTransportBlocks() {
    val snapshot = validSnapshot(
      network = NetworkObservationSnapshot(
        initialized = true,
        capabilitiesByNetworkId = mapOf(
          defaultWifiId to validWifiCaps(),
          defaultVpnId to validVpnCaps(
            underlyingTransports = setOf(NetworkTransport.CELLULAR),
          ),
        ),
        linkPropertiesByNetworkId = mapOf(defaultVpnId to validVpnLinkProps()),
      ),
    )
    val decision = ShareEligibility.evaluate(snapshot, defaultPolicy)
    assertEquals(
      EligibilityDecision.Blocked(listOf(EligibilityBlocker.CONFLICTING_VPN_UNDERLAY)),
      decision,
    )
  }

  @Test
  fun conflictingVpnUnderlayByNonMatchingNetworkIdBlocks() {
    val snapshot = validSnapshot(
      network = NetworkObservationSnapshot(
        initialized = true,
        capabilitiesByNetworkId = mapOf(
          defaultWifiId to validWifiCaps(),
          defaultVpnId to validVpnCaps(
            underlyingNetworkIds = setOf(999L),
          ),
        ),
        linkPropertiesByNetworkId = mapOf(defaultVpnId to validVpnLinkProps()),
      ),
    )
    val decision = ShareEligibility.evaluate(snapshot, defaultPolicy)
    assertEquals(
      EligibilityDecision.Blocked(listOf(EligibilityBlocker.CONFLICTING_VPN_UNDERLAY)),
      decision,
    )
  }

  @Test
  fun conflictingVpnUnderlayByCellularTransportOnVpnCapabilitiesBlocks() {
    val snapshot = validSnapshot(
      network = NetworkObservationSnapshot(
        initialized = true,
        capabilitiesByNetworkId = mapOf(
          defaultWifiId to validWifiCaps(),
          defaultVpnId to validVpnCaps(
            transports = setOf(NetworkTransport.VPN, NetworkTransport.CELLULAR),
          ),
        ),
        linkPropertiesByNetworkId = mapOf(defaultVpnId to validVpnLinkProps()),
      ),
    )
    val decision = ShareEligibility.evaluate(snapshot, defaultPolicy)
    assertBlockedWith(
      decision,
      EligibilityBlocker.CELLULAR_OR_ALTERNATE_UPSTREAM_PRESENT,
      EligibilityBlocker.CONFLICTING_VPN_UNDERLAY,
    )
  }

  @Test
  fun blockedOrSuspendedVpnBlocks() {
    val blockedSnap = validSnapshot(
      network = NetworkObservationSnapshot(
        initialized = true,
        capabilitiesByNetworkId = mapOf(
          defaultWifiId to validWifiCaps(),
          defaultVpnId to validVpnCaps(isBlocked = true),
        ),
        linkPropertiesByNetworkId = mapOf(defaultVpnId to validVpnLinkProps()),
      ),
    )
    assertEquals(
      EligibilityDecision.Blocked(listOf(EligibilityBlocker.BLOCKED_OR_SUSPENDED_NETWORK)),
      ShareEligibility.evaluate(blockedSnap, defaultPolicy),
    )

    val suspendedSnap = validSnapshot(
      network = NetworkObservationSnapshot(
        initialized = true,
        capabilitiesByNetworkId = mapOf(
          defaultWifiId to validWifiCaps(),
          defaultVpnId to validVpnCaps(isNotSuspended = false),
        ),
        linkPropertiesByNetworkId = mapOf(defaultVpnId to validVpnLinkProps()),
      ),
    )
    assertEquals(
      EligibilityDecision.Blocked(listOf(EligibilityBlocker.BLOCKED_OR_SUSPENDED_NETWORK)),
      ShareEligibility.evaluate(suspendedSnap, defaultPolicy),
    )

    val unknownBlockedSnap = validSnapshot(
      network = NetworkObservationSnapshot(
        initialized = true,
        capabilitiesByNetworkId = mapOf(
          defaultWifiId to validWifiCaps(),
          defaultVpnId to validVpnCaps(isBlocked = null),
        ),
        linkPropertiesByNetworkId = mapOf(defaultVpnId to validVpnLinkProps()),
      ),
    )
    assertEquals(
      EligibilityDecision.Blocked(listOf(EligibilityBlocker.UNKNOWN_NETWORK_STATE)),
      ShareEligibility.evaluate(unknownBlockedSnap, defaultPolicy),
    )
  }

  @Test
  fun splitPhoneAddressAndProxyRouteAcrossTwoVpnIdsDoesNotCombine() {
    val vpnA = 200L
    val vpnB = 201L
    val snapshot = validSnapshot(
      network = NetworkObservationSnapshot(
        initialized = true,
        capabilitiesByNetworkId = mapOf(
          defaultWifiId to validWifiCaps(),
          vpnA to validVpnCaps(networkId = vpnA),
          vpnB to validVpnCaps(networkId = vpnB),
        ),
        linkPropertiesByNetworkId = mapOf(
          vpnA to validVpnLinkProps(
            networkId = vpnA,
            linkAddresses = listOf(defaultPolicy.phoneAddress),
            routes = listOf(VpnRoute("10.200.0.0", 24)),
          ),
          vpnB to validVpnLinkProps(
            networkId = vpnB,
            linkAddresses = listOf("10.200.0.2"),
            routes = listOf(VpnRoute("10.100.0.0", 24)),
          ),
        ),
      ),
    )
    val decision = ShareEligibility.evaluate(snapshot, defaultPolicy)
    assertBlockedWith(
      decision,
      EligibilityBlocker.VPN_MISSING_PHONE_ADDRESS,
      EligibilityBlocker.VPN_ROUTES_MISSING_PROXY_ADDRESS,
    )
  }

  @Test
  fun ambiguousDuplicateMatchingVpnsFailClosed() {
    val vpnA = 200L
    val vpnB = 201L
    val snapshot = validSnapshot(
      network = NetworkObservationSnapshot(
        initialized = true,
        capabilitiesByNetworkId = mapOf(
          defaultWifiId to validWifiCaps(),
          vpnA to validVpnCaps(networkId = vpnA),
          vpnB to validVpnCaps(networkId = vpnB),
        ),
        linkPropertiesByNetworkId = mapOf(
          vpnA to validVpnLinkProps(networkId = vpnA),
          vpnB to validVpnLinkProps(networkId = vpnB),
        ),
      ),
    )
    val decision = ShareEligibility.evaluate(snapshot, defaultPolicy)
    assertEquals(
      EligibilityDecision.Blocked(listOf(EligibilityBlocker.UNKNOWN_NETWORK_STATE)),
      decision,
    )
  }

  // ---- Attendance, Notifications, Origin & Grant ----

  @Test
  fun lockedOrUnknownDeviceUnlockStateBlocks() {
    assertEquals(
      EligibilityDecision.Blocked(listOf(EligibilityBlocker.PHONE_LOCKED)),
      ShareEligibility.evaluate(validSnapshot(isDeviceUnlocked = false), defaultPolicy),
    )
    assertEquals(
      EligibilityDecision.Blocked(listOf(EligibilityBlocker.PHONE_LOCKED)),
      ShareEligibility.evaluate(validSnapshot(isDeviceUnlocked = null), defaultPolicy),
    )
  }

  @Test
  fun deniedOrUnknownNotificationVisibilityBlocks() {
    assertEquals(
      EligibilityDecision.Blocked(listOf(EligibilityBlocker.NOTIFICATION_VISIBILITY_DENIED)),
      ShareEligibility.evaluate(validSnapshot(notificationsVisible = false), defaultPolicy),
    )
    assertEquals(
      EligibilityDecision.Blocked(listOf(EligibilityBlocker.NOTIFICATION_VISIBILITY_DENIED)),
      ShareEligibility.evaluate(validSnapshot(notificationsVisible = null), defaultPolicy),
    )
  }

  @Test
  fun wrongOrInvalidPairedOriginBlocksWithConnectViaWgHomeAction() {
    val badOrigins = listOf(
      null,
      "",
      "https://other.canicode.dev",
      "http://wg-home.canicode.dev",
      "https://wg-home.canicode.dev/",
      "https://wg-home.canicode.dev:443",
      "https://WG-HOME.canicode.dev",
      "https://localhost",
      "https://127.0.0.1",
      "https://user@wg-home.canicode.dev",
      " https://wg-home.canicode.dev",
    )

    for (origin in badOrigins) {
      val decision = ShareEligibility.evaluate(validSnapshot(pairedOrigin = origin), defaultPolicy)
      assertEquals(
        "Origin '$origin' must emit WRONG_HTTPS_ORIGIN",
        EligibilityDecision.Blocked(listOf(EligibilityBlocker.WRONG_HTTPS_ORIGIN)),
        decision,
      )
    }

    assertEquals("wrong_https_origin", EligibilityBlocker.WRONG_HTTPS_ORIGIN.wireCode)
    assertEquals("Connect via wg-home", EligibilityBlocker.WRONG_HTTPS_ORIGIN.actionLabel)
    assertTrue(EligibilityBlocker.WRONG_HTTPS_ORIGIN.message.contains("Connect via wg-home"))
  }

  @Test
  fun ungrantedSessionBlocks() {
    assertEquals(
      EligibilityDecision.Blocked(listOf(EligibilityBlocker.SESSION_UNGRANTED)),
      ShareEligibility.evaluate(validSnapshot(grant = null), defaultPolicy),
    )
    assertEquals(
      EligibilityDecision.Blocked(listOf(EligibilityBlocker.SESSION_UNGRANTED)),
      ShareEligibility.evaluate(
        validSnapshot(grant = ShareGrantSnapshot(granted = false, expiresAtEpochMs = validExpiryMs)),
        defaultPolicy,
      ),
    )
  }

  @Test
  fun expiredOrUnknownExpiryGrantBlocks() {
    // Exact boundary: now == expiresAt => expired.
    assertEquals(
      EligibilityDecision.Blocked(listOf(EligibilityBlocker.SESSION_EXPIRED)),
      ShareEligibility.evaluate(
        validSnapshot(
          grant = ShareGrantSnapshot(granted = true, expiresAtEpochMs = nowMs),
          nowEpochMs = nowMs,
        ),
        defaultPolicy,
      ),
    )

    // Strictly past expiry.
    assertEquals(
      EligibilityDecision.Blocked(listOf(EligibilityBlocker.SESSION_EXPIRED)),
      ShareEligibility.evaluate(
        validSnapshot(
          grant = ShareGrantSnapshot(granted = true, expiresAtEpochMs = nowMs - 1L),
          nowEpochMs = nowMs,
        ),
        defaultPolicy,
      ),
    )

    // Missing expiry or missing clock => fail closed.
    assertEquals(
      EligibilityDecision.Blocked(listOf(EligibilityBlocker.SESSION_EXPIRED)),
      ShareEligibility.evaluate(
        validSnapshot(
          grant = ShareGrantSnapshot(granted = true, expiresAtEpochMs = null),
          nowEpochMs = nowMs,
        ),
        defaultPolicy,
      ),
    )
    assertEquals(
      EligibilityDecision.Blocked(listOf(EligibilityBlocker.SESSION_EXPIRED)),
      ShareEligibility.evaluate(
        validSnapshot(nowEpochMs = null),
        defaultPolicy,
      ),
    )

    // Strictly 1ms before expiry => eligible.
    assertTrue(
      ShareEligibility.evaluate(
        validSnapshot(
          grant = ShareGrantSnapshot(granted = true, expiresAtEpochMs = nowMs + 1L),
          nowEpochMs = nowMs,
        ),
        defaultPolicy,
      ).eligible,
    )
  }

  // ---- Invalid Policy Inputs Fail Closed ----

  @Test
  fun invalidPolicyAddressesOrOriginsFailClosed() {
    val badPolicies = listOf(
      defaultPolicy.copy(phoneAddress = "127.0.0.1"),
      defaultPolicy.copy(phoneAddress = "0.0.0.0"),
      defaultPolicy.copy(phoneAddress = "169.254.1.1"),
      defaultPolicy.copy(phoneAddress = "224.0.0.1"),
      defaultPolicy.copy(proxyAddress = "::1"),
      defaultPolicy.copy(proxyAddress = "fe80::1"),
      defaultPolicy.copy(proxyAddress = defaultPolicy.phoneAddress),
      defaultPolicy.copy(origin = "http://wg-home.canicode.dev"),
      defaultPolicy.copy(origin = "https://localhost"),
      defaultPolicy.copy(origin = "https://127.1"),
      defaultPolicy.copy(origin = "https://0x7f000001"),
      defaultPolicy.copy(origin = "https://0x7f.0.0.0x1"),
    )

    for (policy in badPolicies) {
      val decision = ShareEligibility.evaluate(
        validSnapshot(pairedOrigin = policy.origin),
        policy,
      )
      assertFalse("Policy $policy must fail closed", decision.eligible)
    }
  }

  @Test
  fun httpsOriginValidationMatchesContractIpv6CanonicalizationAndTrailingDot() {
    val acceptedOrigins = listOf(
      "https://wg-home.canicode.dev.",
      "https://wg-home.canicode.dev.:8443",
      "https://[fd00:100::1]",
      "https://[fd00:100::1]:8443",
      "https://[fd00:0:1:2:3:4:5:6]",
      "https://[fd00::1:0:0:2:3]",
    )
    for (origin in acceptedOrigins) {
      val policy = defaultPolicy.copy(origin = origin)
      val decision = ShareEligibility.evaluate(validSnapshot(pairedOrigin = origin), policy)
      assertEquals(
        "Origin '$origin' must be Eligible",
        EligibilityDecision.Eligible(defaultWifiId, defaultVpnId),
        decision,
      )
    }

    // Trailing dot vs non-trailing dot must still require exact match.
    val trailingDotMismatch = ShareEligibility.evaluate(
      validSnapshot(pairedOrigin = "https://wg-home.canicode.dev."),
      defaultPolicy.copy(origin = "https://wg-home.canicode.dev"),
    )
    assertEquals(
      EligibilityDecision.Blocked(listOf(EligibilityBlocker.WRONG_HTTPS_ORIGIN)),
      trailingDotMismatch,
    )

    val rejectedOrigins = listOf(
      "https://[fd00:0100::1]",
      "https://[fd00:100:0:0:0:0:0:1]",
      "https://[fd00::1:2:3:4:5:6]",
      "https://[fd00:0:0:1:0:0:2:3]",
      "https://[fd00:0:0:1::2:3]",
      "https://10.100.0.1.",
      "https://127.0.0.1.",
      "https://127.1.",
      "https://0x7f000001.",
      "https://localhost.",
      "https://foo.localhost.",
      "https://.",
      "https://wg-home.canicode.dev..",
    )
    for (origin in rejectedOrigins) {
      val policy = defaultPolicy.copy(origin = origin)
      val decision = ShareEligibility.evaluate(validSnapshot(pairedOrigin = origin), policy)
      assertFalse("Non-canonical origin '$origin' must fail closed", decision.eligible)
      assertTrue(EligibilityBlocker.WRONG_HTTPS_ORIGIN in decision.blockers)
    }
  }

  // ---- Contract Wire-Code Alignment & Determinism ----

  @Test
  fun blockerWireCodesMatchFrozenContractExactly() {
    val expectedWireCodes = listOf(
      "airplane_mode_off",
      "non_wifi_physical_network",
      "unvalidated_network",
      "metered_wifi",
      "captive_portal",
      "blocked_or_suspended_network",
      "cellular_or_alternate_upstream_present",
      "multiple_physical_internet_paths",
      "vpn_missing",
      "vpn_missing_phone_address",
      "vpn_routes_missing_proxy_address",
      "conflicting_vpn_underlay",
      "unknown_network_state",
      "phone_locked",
      "notification_visibility_denied",
      "wrong_https_origin",
      "session_ungranted",
      "session_expired",
    )
    assertEquals(expectedWireCodes, EligibilityBlocker.entries.map { it.wireCode })
    for (blocker in EligibilityBlocker.entries) {
      assertTrue(blocker.message.isNotBlank())
      if (blocker == EligibilityBlocker.WRONG_HTTPS_ORIGIN) {
        assertEquals("Connect via wg-home", blocker.actionLabel)
      } else {
        assertNull(blocker.actionLabel)
      }
    }
  }

  @Test
  fun multipleFailuresProduceCanonicalDeduplicatedBlockerOrder() {
    val decision = ShareEligibility.evaluate(
      validSnapshot(
        airplaneModeOn = 0,
        isDeviceUnlocked = false,
        notificationsVisible = false,
        pairedOrigin = "https://other.example.com",
        grant = null,
        network = NetworkObservationSnapshot(
          initialized = true,
          capabilitiesByNetworkId = mapOf(
            defaultWifiId to validWifiCaps(
              isValidated = false,
              isNotMetered = false,
              isTemporarilyNotMetered = true,
              hasCaptivePortal = true,
              isBlocked = true,
            ),
          ),
          linkPropertiesByNetworkId = emptyMap(),
        ),
      ),
      defaultPolicy,
    )

    assertEquals(
      EligibilityDecision.Blocked(
        listOf(
          EligibilityBlocker.AIRPLANE_MODE_OFF,
          EligibilityBlocker.UNVALIDATED_NETWORK,
          EligibilityBlocker.METERED_WIFI,
          EligibilityBlocker.CAPTIVE_PORTAL,
          EligibilityBlocker.BLOCKED_OR_SUSPENDED_NETWORK,
          EligibilityBlocker.VPN_MISSING,
          EligibilityBlocker.PHONE_LOCKED,
          EligibilityBlocker.NOTIFICATION_VISIBILITY_DENIED,
          EligibilityBlocker.WRONG_HTTPS_ORIGIN,
          EligibilityBlocker.SESSION_UNGRANTED,
        ),
      ),
      decision,
    )
  }
}

package dev.canicode.mobile.data

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.delay
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import uniffi.canicode_mobile_ffi.ProjectionSnapshot
import uniffi.canicode_mobile_ffi.ServerRoute

@OptIn(ExperimentalCoroutinesApi::class)

class FailoverConnectorTest {
    private class FakeConn(private val origin: String) : RpcConnectionHandle {
        var disconnected = false
        override fun origin(): String = origin
        override suspend fun shellSnapshot(): ProjectionSnapshot = ProjectionSnapshot(0u, "{}")
        override suspend fun threadSnapshot(threadId: String): ProjectionSnapshot = ProjectionSnapshot(0u, "{}")
        override suspend fun history(threadId: String, cursor: String): String = error("No history in dial test")
        override suspend fun send(frameJson: String) = Unit
        override suspend fun receive(): String = "{}"
        override fun disconnect() { disconnected = true }
    }

    @Test
    fun lanHangingExceedingTimeoutFailsOverToVpnWithin1500Ms() = runTest {
        val connector = FailoverConnector(lanAttemptTimeoutMs = 1_500L)
        val lan = ClassifiedRoute("lan-1", RouteKind.LAN, ServerRoute("http://192.168.1.20:3773", "tok"))
        val vpn = ClassifiedRoute("vpn-1", RouteKind.VPN, ServerRoute("https://atlas.ts.net", "tok"))

        val startVirtualMs = testScheduler.currentTime
        val result = connector.connect("env-1", listOf(vpn, lan)) { route ->
            if (route.route.origin == lan.route.origin) {
                delay(10_000L) // Hangs well beyond 1.5s budget
                FakeConn(route.route.origin)
            } else {
                delay(50L)
                FakeConn(route.route.origin)
            }
        }
        val elapsedMs = testScheduler.currentTime - startVirtualMs
        assertEquals("vpn-1", result.route.connectionId)
        assertTrue(result.usedFailover)
        assertEquals(2, result.attemptedCount)
        assertTrue("Expected failover close to 1550ms, got $elapsedMs", elapsedMs in 1_500L..1_650L)
    }

    @Test
    fun fastLanConnectsDirectlyWithoutTouchingVpn() = runTest {
        val connector = FailoverConnector()
        val lan = ClassifiedRoute("lan-1", RouteKind.LAN, ServerRoute("http://192.168.1.20:3773", "tok"))
        val vpn = ClassifiedRoute("vpn-1", RouteKind.VPN, ServerRoute("https://100.80.1.2", "tok"))
        var vpnTouched = false

        val result = connector.connect("env-1", listOf(vpn, lan)) { route ->
            if (route.route.origin == vpn.route.origin) vpnTouched = true
            FakeConn(route.route.origin)
        }
        assertEquals("lan-1", result.route.connectionId)
        assertFalse(result.usedFailover)
        assertFalse(vpnTouched)
    }

    @Test
    fun classifiesLanAndVpnRoutesAccurately() {
        assertEquals(RouteKind.LAN, FailoverConnector.classifyRoute("https://server.lan.example.org", null, "BearerConnectionTarget"))
        assertEquals(RouteKind.VPN, FailoverConnector.classifyRoute("https://server.vpn.example.org", null, "BearerConnectionTarget"))
        assertEquals(RouteKind.LAN, FailoverConnector.classifyRoute("http://192.168.1.50:3773", null, "BearerConnectionTarget"))
        assertEquals(RouteKind.VPN, FailoverConnector.classifyRoute("http://100.100.1.5:3773", null, "BearerConnectionTarget"))
        assertEquals(RouteKind.VPN, FailoverConnector.classifyRoute("https://atlas.example.ts.net", null, "BearerConnectionTarget"))
        assertEquals(RouteKind.VPN, FailoverConnector.classifyRoute("https://wg.example.org", "wireguard", "BearerConnectionTarget"))
        assertEquals(RouteKind.VPN, FailoverConnector.classifyRoute("https://relay.example.org", null, "RelayConnectionTarget"))
    }
}

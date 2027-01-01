package dev.canicode.mobile.data

import dev.canicode.mobile.migration.ValidatedDpopKey
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.withTimeoutOrNull
import uniffi.canicode_mobile_ffi.EnvironmentSession
import uniffi.canicode_mobile_ffi.ProjectionSnapshot
import uniffi.canicode_mobile_ffi.RpcConnection
import uniffi.canicode_mobile_ffi.ServerRoute
import java.net.URI
import java.util.concurrent.ConcurrentHashMap

enum class RouteKind {
    LAN,
    VPN,
}

data class ClassifiedRoute(
    val connectionId: String,
    val kind: RouteKind,
    val route: ServerRoute,
    val proofKey: ValidatedDpopKey? = null,
    val expiresAt: Long = Long.MAX_VALUE,
    val relay: Boolean = false,
) {
    override fun toString() = "ClassifiedRoute(kind=$kind, dpop=${proofKey != null})"
}

interface RpcConnectionHandle : AutoCloseable {
    fun origin(): String
    suspend fun shellSnapshot(): ProjectionSnapshot
    suspend fun threadSnapshot(threadId: String): ProjectionSnapshot
    suspend fun history(threadId: String, cursor: String): String
    suspend fun send(frameJson: String)
    suspend fun receive(): String
    fun disconnect()
    override fun close() = disconnect()
}

class UniffiRpcConnectionHandle(
    private val connection: RpcConnection,
    private val token: String,
) : RpcConnectionHandle {
    override fun origin(): String = connection.origin()
    override suspend fun shellSnapshot(): ProjectionSnapshot = connection.shellSnapshot()
    override suspend fun threadSnapshot(threadId: String): ProjectionSnapshot = connection.threadSnapshot(threadId)
    override suspend fun history(threadId: String, cursor: String): String =
        mobileHttp.fetch(historyRequest(origin(), threadId, cursor).header("Authorization", "Bearer $token").build())
    override suspend fun send(frameJson: String) = connection.send(frameJson)
    override suspend fun receive(): String = connection.receive()
    override fun disconnect() {
        connection.disconnect()
        connection.close()
    }
}

fun interface RouteDialer {
    suspend fun dial(route: ClassifiedRoute): RpcConnectionHandle
}

class UniffiRouteDialer(
    private val session: EnvironmentSession,
    private val environmentId: String,
    private val repository: AppRepository,
) : RouteDialer {
    override suspend fun dial(route: ClassifiedRoute): RpcConnectionHandle =
        if (route.proofKey == null) UniffiRpcConnectionHandle(session.connect(listOf(route.route)), route.route.accessToken)
        else DpopConnection.open(environmentId, route, repository)
}

data class FailoverConnectResult(
    val connection: RpcConnectionHandle,
    val route: ClassifiedRoute,
    val usedFailover: Boolean,
    val attemptedCount: Int,
)

/**
 * Connects to an environment with LAN-first priority and <= 1.5 s per-attempt failover to VPN routes.
 * Remembers the last working route per environment.
 */
class FailoverConnector(
    private val lanAttemptTimeoutMs: Long = LAN_FAILOVER_TIMEOUT_MS,
    private val vpnAttemptTimeoutMs: Long = VPN_ATTEMPT_TIMEOUT_MS,
) {
    private val preferredByEnvironment = ConcurrentHashMap<String, String>()

    init {
        require(lanAttemptTimeoutMs in 1L..LAN_FAILOVER_TIMEOUT_MS) {
            "LAN attempt timeout must be <= ${LAN_FAILOVER_TIMEOUT_MS}ms"
        }
    }

    suspend fun connect(
        environmentId: String,
        routes: List<ClassifiedRoute>,
        dialer: RouteDialer,
    ): FailoverConnectResult {
        require(routes.isNotEmpty()) { "No dialable routes for environment $environmentId" }

        val preferredConnId = preferredByEnvironment[environmentId]
        val ordered = orderRoutes(routes, preferredConnId)
        var attempts = 0
        var lastError: Throwable? = null

        for (candidate in ordered) {
            attempts += 1
            val budgetMs = if (candidate.kind == RouteKind.LAN) lanAttemptTimeoutMs else vpnAttemptTimeoutMs
            val result = tryDialWithBudget(candidate, budgetMs, dialer)
            if (result.connection != null) {
                preferredByEnvironment[environmentId] = candidate.connectionId
                return FailoverConnectResult(
                    connection = result.connection,
                    route = candidate,
                    usedFailover = attempts > 1,
                    attemptedCount = attempts,
                )
            }
            if (result.error != null) {
                lastError = result.error
            }
        }

        throw IllegalStateException(
            "Unable to connect to environment after $attempts route attempt(s)",
            lastError,
        )
    }

    private data class DialAttempt(
        val connection: RpcConnectionHandle? = null,
        val error: Throwable? = null,
    )

    private suspend fun tryDialWithBudget(
        route: ClassifiedRoute,
        timeoutMs: Long,
        dialer: RouteDialer,
    ): DialAttempt {
        var opened: RpcConnectionHandle? = null
        return try {
            val handle = withTimeoutOrNull(timeoutMs) {
                dialer.dial(route).also { opened = it }
            }
            if (handle == null) {
                opened?.disconnect()
                DialAttempt(error = RuntimeException("Route dial timed out after ${timeoutMs}ms"))
            } else {
                DialAttempt(connection = handle)
            }
        } catch (ce: CancellationException) {
            opened?.disconnect()
            throw ce
        } catch (t: Throwable) {
            opened?.disconnect()
            DialAttempt(error = t)
        }
    }

    companion object {
        const val LAN_FAILOVER_TIMEOUT_MS = 1_500L
        const val VPN_ATTEMPT_TIMEOUT_MS = 15_000L

        private val VPN_HINTS = setOf("tailscale", "wireguard", "vpn")

        fun classifyRoute(
            httpBaseUrl: String?,
            networkHint: String?,
            targetTag: String,
        ): RouteKind {
            if (networkHint?.lowercase() in VPN_HINTS || targetTag == "RelayConnectionTarget") {
                return RouteKind.VPN
            }
            val host = runCatching { URI(httpBaseUrl.orEmpty()).host?.lowercase().orEmpty() }.getOrDefault("")
            if (host.contains(".vpn.") || host.endsWith(".vpn") || host.endsWith(".ts.net") ||
                host.endsWith(".wg") || host.contains("wireguard") || host.startsWith("fd") || host.startsWith("fc")
            ) {
                return RouteKind.VPN
            }
            if (isTailscaleCgnatIpv4(host)) {
                return RouteKind.VPN
            }
            return RouteKind.LAN
        }

        fun orderRoutes(
            routes: List<ClassifiedRoute>,
            preferredConnectionId: String?,
        ): List<ClassifiedRoute> {
            val lan = routes.filter { it.kind == RouteKind.LAN }
            val vpn = routes.filter { it.kind == RouteKind.VPN }
            val baseOrder = lan + vpn
            if (preferredConnectionId == null) return baseOrder
            val preferred = baseOrder.firstOrNull { it.connectionId == preferredConnectionId } ?: return baseOrder
            // Always prefer LAN first if LAN exists unless VPN was explicitly last working and is prioritized,
            // while keeping failover bounded.
            return listOf(preferred) + baseOrder.filterNot { it.connectionId == preferredConnectionId }
        }

        private fun isTailscaleCgnatIpv4(host: String): Boolean {
            val parts = host.split('.')
            if (parts.size != 4) return false
            val a = parts[0].toIntOrNull() ?: return false
            val b = parts[1].toIntOrNull() ?: return false
            return a == 100 && b in 64..127
        }
    }
}

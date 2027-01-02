package dev.canicode.mobile.data

import dev.canicode.mobile.migration.DpopKeyMaterial
import dev.canicode.mobile.migration.ValidatedDpopKey
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import okhttp3.Call
import okhttp3.Callback
import okhttp3.FormBody
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import org.json.JSONObject
import uniffi.canicode_mobile_ffi.ClientSession
import uniffi.canicode_mobile_ffi.PairedEnvironment
import uniffi.canicode_mobile_ffi.PairingTarget
import uniffi.canicode_mobile_ffi.ProjectionSnapshot
import uniffi.canicode_mobile_ffi.ServerRoute
import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

internal val mobileHttp = OkHttpClient.Builder().followRedirects(false).followSslRedirects(false)
    .retryOnConnectionFailure(false).callTimeout(60, TimeUnit.SECONDS).build()

internal suspend fun OkHttpClient.fetch(request: Request): String = suspendCancellableCoroutine { continuation ->
    val call = newCall(request)
    continuation.invokeOnCancellation { call.cancel() }
    call.enqueue(object : Callback {
        override fun onFailure(call: Call, e: IOException) = continuation.resumeWithException(IOException("Request failed"))
        override fun onResponse(call: Call, response: Response) {
            continuation.resumeWith(runCatching {
                response.use {
                    if (!it.isSuccessful) throw IOException("HTTP ${it.code}")
                    it.body?.string().orEmpty()
                }
            })
        }
    })
}

private fun request(url: String) = Request.Builder().url(url).header("x-t3-orchestration-protocol", "2")

private suspend fun descriptor(origin: String): JSONObject {
    val url = origin.toHttpUrl()
    require(url.username.isEmpty() && url.password.isEmpty() && url.query == null && url.fragment == null)
    return JSONObject(mobileHttp.fetch(request("$origin/.well-known/t3/environment").build())).also {
        require(it.optInt("orchestrationProtocolVersion", 2) == 2 && it.getString("environmentId").isNotBlank())
    }
}

private suspend fun exchange(origin: String, key: ValidatedDpopKey, subject: String, renewal: Boolean): JSONObject {
    val accessType = "urn:ietf:params:oauth:token-type:access_token"
    val form = FormBody.Builder().add("grant_type", "urn:ietf:params:oauth:grant-type:token-exchange")
        .add("subject_token", subject).add("requested_token_type", accessType)
        .add("subject_token_type", if (renewal) accessType else "urn:t3:params:oauth:token-type:environment-bootstrap")
    if (!renewal) form.add("client_device_type", "mobile").add("client_os", "android").add("client_label", "Canicode Android")
    val url = "$origin/oauth/token"
    val response = mobileHttp.fetch(request(url).post(form.build()).header("DPoP", key.proof("POST", url)).build())
    return JSONObject(response).also {
        require(it.getString("token_type") == "DPoP" && it.getLong("expires_in") > 0 && it.getString("access_token").isNotBlank())
    }
}

internal suspend fun pairEnvironment(session: ClientSession, target: PairingTarget, repository: AppRepository): String {
    val origin = target.origin.trimEnd('/')
    val descriptor = descriptor(origin)
    if (descriptor.optJSONObject("capabilities")?.optBoolean("accessTokenRenewal") != true) {
        val paired = session.pair(target)
        repository.savePairedEnvironment(paired)
        return paired.environmentId
    }
    val key = repository.proofKey() ?: DpopKeyMaterial.generate()
    val response = exchange(origin, key, target.token, false)
    val environmentId = descriptor.getString("environmentId")
    repository.savePairedEnvironment(PairedEnvironment(environmentId, descriptor.optString("label", environmentId),
        ServerRoute(origin, response.getString("access_token")), response.optString("scope"), response.getDouble("expires_in")), key)
    return environmentId
}

// The current UniFFI transport only accepts Bearer. Never downgrade a bound credential.
internal class DpopConnection private constructor(
    private val environmentId: String,
    private val route: ClassifiedRoute,
    private val repository: AppRepository,
) : WebSocketListener(), RpcConnectionHandle {
    private val key = requireNotNull(route.proofKey)
    private val renewal = Mutex()
    private var token = route.route.accessToken
    private var expiresAt = route.expiresAt
    private val incoming = Channel<String>(32)
    private val opened = CompletableDeferred<Unit>()
    private lateinit var socket: WebSocket

    override fun origin() = route.route.origin.trimEnd('/')
    override fun onOpen(webSocket: WebSocket, response: Response) { opened.complete(Unit) }
    override fun onMessage(webSocket: WebSocket, text: String) {
        if (incoming.trySend(text).isFailure) disconnect()
    }
    override fun onMessage(webSocket: WebSocket, bytes: ByteString) = onMessage(webSocket, bytes.utf8())
    override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
        webSocket.close(1000, null)
        incoming.close()
    }
    override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
        opened.completeExceptionally(IOException("WebSocket upgrade failed"))
        incoming.close()
    }
    override fun disconnect() {
        if (::socket.isInitialized) socket.cancel()
        incoming.close()
    }
    override suspend fun receive() = incoming.receive()
    override suspend fun send(frameJson: String) { check(socket.send(frameJson)) }

    private suspend fun authorized(builder: Request.Builder): Request {
        val access = renewal.withLock {
            if (System.currentTimeMillis() + 30_000 >= expiresAt) {
                val result = exchange(origin(), key, token, true)
                val next = result.getString("access_token")
                val expiry = System.currentTimeMillis() + result.getLong("expires_in") * 1000
                repository.saveRenewal(environmentId, route, next, expiry)
                token = next
                expiresAt = expiry
            }
            token
        }
        val req = builder.build()
        return builder.header("Authorization", "DPoP $access").header("DPoP", key.proof(req.method, req.url.toString(), access)).build()
    }

    internal suspend fun ticket(use: String, client: OkHttpClient = mobileHttp): String {
        val url = "${origin()}/api/auth/websocket-ticket/$use"
        val response = client.fetch(authorized(request(url).post(ByteArray(0).toRequestBody())))
        return JSONObject(response).getString("ticket").also { check(it.isNotBlank()) }
    }

    private suspend fun snapshot(url: String, threadId: String? = null): ProjectionSnapshot {
        val raw = mobileHttp.fetch(authorized(request(url)))
        val json = JSONObject(raw)
        if (threadId != null) check(json.getJSONObject("projection").getJSONObject("thread").getString("id") == threadId)
        return ProjectionSnapshot(json.getLong("snapshotSequence").toULong(), raw)
    }
    override suspend fun shellSnapshot() = snapshot("${origin()}/api/orchestration/shell")
    override suspend fun history(threadId: String, cursor: String): String =
        mobileHttp.fetch(authorized(historyRequest(origin(), threadId, cursor)))
    override suspend fun threadSnapshot(threadId: String): ProjectionSnapshot {
        require(threadId !in setOf(".", ".."))
        val url = "${origin()}/api/orchestration/threads".toHttpUrl().newBuilder().addPathSegment(threadId).build()
        return snapshot(url.toString(), threadId)
    }

    companion object {
        suspend fun open(envId: String, route: ClassifiedRoute, repo: AppRepository): DpopConnection {
            val connection = DpopConnection(envId, route, repo)
            val origin = connection.origin()
            check(descriptor(origin).getString("environmentId") == envId)
            val ticket = connection.ticket("rpc")
            val url = "$origin/ws".toHttpUrl().newBuilder().addQueryParameter("wsTicket", ticket).build()
            val req = request(url.toString()).header("DPoP", connection.key.proof("GET", url.toString(), ticket)).build()
            connection.socket = mobileHttp.newWebSocket(req, connection)
            try {
                connection.opened.await()
                return connection
            } catch (e: Exception) {
                connection.disconnect()
                throw e
            }
        }
    }
}

internal fun historyRequest(origin: String, threadId: String, cursor: String): Request.Builder {
    require(threadId !in setOf(".", ".."))
    val url = "${origin.trimEnd('/')}/api/orchestration/threads".toHttpUrl().newBuilder()
        .addPathSegment(threadId).addPathSegment("history").addQueryParameter("cursor", cursor).build()
    return request(url.toString())
}

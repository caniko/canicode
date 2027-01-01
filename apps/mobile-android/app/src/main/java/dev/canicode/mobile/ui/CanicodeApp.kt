package dev.canicode.mobile.ui

import android.app.Activity
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import dev.canicode.mobile.CanicodeApplication
import dev.canicode.mobile.data.CapturedIncomingShare
import dev.canicode.mobile.data.DeliveryQueue
import dev.canicode.mobile.data.DpopConnection
import dev.canicode.mobile.data.pairEnvironment
import dev.canicode.mobile.data.ProjectShellProjection
import dev.canicode.mobile.data.ProjectionParser
import dev.canicode.mobile.data.RpcConnectionHandle
import dev.canicode.mobile.data.ShellProjectionState
import dev.canicode.mobile.data.StoredEnvironment
import dev.canicode.mobile.data.StoredIncomingShareRecord
import dev.canicode.mobile.data.StoredOutboxRecord
import dev.canicode.mobile.data.ThreadDetailProjectionState
import dev.canicode.mobile.data.ThreadShellProjection
import dev.canicode.mobile.data.UniffiRouteDialer
import dev.canicode.mobile.migration.MigrationReceipt
import dev.canicode.mobile.migration.MigrationState
import dev.canicode.mobile.qr.QrPairingScreen
import dev.canicode.mobile.terminal.TerminalController
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import uniffi.canicode_mobile_ffi.ClientSession
import uniffi.canicode_mobile_ffi.MobileException
import uniffi.canicode_mobile_ffi.PairingTarget
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicLong

private enum class AppScreen {
    THREADS,
    DETAIL,
    QR_PAIR,
    ANDROID_SHARE,
    DIAGNOSTICS,
}

@Composable
fun CanicodeApp(
    app: CanicodeApplication,
    activity: Activity,
    pendingPairingUri: String?,
    onConsumePairingUri: () -> Unit,
    latestIncomingShare: CapturedIncomingShare?,
    onConsumeIncomingShareBanner: () -> Unit,
) {
    var migrationState by remember { mutableStateOf(app.migrationState) }

    Surface(modifier = Modifier.fillMaxSize()) {
        Box(modifier = Modifier.safeDrawingPadding()) {
            when (val state = migrationState) {
                is MigrationState.Pending -> {
                    Column(modifier = Modifier.padding(24.dp)) {
                        Text("Preparing local storage…", style = MaterialTheme.typography.titleMedium)
                    }
                }
                is MigrationState.Failed -> {
                    // Hard pre-connection gate: never connect or overwrite Expo data when migration fails.
                    Column(
                        modifier = Modifier
                            .fillMaxSize()
                            .padding(24.dp),
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Text("Upgrade Migration Blocked", style = MaterialTheme.typography.titleLarge)
                        Card(modifier = Modifier.fillMaxWidth()) {
                            Column(
                                modifier = Modifier.padding(16.dp),
                                verticalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Text(
                                    text = "Error code: ${state.code.wireCode}",
                                    style = MaterialTheme.typography.labelMedium,
                                    color = MaterialTheme.colorScheme.error,
                                )
                                Text(
                                    text = state.safeMessage,
                                    style = MaterialTheme.typography.bodyMedium,
                                )
                                Text(
                                    text = "Your existing Expo data was preserved untouched and no network connections were opened.",
                                    style = MaterialTheme.typography.bodyMedium,
                                )
                            }
                        }
                        Button(onClick = { migrationState = app.retryMigration() }) {
                            Text("Retry Migration")
                        }
                    }
                }
                is MigrationState.Ready -> {
                    ReadyAppContent(
                        app = app,
                        activity = activity,
                        receipt = state.receipt,
                        pendingPairingUri = pendingPairingUri,
                        onConsumePairingUri = onConsumePairingUri,
                        latestIncomingShare = latestIncomingShare,
                        onConsumeIncomingShareBanner = onConsumeIncomingShareBanner,
                    )
                }
            }
        }
    }
}

@Composable
private fun ReadyAppContent(
    app: CanicodeApplication,
    activity: Activity,
    receipt: MigrationReceipt,
    pendingPairingUri: String?,
    onConsumePairingUri: () -> Unit,
    latestIncomingShare: CapturedIncomingShare?,
    onConsumeIncomingShareBanner: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    val repo = app.repository
    val rpcIdCounter = remember { AtomicLong(1L) }
    var delivery by remember { mutableStateOf<DeliveryQueue?>(null) }
    var pendingDraftFlush by remember { mutableStateOf<Job?>(null) }
    var dialing by remember { mutableStateOf<Job?>(null) }
    var terminalId by remember { mutableStateOf(-1L) }
    val pendingResponses = remember { ConcurrentHashMap.newKeySet<Long>() }
    var actionError by remember { mutableStateOf<String?>(null) }

    var screen by remember { mutableStateOf(AppScreen.THREADS) }
    var environments by remember { mutableStateOf<List<StoredEnvironment>>(emptyList()) }
    var projects by remember { mutableStateOf<List<ProjectShellProjection>>(emptyList()) }
    var threads by remember { mutableStateOf<List<ThreadShellProjection>>(emptyList()) }
    var shellSequence by remember { mutableStateOf(0L) }
    var incomingShares by remember { mutableStateOf<List<StoredIncomingShareRecord>>(emptyList()) }
    var allOutbox by remember { mutableStateOf<List<StoredOutboxRecord>>(emptyList()) }
    var connectionBadge by remember { mutableStateOf("Offline (cached)") }
    var activeConnection by remember { mutableStateOf<RpcConnectionHandle?>(null) }
    var activeEnvId by remember { mutableStateOf<String?>(null) }
    var streamJob by remember { mutableStateOf<Job?>(null) }
    var shellStreamReqId by remember { mutableStateOf(-1L) }
    var threadStreamReqId by remember { mutableStateOf(-1L) }
    var selectedDetail by remember { mutableStateOf<ThreadDetailProjectionState?>(null) }
    var draftText by remember { mutableStateOf("") }
    var draftAttachments by remember { mutableStateOf<List<String>>(emptyList()) }
    var pairingStatus by remember { mutableStateOf<String?>(null) }
    var pairingInFlight by remember { mutableStateOf(false) }

    val clientSession = remember {
        runCatching { ClientSession(repo.draftOrigin) }.getOrNull()
    }

    fun interrupt(id: Long) {
        val conn = activeConnection ?: return
        if (id > 0) scope.launch {
            runCatching { conn.send(JSONObject().put("_tag", "Interrupt").put("requestId", id).toString()) }
        }
    }

    val terminalController = remember {
        TerminalController(
            onGeometry = { cols, rows, opening ->
                val detail = selectedDetail ?: return@TerminalController
                val conn = activeConnection?.takeIf { activeEnvId == detail.environmentId } ?: return@TerminalController
                val id = rpcIdCounter.getAndIncrement()
                if (opening) terminalId = id
                val payload = JSONObject().put("threadId", detail.threadId).put("terminalId", "default")
                    .put("cols", cols).put("rows", rows)
                if (opening) {
                    val shell = ShellProjectionState(shellSequence, projects, threads)
                    payload.put("cwd", shell.terminalCwd(detail.environmentId, detail.threadId))
                }
                runCatching {
                    conn.send(ProjectionParser.buildRpcRequestFrame(id, if (opening) "terminal.attach" else "terminal.resize", payload))
                }
            },
            onDetach = { interrupt(terminalId); terminalId = -1L },
            onPtyWrite = { bytes ->
                val conn = activeConnection ?: return@TerminalController
                val threadId = selectedDetail?.threadId ?: return@TerminalController
                if (activeEnvId != selectedDetail?.environmentId || terminalId < 0) return@TerminalController
                val frame = ProjectionParser.buildRpcRequestFrame(
                    id = rpcIdCounter.getAndIncrement(),
                    tag = "terminal.write",
                    payload = JSONObject()
                        .put("threadId", threadId)
                        .put("terminalId", "default")
                        .put("data", String(bytes, Charsets.UTF_8)),
                )
                runCatching { conn.send(frame) }
            },
        )
    }

    fun reloadLocalState() {
        environments = repo.listEnvironments()
        incomingShares = repo.listIncomingShares()
        allOutbox = repo.listOutboxMessages()
        val cachedShells = repo.loadCachedShellSnapshots()
        val loadedProjects = mutableListOf<ProjectShellProjection>()
        val loadedThreads = mutableListOf<ThreadShellProjection>()
        var maxSeq = 0L
        for ((envId, json) in cachedShells) {
            runCatching { ProjectionParser.parseShellSnapshot(envId, json) }.onSuccess { parsed ->
                loadedProjects.addAll(parsed.projects)
                loadedThreads.addAll(parsed.threads)
                maxSeq = maxOf(maxSeq, parsed.sequence)
            }
        }
        projects = loadedProjects
        threads = loadedThreads
        shellSequence = maxSeq
    }

    fun startLiveStreamLoop(envId: String, conn: RpcConnectionHandle) {
        streamJob?.cancel()
        val drafts = clientSession?.environment(envId) ?: return
        val queue = DeliveryQueue(envId, repo, conn, rpcIdCounter, drafts) { changed ->
            withContext(Dispatchers.Main) {
                val detail = selectedDetail ?: return@withContext
                val key = "$envId:${detail.threadId}"
                if (activeConnection !== conn || detail.environmentId != envId || key !in changed) return@withContext
                val current = repo.listDrafts().firstOrNull { it.draftKey == key }
                draftText = current?.text.orEmpty()
                draftAttachments = current?.attachmentNames.orEmpty()
            }
        }
        delivery = queue
        streamJob = scope.launch(Dispatchers.IO) {
            val sender = launch {
                queue.run {
                    val remaining = repo.listOutboxMessages()
                    withContext(Dispatchers.Main) { if (activeConnection === conn) allOutbox = remaining }
                }
            }
            val subId = rpcIdCounter.getAndIncrement()
            shellStreamReqId = subId
            val subFrame = ProjectionParser.buildRpcRequestFrame(
                id = subId,
                tag = "orchestration.subscribeShell",
                payload = JSONObject(),
            )
            val draftId = rpcIdCounter.getAndIncrement()
            if (runCatching {
                conn.send(subFrame)
                conn.send(ProjectionParser.buildRpcRequestFrame(draftId, "composerDrafts.subscribe"))
            }.isFailure) conn.disconnect()
            while (isActive) {
                val raw = runCatching { conn.receive() }.getOrNull() ?: break
                val frames = runCatching { ProjectionParser.parseRpcServerFrames(raw) }.getOrDefault(emptyList())
                for (frame in frames) {
                    val tag = frame.optString("_tag", "")
                    val reqId = frame.optLong("requestId", -1L)
                    when (tag) {
                        "Chunk" -> {
                            if (reqId > 0L) {
                                runCatching { conn.send(ProjectionParser.buildRpcAckFrame(reqId)) }
                            }
                            val values = frame.optJSONArray("values") ?: JSONArray()
                            for (i in 0 until values.length()) {
                                val item = values.optJSONObject(i) ?: continue
                                when (reqId) {
                                    draftId -> try {
                                        queue.receiveDrafts(item)
                                    } catch (_: MobileException) {
                                        withContext(Dispatchers.Main) { actionError = "Could not sync composer drafts." }
                                    }
                                    shellStreamReqId -> {
                                        withContext(Dispatchers.Main) {
                                            val updated = ProjectionParser.applyShellStreamValue(
                                                environmentId = envId,
                                                current = ShellProjectionState(shellSequence, projects, threads),
                                                value = item,
                                            )
                                            shellSequence = updated.sequence
                                            projects = updated.projects
                                            threads = updated.threads
                                            connectionBadge = "Connected • live seq ${updated.sequence}"
                                        }
                                    }
                                    terminalId -> withContext(Dispatchers.Main) {
                                        if (reqId == terminalId) terminalController.onRemoteEvent(item)
                                    }
                                    threadStreamReqId -> {
                                        val snapshot = if (item.optString("kind") == "snapshot") item.toString() else null
                                        val parsed = snapshot?.let { ProjectionParser.parseThreadDetailSnapshot(envId, it) }
                                        val applied = withContext(Dispatchers.Main) {
                                            val cur = selectedDetail ?: return@withContext false
                                            if (reqId != threadStreamReqId || cur.environmentId != envId) return@withContext false
                                            if (parsed != null && (parsed.threadId != cur.threadId || parsed.sequence < cur.sequence)) return@withContext false
                                            selectedDetail = parsed ?: ProjectionParser.applyThreadStreamValue(cur, item)
                                            true
                                        }
                                        if (applied && parsed != null) {
                                            runCatching { repo.saveCachedThreadSnapshot(envId, parsed.threadId, snapshot) }
                                        }
                                    }
                                }
                            }
                        }
                        "Exit" -> {
                            val exitObj = frame.optJSONObject("exit")
                            val success = exitObj?.optString("_tag", "") == "Success"
                            if (exitObj != null) queue.complete(reqId, exitObj)
                            if (pendingResponses.remove(reqId) && !success) {
                                withContext(Dispatchers.Main) { actionError = "The server rejected the response." }
                            }
                            if (reqId == terminalId) withContext(Dispatchers.Main) {
                                if (reqId == terminalId) terminalController.streamEnded(success)
                            }
                        }
                    }
                }
            }
            sender.cancel()
            withContext(Dispatchers.Main) {
                if (activeConnection === conn) {
                    delivery = null
                    activeConnection = null
                    activeEnvId = null
                    terminalController.detach()
                    connectionBadge = "Offline (cached)"
                }
            }
        }
    }

    fun connectPrimaryEnvironment(preferred: String? = null) {
        val session = clientSession ?: return
        val firstEnv = environments.firstOrNull {
            it.enabled && it.routes.any { route -> route.hasCredential } && (preferred == null || it.environmentId == preferred)
        } ?: return
        dialing?.cancel()
        dialing = scope.launch {
            connectionBadge = "Connecting (LAN -> VPN)…"
            val routes = withContext(Dispatchers.IO) { runCatching { repo.loadDialableRoutes(firstEnv.environmentId) } }
                .getOrElse { connectionBadge = "Could not unlock saved connection"; return@launch }
            if (routes.isEmpty()) {
                connectionBadge = "Offline (no direct routes)"
                return@launch
            }
            val result = withContext(Dispatchers.IO) {
                runCatching {
                    val envSession = session.environment(firstEnv.environmentId)
                    app.failoverConnector.connect(
                        environmentId = firstEnv.environmentId,
                        routes = routes,
                        dialer = UniffiRouteDialer(envSession, firstEnv.environmentId, repo),
                    )
                }
            }
            result.onSuccess { connected ->
                streamJob?.cancel()
                activeConnection?.disconnect()
                delivery = null
                pendingResponses.clear()
                activeConnection = connected.connection
                activeEnvId = firstEnv.environmentId
                val mode = if (connected.usedFailover) "${connected.route.kind.name} (failover)" else connected.route.kind.name
                connectionBadge = "Connected via $mode (live)"
                android.util.Log.i("CanicodeUpgrade", "connect_ok mode=$mode")
                val shellResult = withContext(Dispatchers.IO) {
                    runCatching { connected.connection.shellSnapshot() }
                }
                shellResult.onSuccess { snap ->
                    android.util.Log.i("CanicodeUpgrade", "shell_snapshot_ok seq=${snap.sequence}")
                    withContext(Dispatchers.IO) {
                        repo.saveCachedShellSnapshot(firstEnv.environmentId, snap.json)
                    }
                    runCatching { ProjectionParser.parseShellSnapshot(firstEnv.environmentId, snap.json) }.onSuccess { parsed ->
                        shellSequence = parsed.sequence
                        projects = parsed.projects
                        threads = parsed.threads
                    }
                }.onFailure { err ->
                    android.util.Log.w("CanicodeUpgrade", "shell_snapshot_failed type=${err.javaClass.simpleName}")
                }
                startLiveStreamLoop(firstEnv.environmentId, connected.connection)
            }.onFailure { err ->
                android.util.Log.w("CanicodeUpgrade", "connect_failed type=${err.javaClass.simpleName}")
                connectionBadge = "Offline (cached)"
            }
        }
    }

    LaunchedEffect(Unit) {
        withContext(Dispatchers.IO) { reloadLocalState() }
        connectPrimaryEnvironment()
    }

    LaunchedEffect(pendingPairingUri) {
        if (!pendingPairingUri.isNullOrBlank()) {
            screen = AppScreen.QR_PAIR
        }
    }

    LaunchedEffect(latestIncomingShare) {
        if (latestIncomingShare != null) {
            incomingShares = withContext(Dispatchers.IO) { repo.listIncomingShares() }
            onConsumeIncomingShareBanner()
        }
    }

    DisposableEffect(Unit) {
        onDispose {
            streamJob?.cancel()
            activeConnection?.disconnect()
            clientSession?.close()
        }
    }

    when (screen) {
        AppScreen.THREADS -> ThreadListScreen(
            environments = environments,
            onConnect = { connectPrimaryEnvironment(it) },
            connectionBadge = connectionBadge,
            projects = projects,
            threads = threads,
            pendingOutboxCount = allOutbox.size,
            incomingShares = incomingShares,
            onSelectThread = { thread ->
                actionError = null
                val draftKey = "${thread.environmentId}:${thread.id}"
                val existingDraft = repo.listDrafts().firstOrNull { it.draftKey == draftKey }
                draftText = existingDraft?.text.orEmpty()
                draftAttachments = existingDraft?.attachmentNames.orEmpty()
                val cached = repo.loadCachedThreadSnapshot(thread.environmentId, thread.id)
                selectedDetail = if (cached != null) {
                    runCatching { ProjectionParser.parseThreadDetailSnapshot(thread.environmentId, cached) }.getOrNull()
                } else {
                    null
                } ?: ThreadDetailProjectionState(
                    environmentId = thread.environmentId,
                    threadId = thread.id,
                    title = thread.title,
                    sequence = 0L,
                    rows = emptyList(),
                    historyCursor = null,
                    hasMoreHistory = false,
                    pendingRequest = thread.pendingRequest,
                )
                screen = AppScreen.DETAIL
                activeConnection?.takeIf { thread.environmentId == activeEnvId }?.let { conn ->
                    val subId = rpcIdCounter.getAndIncrement()
                    threadStreamReqId = subId
                    scope.launch {
                        val detail = withContext(Dispatchers.IO) {
                            runCatching {
                                val json = conn.threadSnapshot(thread.id).json
                                val parsed = ProjectionParser.parseThreadDetailSnapshot(thread.environmentId, json)
                                require(parsed.threadId == thread.id)
                                val current = selectedDetail
                                if (current?.threadId != thread.id || current.environmentId != thread.environmentId || parsed.sequence >= current.sequence) {
                                    runCatching { repo.saveCachedThreadSnapshot(thread.environmentId, thread.id, json) }
                                }
                                parsed
                            }.getOrNull()
                        }
                        if (threadStreamReqId != subId || activeConnection !== conn || selectedDetail?.threadId != thread.id) return@launch
                        if (detail != null && detail.sequence >= (selectedDetail?.sequence ?: 0L)) selectedDetail = detail
                        val subFrame = ProjectionParser.buildRpcRequestFrame(
                            id = subId,
                            tag = "orchestration.subscribeThread",
                            payload = JSONObject().put("threadId", thread.id),
                        )
                        withContext(Dispatchers.IO) { runCatching { conn.send(subFrame) } }
                    }
                }
            },
            onOpenQrPair = { screen = AppScreen.QR_PAIR },
            onOpenSharePhone = { screen = AppScreen.ANDROID_SHARE },
            onOpenDiagnostics = { screen = AppScreen.DIAGNOSTICS },
            onRefresh = {
                reloadLocalState()
                connectPrimaryEnvironment(activeEnvId)
            },
        )

        AppScreen.DETAIL -> {
            val detail = selectedDetail
            if (detail == null) {
                screen = AppScreen.THREADS
            } else {
                val draftKey = "${detail.environmentId}:${detail.threadId}"
                val threadOutbox = allOutbox.filter {
                    it.environmentId == detail.environmentId && it.threadId == detail.threadId
                }
                ThreadDetailScreen(
                    detail = detail,
                    draftText = draftText,
                    draftAttachments = draftAttachments,
                    outboxMessages = threadOutbox,
                    terminalController = terminalController,
                    error = actionError,
                    shares = incomingShares,
                    onImportShare = { share ->
                        repo.appendIncomingShare(draftKey, share)
                        val draft = repo.listDrafts().first { it.draftKey == draftKey }
                        draftText = draft.text
                        draftAttachments = draft.attachmentNames
                        incomingShares = repo.listIncomingShares()
                        if (activeEnvId == detail.environmentId) delivery?.notifyPending()
                    },
                    onDraftChange = { next ->
                        draftText = next
                        repo.saveDraft(draftKey, next)
                        pendingDraftFlush?.cancel()
                        pendingDraftFlush = scope.launch {
                            delay(300)
                            if (activeEnvId == detail.environmentId) delivery?.notifyPending()
                        }
                    },
                    onClearDraft = {
                        draftText = ""
                        draftAttachments = emptyList()
                        repo.deleteDraftWithTombstone(draftKey, detail.environmentId, detail.threadId, "deleted")
                        if (activeEnvId == detail.environmentId) delivery?.notifyPending()
                    },
                    onSendPrompt = { prompt ->
                        repo.enqueueDraft(detail.environmentId, detail.threadId, prompt)
                        draftText = ""
                        draftAttachments = emptyList()
                        allOutbox = repo.listOutboxMessages()
                        if (activeEnvId == detail.environmentId) delivery?.notifyPending()
                    },
                    onLoadEarlierHistory = { cursor ->
                        val conn = activeConnection?.takeIf { activeEnvId == detail.environmentId } ?: return@ThreadDetailScreen
                        scope.launch {
                            val page = withContext(Dispatchers.IO) { runCatching { conn.history(detail.threadId, cursor) } }
                            val current = selectedDetail
                            if (activeConnection === conn && current?.threadId == detail.threadId && current.historyCursor == cursor) {
                                page.mapCatching { ProjectionParser.mergeEarlierHistoryPage(current, it) }
                                    .onSuccess { selectedDetail = it }
                                    .onFailure { actionError = "Could not load earlier turns." }
                            }
                        }
                    },
                    onResponse = { reqId, response ->
                        val conn = activeConnection?.takeIf { activeEnvId == detail.environmentId }
                        if (conn == null) {
                            actionError = "Connect to this environment before responding."
                            return@ThreadDetailScreen
                        }
                        val responseId = rpcIdCounter.getAndIncrement()
                        pendingResponses.add(responseId)
                        scope.launch {
                            val frame = ProjectionParser.buildRpcRequestFrame(
                                id = responseId,
                                tag = response.rpcTag,
                                payload = response.command(detail.threadId, reqId),
                            )
                            if (runCatching { conn.send(frame) }.isFailure) {
                                pendingResponses.remove(responseId)
                                actionError = "Response not sent."
                            }
                        }
                    },
                    onBack = {
                        interrupt(threadStreamReqId)
                        selectedDetail = null
                        threadStreamReqId = -1L
                        scope.launch { terminalController.detach() }
                        screen = AppScreen.THREADS
                    },
                )
            }
        }

        AppScreen.QR_PAIR -> QrPairingScreen(
            initialPairingUri = pendingPairingUri,
            statusMessage = pairingStatus,
            pairingInFlight = pairingInFlight,
            onSubmitTarget = { target: PairingTarget ->
                if (pairingInFlight) return@QrPairingScreen
                val session = clientSession
                if (session == null) {
                    pairingStatus = "Native FFI session unavailable."
                    return@QrPairingScreen
                }
                scope.launch {
                    pairingInFlight = true
                    pairingStatus = "Exchanging pairing credential…"
                    val paired = withContext(Dispatchers.IO) { runCatching { pairEnvironment(session, target, repo) } }
                    pairingInFlight = false
                    paired.onSuccess { env ->
                        withContext(Dispatchers.IO) {
                            reloadLocalState()
                        }
                        onConsumePairingUri()
                        pairingStatus = null
                        screen = AppScreen.THREADS
                        connectPrimaryEnvironment(env)
                    }.onFailure {
                        pairingStatus = "Pairing failed. Verify the server is reachable and the token is unused."
                    }
                }
            },
            onClose = {
                onConsumePairingUri()
                screen = AppScreen.THREADS
            },
        )

        AppScreen.ANDROID_SHARE -> AndroidShareScreen(
            activity = activity,
            connection = activeConnection as? DpopConnection,
            onBack = { screen = AppScreen.THREADS },
        )

        AppScreen.DIAGNOSTICS -> SettingsDiagnosticsScreen(
            receipt = receipt,
            environments = environments,
            onForgetEnvironment = { envId ->
                repo.forgetEnvironment(envId)
                clientSession?.let { runCatching { it.forgetEnvironment(envId) } }
                if (activeEnvId == envId) {
                    streamJob?.cancel()
                    activeConnection?.disconnect()
                    activeConnection = null
                    activeEnvId = null
                }
                reloadLocalState()
            },
            onBack = { screen = AppScreen.THREADS },
        )
    }
}

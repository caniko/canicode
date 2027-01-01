package dev.canicode.mobile.ui

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.os.Build
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.OutlinedTextField
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import dev.canicode.androidshare.shareClient
import dev.canicode.mobile.data.DpopConnection
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import dev.canicode.androidshare.AndroidShareService
import dev.canicode.androidshare.EligibilityDecision
import dev.canicode.androidshare.NotificationFallbackState
import dev.canicode.androidshare.ShareGrantSnapshot
import dev.canicode.androidshare.ShareNetworkMonitor
import dev.canicode.androidshare.SharePolicy
import dev.canicode.androidshare.ShareQuery
import dev.canicode.androidshare.ShareRecoveryStore

@Composable
internal fun AndroidShareScreen(
    activity: Activity,
    connection: DpopConnection?,
    onBack: () -> Unit,
) {
    val context = LocalContext.current
    val monitor = remember { ShareNetworkMonitor(context.applicationContext) }
    var notifState by remember { mutableStateOf(AndroidShareService.notificationFallbackState(context)) }
    var recoveryRecord by remember { mutableStateOf(ShareRecoveryStore.read(context)) }
    var statusText by remember { mutableStateOf("Not sharing") }
    var blockers by remember { mutableStateOf<List<String>>(emptyList()) }

    val scope = rememberCoroutineScope()
    val pairedOrigin = connection?.origin()
    var phone by remember { mutableStateOf("") }
    var proxy by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var sharing by remember { mutableStateOf(false) }
    val currentQuery by rememberUpdatedState(ShareQuery(
        SharePolicy(phone.trim(), proxy.trim(), pairedOrigin.orEmpty()),
        pairedOrigin, ShareGrantSnapshot(false, null),
    ))

    fun evaluateNow() {
        notifState = AndroidShareService.notificationFallbackState(context)
        recoveryRecord = ShareRecoveryStore.read(context)
        val decision = monitor.evaluate(currentQuery)
        blockers = when (decision) {
            is EligibilityDecision.Eligible -> emptyList()
            is EligibilityDecision.Blocked -> decision.blockers.filterNot { it.wireCode == "session_ungranted" }
                .map { it.message }
        }
        if (connection == null) blockers = listOf("Connect to a paired Android DPoP session.") + blockers
    }

    fun startSharing() {
        val active = connection ?: return
        val query = currentQuery.copy(grant = ShareGrantSnapshot(true, System.currentTimeMillis() + 600_000L))
        if (monitor.evaluate(query) !is EligibilityDecision.Eligible) return evaluateNow()
        val vpn = monitor.defaultNetwork ?: return evaluateNow()
        busy = true
        scope.launch {
            try {
                val ticket = withContext(Dispatchers.IO) {
                    active.ticket("media", shareClient(vpn, query.policy))
                }
                if (vpn != monitor.defaultNetwork || query.policy != currentQuery.policy) return@launch
                val result = AndroidShareService.start(
                    activity, monitor, query, active.origin().replaceFirst("https:", "wss:") + "/api/android-share", ticket,
                ) { event ->
                    sharing = event["lifecycleState"] != "not_sharing"
                    statusText = (event["reason"] ?: event["lifecycleState"]).toString()
                    if (!sharing) {
                        monitor.onChange = { evaluateNow() }
                        evaluateNow()
                    }
                }
                if (!sharing) statusText = result["reason"]?.toString() ?: "Not sharing"
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                statusText = "Could not obtain an attended sharing ticket."
            } finally { busy = false }
        }
    }

    val notificationPermissionLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) {
        evaluateNow()
    }

    DisposableEffect(connection) {
        monitor.onChange = { evaluateNow() }
        monitor.start()
        evaluateNow()
        onDispose {
            AndroidShareService.detach(monitor)
        }
    }
    androidx.compose.runtime.LaunchedEffect(phone, proxy) { evaluateNow() }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text("Android Device Sharing", style = MaterialTheme.typography.titleLarge)
            OutlinedButton(onClick = onBack) { Text("Back") }
        }

        // POST_NOTIFICATIONS denial fallback banner
        if (notifState != NotificationFallbackState.VISIBLE) {
            Card(
                colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceVariant),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column(
                    modifier = Modifier.padding(14.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(
                        text = "Notifications required for foreground sharing (${notifState.name})",
                        style = MaterialTheme.typography.titleMedium,
                        color = MaterialTheme.colorScheme.error,
                    )
                    Text(
                        text = "Attended phone sharing stays blocked until persistent sharing notifications are allowed. Enable notifications to keep sharing visible.",
                        style = MaterialTheme.typography.bodyMedium,
                    )
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        if (notifState == NotificationFallbackState.PERMISSION_DENIED && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                            Button(
                                onClick = {
                                    notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
                                },
                            ) { Text("Allow Notifications") }
                        }
                        OutlinedButton(
                            onClick = {
                                val intent = Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
                                    putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
                                }
                                runCatching { context.startActivity(intent) }
                            },
                        ) { Text("Open Settings") }
                    }
                }
            }
        }

        // Recovery state from Android 15 onTimeout / Doze WorkManager reconciliation
        recoveryRecord?.let { rec ->
            Card(modifier = Modifier.fillMaxWidth()) {
                Column(
                    modifier = Modifier.padding(14.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Text("Previous sharing session ended (${rec.reason})", style = MaterialTheme.typography.titleMedium)
                    Text(
                        text = if (rec.reconciledAtEpochMs != null) {
                            "Recovered via WorkManager. Unlock and start a fresh session manually."
                        } else {
                            "Recovery worker scheduled."
                        },
                        style = MaterialTheme.typography.bodyMedium,
                    )
                }
            }
        }

        Text(pairedOrigin ?: "No active HTTPS session", style = MaterialTheme.typography.titleMedium)
        Text("Use the WireGuard addresses from your sharing policy. Starting grants this server wireless debugging access for up to 10 minutes. Leaving this screen stops sharing.")
        OutlinedTextField(phone, { phone = it }, Modifier.fillMaxWidth(), enabled = !busy && !sharing,
            label = { Text("Phone VPN address") }, singleLine = true)
        OutlinedTextField(proxy, { proxy = it }, Modifier.fillMaxWidth(), enabled = !busy && !sharing,
            label = { Text("Proxy VPN address") }, singleLine = true)
        Button(onClick = ::startSharing, enabled = !busy && !sharing && connection != null && blockers.isEmpty()) {
            Text(if (busy) "Requesting ticket…" else "Start sharing for 10 minutes")
        }

        Card(modifier = Modifier.fillMaxWidth()) {
            Column(
                modifier = Modifier.padding(14.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text("Status: $statusText", style = MaterialTheme.typography.titleMedium)
                if (blockers.isEmpty()) {
                    Text("All VPN, Wi-Fi, airplane mode, lock, and notification checks passed.", style = MaterialTheme.typography.bodyMedium)
                } else {
                    Text("Active blockers (${blockers.size}):", style = MaterialTheme.typography.labelMedium)
                    blockers.forEach { blocker ->
                        Text("• $blocker", style = MaterialTheme.typography.bodyMedium)
                    }
                }
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedButton(onClick = { evaluateNow() }) { Text("Re-check") }
                    OutlinedButton(
                        enabled = sharing,
                        onClick = {
                            val stopped = AndroidShareService.stop("manual_stop")
                            statusText = "Stopped (${stopped["reason"]})"
                            evaluateNow()
                        },
                    ) { Text("Stop Sharing") }
                }
            }
        }
    }
}

package dev.canicode.mobile.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.canicode.mobile.data.ProjectShellProjection
import dev.canicode.mobile.data.StoredEnvironment
import dev.canicode.mobile.data.StoredIncomingShareRecord
import dev.canicode.mobile.data.ThreadShellProjection

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ThreadListScreen(
    environments: List<StoredEnvironment>,
    onConnect: (String) -> Unit,
    connectionBadge: String,
    projects: List<ProjectShellProjection>,
    threads: List<ThreadShellProjection>,
    pendingOutboxCount: Int,
    incomingShares: List<StoredIncomingShareRecord>,
    onSelectThread: (ThreadShellProjection) -> Unit,
    onOpenQrPair: () -> Unit,
    onOpenSharePhone: () -> Unit,
    onOpenDiagnostics: () -> Unit,
    onRefresh: () -> Unit,
) {
    Scaffold(
        topBar = {
            TopAppBar(
                title = {
                    Column {
                        Text("Canicode", style = MaterialTheme.typography.titleLarge)
                        Text(
                            text = connectionBadge,
                            style = MaterialTheme.typography.labelMedium,
                            color = MaterialTheme.colorScheme.primary,
                        )
                    }
                },
                actions = {
                    OutlinedButton(
                        onClick = onOpenQrPair,
                        modifier = Modifier.padding(end = 6.dp),
                    ) { Text("Pair") }
                    OutlinedButton(
                        onClick = onOpenSharePhone,
                        modifier = Modifier.padding(end = 6.dp),
                    ) { Text("Share") }
                    OutlinedButton(
                        onClick = onOpenDiagnostics,
                        modifier = Modifier.padding(end = 8.dp),
                    ) { Text("Status") }
                },
            )
        },
    ) { innerPadding ->
        LazyColumn(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding),
            contentPadding = PaddingValues(16.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            if (incomingShares.isNotEmpty() || pendingOutboxCount > 0) {
                item(key = "queue-banner") {
                    Card(
                        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceVariant),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(12.dp),
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Text(
                                text = "Queued: $pendingOutboxCount outbox • ${incomingShares.size} incoming share(s)",
                                style = MaterialTheme.typography.labelMedium,
                            )
                            OutlinedButton(onClick = onRefresh) { Text("Sync") }
                        }
                    }
                }
            }

            if (environments.isEmpty()) {
                item(key = "empty-env") {
                    Card(modifier = Modifier.fillMaxWidth()) {
                        Column(
                            modifier = Modifier.padding(20.dp),
                            verticalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            Text("No paired environments", style = MaterialTheme.typography.titleMedium)
                            Text(
                                "Scan a Canicode pairing QR code via CameraX + native rxing or paste a pairing link.",
                                style = MaterialTheme.typography.bodyMedium,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                            Button(onClick = onOpenQrPair) { Text("Scan Pairing QR") }
                        }
                    }
                }
            } else {
                item(key = "env-summary") {
                    Text(
                        text = "${environments.size} paired environment(s) • ${projects.size} project(s)",
                        style = MaterialTheme.typography.labelMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                items(environments.filter { it.enabled }, key = { "env:${it.environmentId}" }) { env ->
                    OutlinedButton(onClick = { onConnect(env.environmentId) }) { Text("Connect to ${env.label}") }
                }
            }

            items(
                items = projects,
                key = { it.stableKey },
            ) { project ->
                Text(
                    text = project.title,
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.primary,
                    modifier = Modifier.padding(top = 6.dp),
                )
            }

            items(
                items = threads,
                key = { it.stableKey },
            ) { thread ->
                Card(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clickable { onSelectThread(thread) },
                ) {
                    Column(
                        modifier = Modifier.padding(14.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Text(
                                text = thread.title,
                                style = MaterialTheme.typography.titleMedium,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.weight(1f),
                            )
                            Text(
                                text = thread.status,
                                style = MaterialTheme.typography.labelMedium,
                                color = MaterialTheme.colorScheme.primary,
                            )
                        }
                        thread.latestPreview?.let { preview ->
                            Text(
                                text = preview,
                                style = MaterialTheme.typography.bodyMedium,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        if (thread.pendingRequest != null) {
                            Text(
                                text = "Action required: ${thread.pendingRequest.title}",
                                style = MaterialTheme.typography.labelMedium,
                                color = MaterialTheme.colorScheme.error,
                            )
                        }
                    }
                }
            }
        }
    }
}

package dev.canicode.mobile.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Card
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import dev.canicode.mobile.data.StoredEnvironment
import dev.canicode.mobile.migration.MigrationReceipt

/**
 * Secret-free migration & runtime diagnostics screen.
 * Displays ONLY counts, active generation, public RFC 7638 DPoP thumbprint, and route labels.
 * NEVER renders raw bearer tokens, private JWKs, prompts, or draft text.
 */
@Composable
fun SettingsDiagnosticsScreen(
    receipt: MigrationReceipt,
    environments: List<StoredEnvironment>,
    onForgetEnvironment: (String) -> Unit,
    onBack: () -> Unit,
) {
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
            Text("Diagnostics & Storage", style = MaterialTheme.typography.titleLarge)
            OutlinedButton(onClick = onBack) { Text("Back") }
        }

        Card(modifier = Modifier.fillMaxWidth()) {
            Column(
                modifier = Modifier.padding(14.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Text("Migration Receipt", style = MaterialTheme.typography.titleMedium)
                Text("Generation: ${receipt.generation}", style = MaterialTheme.typography.labelMedium)
                Text("Source: ${receipt.source} (${receipt.catalogSource})", style = MaterialTheme.typography.labelMedium)
                Text("DPoP Key Present: ${receipt.hasDpopKey}", style = MaterialTheme.typography.labelMedium)
                Text(
                    "DPoP Thumbprint: ${receipt.dpopThumbprint ?: "none"}",
                    style = MaterialTheme.typography.labelMedium,
                )
                Text("Device ID Migrated: ${receipt.hasDeviceId}", style = MaterialTheme.typography.labelMedium)
                Text(
                    "Recovered Interrupted Gens: ${receipt.recoveredInterruptedGenerations}",
                    style = MaterialTheme.typography.labelMedium,
                )
                val c = receipt.counts
                Text(
                    text = "Counts: envs=${c.environments}, routes=${c.routes}, dpopTokens=${c.remoteDpopTokens}, " +
                        "cache=${c.clientCacheRows}, prefs=${c.clientPreferencesRows}, drafts=${c.composerDrafts}, " +
                        "tombstones=${c.pendingTombstones}, outbox=${c.threadOutboxMessages}, " +
                        "shares=${c.incomingShares}, attachments=${c.attachments}",
                    style = MaterialTheme.typography.labelMedium,
                )
            }
        }

        Text("Paired Environments", style = MaterialTheme.typography.titleMedium)
        if (environments.isEmpty()) {
            Text("None paired.", style = MaterialTheme.typography.bodyMedium)
        } else {
            environments.forEach { env ->
                Card(modifier = Modifier.fillMaxWidth()) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(12.dp),
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Column(modifier = Modifier.weight(1f)) {
                            Text(env.label, style = MaterialTheme.typography.titleMedium)
                            Text(
                                text = "${env.environmentId} • ${env.routes.size} route(s)",
                                style = MaterialTheme.typography.labelMedium,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                        OutlinedButton(onClick = { onForgetEnvironment(env.environmentId) }) {
                            Text("Forget")
                        }
                    }
                }
            }
        }
    }
}

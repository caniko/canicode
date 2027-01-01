package dev.canicode.mobile.ui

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
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import dev.canicode.mobile.data.RequestResponse
import dev.canicode.mobile.data.StoredOutboxRecord
import dev.canicode.mobile.data.ThreadDetailProjectionState
import dev.canicode.mobile.data.TimelineRowProjection
import dev.canicode.mobile.terminal.TerminalCanvasView
import dev.canicode.mobile.terminal.TerminalController

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ThreadDetailScreen(
    detail: ThreadDetailProjectionState,
    draftText: String,
    draftAttachments: List<String>,
    outboxMessages: List<StoredOutboxRecord>,
    error: String?,
    shares: List<dev.canicode.mobile.data.StoredIncomingShareRecord>,
    onImportShare: (dev.canicode.mobile.data.StoredIncomingShareRecord) -> Unit,
    terminalController: TerminalController,
    onDraftChange: (String) -> Unit,
    onClearDraft: () -> Unit,
    onSendPrompt: (String) -> Unit,
    onLoadEarlierHistory: (String) -> Unit,
    onResponse: (requestId: String, response: RequestResponse) -> Unit,
    onBack: () -> Unit,
) {
    var showTerminal by remember { mutableStateOf(false) }

    Scaffold(
        topBar = {
            TopAppBar(
                title = {
                    Column {
                        Text(detail.title, style = MaterialTheme.typography.titleMedium, maxLines = 1)
                        Text(
                            text = "seq ${detail.sequence}",
                            style = MaterialTheme.typography.labelMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                },
                navigationIcon = {
                    OutlinedButton(
                        onClick = onBack,
                        modifier = Modifier.padding(start = 8.dp, end = 6.dp),
                    ) { Text("Back") }
                },
                actions = {
                    OutlinedButton(
                        onClick = { showTerminal = !showTerminal },
                        modifier = Modifier.padding(end = 8.dp),
                    ) { Text(if (showTerminal) "Timeline" else "Terminal") }
                },
            )
        },
    ) { innerPadding ->
        if (showTerminal) {
            TerminalCanvasView(
                controller = terminalController,
                readOnly = false,
                modifier = Modifier
                    .fillMaxSize()
                    .padding(innerPadding),
            )
            return@Scaffold
        }

        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding),
        ) {
            val combinedRows = remember(detail.rows, outboxMessages) {
                detail.rows + outboxMessages.map { msg ->
                    TimelineRowProjection.OutboxQueuedRow(
                        messageId = msg.messageId,
                        text = msg.text,
                        attachmentCount = msg.attachmentCount,
                        createdAt = msg.createdAt,
                    )
                }
            }

            LazyColumn(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth(),
                contentPadding = PaddingValues(12.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                items(
                    items = combinedRows,
                    key = { it.stableKey },
                ) { row ->
                    when (row) {
                        is TimelineRowProjection.HistoryGapRow -> {
                            OutlinedButton(
                                onClick = { onLoadEarlierHistory(row.cursor) },
                                enabled = !row.loading,
                                modifier = Modifier.fillMaxWidth(),
                            ) {
                                Text(if (row.loading) "Loading earlier history…" else "Load earlier history")
                            }
                        }
                        is TimelineRowProjection.UserMessageRow -> {
                            Card(
                                colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceVariant),
                                modifier = Modifier.fillMaxWidth(),
                            ) {
                                Column(modifier = Modifier.padding(12.dp)) {
                                    Text("You", style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.primary)
                                    Text(row.text, style = MaterialTheme.typography.bodyMedium)
                                    if (row.attachmentCount > 0) {
                                        Text(
                                            "${row.attachmentCount} attachment(s)",
                                            style = MaterialTheme.typography.labelMedium,
                                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                                        )
                                    }
                                }
                            }
                        }
                        is TimelineRowProjection.AssistantMessageRow -> {
                            Card(modifier = Modifier.fillMaxWidth()) {
                                Column(modifier = Modifier.padding(12.dp)) {
                                    Text(
                                        if (row.streaming) "Assistant (streaming)" else "Assistant",
                                        style = MaterialTheme.typography.labelMedium,
                                        color = MaterialTheme.colorScheme.secondary,
                                    )
                                    Text(row.text, style = MaterialTheme.typography.bodyMedium)
                                }
                            }
                        }
                        is TimelineRowProjection.ReasoningRow -> {
                            Card(
                                colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceVariant),
                                modifier = Modifier.fillMaxWidth(),
                            ) {
                                Column(modifier = Modifier.padding(10.dp)) {
                                    Text("Reasoning", style = MaterialTheme.typography.labelMedium)
                                    Text(row.text, style = MaterialTheme.typography.bodyMedium)
                                }
                            }
                        }
                        is TimelineRowProjection.CommandExecutionRow -> {
                            Card(modifier = Modifier.fillMaxWidth()) {
                                Column(modifier = Modifier.padding(12.dp)) {
                                    Text(
                                        "Command (${row.status})",
                                        style = MaterialTheme.typography.labelMedium,
                                        color = MaterialTheme.colorScheme.primary,
                                    )
                                    Text(row.command, style = MaterialTheme.typography.labelMedium)
                                    row.output?.let {
                                        Text(
                                            it.take(800),
                                            style = MaterialTheme.typography.bodyMedium,
                                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                                        )
                                    }
                                }
                            }
                        }
                        is TimelineRowProjection.FileChangeDiffRow -> DiffCard(row)
                        is TimelineRowProjection.ApprovalOrOpRow -> {
                            val request = row.request
                            if (request.operator != null) {
                                OperatorCard(request) { onResponse(request.requestId, it) }
                            } else if (request.questions != null) {
                                UserInputCard(request.questions) { onResponse(request.requestId, it) }
                            } else {
                                ApprovalCard(request, onDecision = { id, decision ->
                                    onResponse(id, RequestResponse.Decision(decision))
                                })
                            }
                        }
                        is TimelineRowProjection.SystemNoticeRow -> {
                            Text(
                                text = "[${row.level}] ${row.message}",
                                style = MaterialTheme.typography.labelMedium,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                modifier = Modifier.padding(horizontal = 4.dp),
                            )
                        }
                        is TimelineRowProjection.OutboxQueuedRow -> {
                            Card(
                                colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceVariant),
                                modifier = Modifier.fillMaxWidth(),
                            ) {
                                Column(modifier = Modifier.padding(12.dp)) {
                                    Text(
                                        "Queued for delivery (${row.attachmentCount} attachment(s))",
                                        style = MaterialTheme.typography.labelMedium,
                                        color = MaterialTheme.colorScheme.primary,
                                    )
                                    Text(row.text, style = MaterialTheme.typography.bodyMedium)
                                }
                            }
                        }
                    }
                }
            }

            // Composer
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(10.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                if (error != null) Text(error, color = MaterialTheme.colorScheme.error)
                if (shares.isNotEmpty()) {
                    var expanded by remember { mutableStateOf(false) }
                    OutlinedButton(onClick = { expanded = true }) { Text("Add shared content (${shares.size})") }
                    androidx.compose.material3.DropdownMenu(expanded, { expanded = false }) {
                        shares.forEach { share ->
                            androidx.compose.material3.DropdownMenuItem(
                                text = { Text("${share.createdAt} · ${share.attachmentCount} files") },
                                onClick = { expanded = false; onImportShare(share) },
                            )
                        }
                    }
                }
                if (draftAttachments.isNotEmpty()) {
                    Text(
                        text = "Attachments: ${draftAttachments.joinToString(", ")}",
                        style = MaterialTheme.typography.labelMedium,
                        color = MaterialTheme.colorScheme.primary,
                    )
                }
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    OutlinedTextField(
                        value = draftText,
                        onValueChange = onDraftChange,
                        modifier = Modifier.weight(1f),
                        maxLines = 4,
                        placeholder = { Text("Reply to thread…") },
                    )
                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Button(
                            enabled = draftText.isNotBlank() || draftAttachments.isNotEmpty(),
                            onClick = { onSendPrompt(draftText) },
                        ) { Text("Send") }
                        if (draftText.isNotEmpty() || draftAttachments.isNotEmpty()) {
                            OutlinedButton(onClick = onClearDraft) { Text("Clear") }
                        }
                    }
                }
            }
        }
    }
}

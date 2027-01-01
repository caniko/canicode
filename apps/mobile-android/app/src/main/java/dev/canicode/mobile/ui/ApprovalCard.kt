package dev.canicode.mobile.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import dev.canicode.mobile.data.PendingRequestProjection

@Composable
fun ApprovalCard(
    request: PendingRequestProjection,
    onDecision: (requestId: String, decision: String) -> Unit,
    modifier: Modifier = Modifier,
) {
    Card(
        modifier = modifier.fillMaxWidth(),
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.primaryContainer),
    ) {
        Column(
            modifier = Modifier.padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(
                text = request.title,
                style = MaterialTheme.typography.titleMedium,
                color = MaterialTheme.colorScheme.onPrimaryContainer,
            )
            if (request.summary.isNotBlank()) {
                Text(
                    text = request.summary,
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onPrimaryContainer,
                )
            }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                if (request.options.isEmpty()) {
                    Button(onClick = { onDecision(request.requestId, "accept") }) {
                        Text("Approve")
                    }
                    OutlinedButton(onClick = { onDecision(request.requestId, "decline") }) {
                        Text("Deny")
                    }
                } else {
                    request.options.take(3).forEach { opt ->
                        Button(onClick = { onDecision(request.requestId, opt) }) {
                            Text(opt)
                        }
                    }
                }
            }
        }
    }
}

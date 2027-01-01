package dev.canicode.mobile.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import dev.canicode.mobile.data.InputAnswer
import dev.canicode.mobile.data.InputOption
import dev.canicode.mobile.data.InputQuestion
import dev.canicode.mobile.data.PendingRequestProjection
import dev.canicode.mobile.data.RequestResponse
import dev.canicode.mobile.data.response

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
            if (request.options.isEmpty()) {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Button(onClick = { onDecision(request.requestId, "accept") }) {
                        Text("Approve")
                    }
                    OutlinedButton(onClick = { onDecision(request.requestId, "decline") }) {
                        Text("Deny")
                    }
                }
            } else {
                request.options.forEach { option ->
                    if (option.warning.isNotBlank()) {
                        Text(option.warning, style = MaterialTheme.typography.bodySmall)
                    }
                    Button(onClick = { onDecision(request.requestId, option.decision) }) {
                        Text(option.label)
                    }
                }
            }
        }
    }
}

@Composable
private fun Choices(
    options: List<InputOption>,
    draft: InputAnswer,
    multi: Boolean,
    update: (InputAnswer) -> Unit,
) {
    for (option in options) {
        val selected = option.value in draft.selected
        FilterChip(
            selected = selected,
            onClick = {
                val values = when {
                    selected -> draft.selected - option.value
                    multi -> draft.selected + option.value
                    else -> listOf(option.value)
                }
                update(InputAnswer(selected = values))
            },
            label = {
                Column(Modifier.padding(vertical = 6.dp)) {
                    Text(option.label)
                    if (option.description.isNotBlank()) {
                        Text(option.description, style = MaterialTheme.typography.bodySmall)
                    }
                }
            },
        )
    }
}

@Composable
internal fun OperatorCard(request: PendingRequestProjection, respond: (RequestResponse.Operator) -> Unit) {
    val operator = requireNotNull(request.operator)
    Card(modifier = Modifier.fillMaxWidth()) {
        Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(request.title, style = MaterialTheme.typography.titleMedium)
            if (request.summary.isNotBlank()) Text(request.summary)
            if (!operator.pending) {
                Text(operator.status.replaceFirstChar { it.uppercase() })
                return@Column
            }
            if (operator.cliCommand.isNotBlank()) Text(operator.cliCommand)
            var note by remember(request.requestId) { mutableStateOf("") }
            val form = operator.form
            if (form != null) {
                for (action in form.actions) {
                    OutlinedButton(onClick = {
                        respond(RequestResponse.Operator(operator.turnItemId, "submitted", action.id, action.payload))
                    }) { Text(action.label) }
                }
                var drafts by remember(request.requestId) { mutableStateOf(emptyMap<String, InputAnswer>()) }
                for (field in form.fields) {
                    val draft = drafts[field.id] ?: field.initial
                    Text(if (field.required) "${field.label} (required)" else field.label)
                    if (field.type == "text" || field.type == "textarea") {
                        OutlinedTextField(
                            value = draft.text,
                            onValueChange = { drafts = drafts + (field.id to InputAnswer(text = it)) },
                            modifier = Modifier.fillMaxWidth(),
                            singleLine = field.type == "text",
                        )
                    } else {
                        Choices(field.options, draft, field.type == "multiselect") {
                            drafts = drafts + (field.id to it)
                        }
                    }
                }
                if (form.allowNote) {
                    OutlinedTextField(value = note, onValueChange = { note = it }, label = { Text("Note (optional)") })
                }
                if (form.fields.isNotEmpty() || form.allowNote || form.actions.isEmpty()) {
                    val answers = remember(form, drafts) { form.answers(drafts) }
                    Button(enabled = answers != null, onClick = {
                        respond(RequestResponse.Operator(operator.turnItemId, "submitted", answers = answers, note = note))
                    }) { Text("Submit") }
                }
            }
            OutlinedButton(onClick = {
                respond(RequestResponse.Operator(operator.turnItemId, "declined", note = note))
            }) { Text("Decline") }
        }
    }
}

@Composable
internal fun UserInputCard(questions: List<InputQuestion>, onSubmit: (RequestResponse.Answers) -> Unit) {
    var drafts by rememberSaveable(questions) { mutableStateOf(emptyMap<String, InputAnswer>()) }
    val response = remember(questions, drafts) { questions.response(drafts) }
    Card(modifier = Modifier.fillMaxWidth()) {
        Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text("Input requested", style = MaterialTheme.typography.titleMedium)
            for (q in questions) {
                val draft = drafts[q.id] ?: InputAnswer(text = q.initialAnswer.orEmpty())
                if (q.header.isNotBlank()) Text(q.header, style = MaterialTheme.typography.labelLarge)
                Text(q.question)
                if (q.multiSelect) {
                    Text(
                        if (q.minSelections != null) "Select at least ${q.minSelections}" else "Select all that apply",
                        style = MaterialTheme.typography.labelMedium,
                    )
                }
                Choices(q.options, draft, q.multiSelect) { drafts = drafts + (q.id to it) }
                if (q.acceptsText) {
                    OutlinedTextField(
                        value = draft.text,
                        onValueChange = { drafts = drafts + (q.id to InputAnswer(text = it)) },
                        modifier = Modifier.fillMaxWidth(),
                        label = { Text(if (q.options.isEmpty()) "Answer" else "Other answer") },
                    )
                }
            }
            Button(enabled = response != null, onClick = { response?.let(onSubmit) }) {
                Text("Submit answers")
            }
        }
    }
}

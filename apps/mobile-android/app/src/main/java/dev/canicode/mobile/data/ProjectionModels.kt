package dev.canicode.mobile.data

import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

data class ProjectShellProjection(
    val environmentId: String,
    val id: String,
    val title: String,
    val workspaceRoot: String,
) {
    val stableKey: String get() = "project:$environmentId:$id"
}

data class ApprovalOption(val decision: String, val label: String, val warning: String = "")

data class PendingRequestProjection(
    val requestId: String,
    val kind: String,
    val title: String,
    val summary: String,
    val options: List<ApprovalOption>,
    val questions: List<InputQuestion>?,
    val operator: OperatorRequest? = null,
)

data class OperatorRequest(
    val turnItemId: String,
    val status: String,
    val form: OperatorForm?,
    val cliCommand: String,
) {
    val pending: Boolean get() = status == "pending" || status == "active"
}

data class OperatorAction(val id: String, val label: String, val payload: JSONObject?)

data class OperatorField(
    val id: String,
    val label: String,
    val type: String,
    val required: Boolean,
    val options: List<InputOption>,
    val initial: InputAnswer,
)

data class OperatorForm(
    val actions: List<OperatorAction>,
    val fields: List<OperatorField>,
    val allowNote: Boolean,
) {
    fun answers(drafts: Map<String, InputAnswer>): JSONObject? {
        val result = JSONObject()
        for (field in fields) {
            val value = drafts[field.id] ?: field.initial
            val answer = when (field.type) {
                "boolean" -> value.selected.singleOrNull()?.toBooleanStrictOrNull()
                "select" -> value.selected.singleOrNull()
                "multiselect" -> value.selected.takeIf { it.isNotEmpty() }?.let { JSONArray(it) }
                else -> value.text.takeIf { it.isNotBlank() }
            }
            if (field.required && answer == null) return null
            result.put(field.id, answer)
        }
        return result
    }
}

data class InputOption(val label: String, val value: String, val description: String)

data class InputQuestion(
    val id: String,
    val header: String,
    val question: String,
    val options: List<InputOption>,
    val multiSelect: Boolean,
    val minSelections: Int?,
    val allowCustomAnswer: Boolean,
    val initialAnswer: String?,
    val required: Boolean?,
) {
    val acceptsText: Boolean
        get() = allowCustomAnswer && !(multiSelect && required == true && minSelections != null)
}

data class InputAnswer(
    val selected: List<String> = emptyList(),
    val text: String = "",
) : java.io.Serializable

sealed interface RequestResponse {
    data class Decision(val value: String) : RequestResponse
    data class Answers(val values: JSONObject) : RequestResponse
    data class Operator(
        val turnItemId: String,
        val status: String,
        val actionId: String? = null,
        val answers: JSONObject? = null,
        val note: String? = null,
    ) : RequestResponse

    val rpcTag: String get() = if (this is Operator) "operatorRequests.answer" else "orchestration.dispatchCommand"

    fun command(threadId: String, requestId: String): JSONObject = JSONObject()
        .put("threadId", threadId)
        .put("requestId", requestId)
        .apply {
            if (this@RequestResponse !is Operator) {
                put("type", "runtime-request.respond")
                put("commandId", UUID.randomUUID().toString())
            }
            when (val response = this@RequestResponse) {
                is Decision -> put("decision", response.value)
                is Answers -> put("answers", response.values)
                is Operator -> {
                    put("turnItemId", response.turnItemId)
                    put("status", response.status)
                    put("decidedVia", "inline")
                    put("actionId", response.actionId)
                    put("answers", response.answers)
                    put("note", response.note?.takeIf { it.isNotBlank() })
                }
            }
        }
}

fun List<InputQuestion>.response(drafts: Map<String, InputAnswer>): RequestResponse.Answers? {
    if (isEmpty()) return null
    val answers = JSONObject()
    for (q in this) {
        val draft = drafts[q.id]
        val selected = draft?.selected.orEmpty()
        val text = draft?.text ?: q.initialAnswer.orEmpty()
        when {
            q.acceptsText && (text.isNotBlank() || (q.initialAnswer != null && selected.isEmpty())) ->
                answers.put(q.id, if (q.initialAnswer == null) text.trim() else text)
            q.multiSelect && selected.isNotEmpty() -> {
                if (selected.size < (q.minSelections ?: 1)) return null
                answers.put(q.id, JSONArray(selected))
            }
            q.multiSelect && q.required != true -> answers.put(q.id, JSONArray())
            selected.isNotEmpty() -> answers.put(q.id, selected.single())
            q.required != false -> return null
            q.options.isEmpty() -> answers.put(q.id, "")
        }
    }
    return RequestResponse.Answers(answers)
}

data class ThreadShellProjection(
    val environmentId: String,
    val id: String,
    val projectId: String,
    val worktreePath: String?,
    val title: String,
    val status: String,
    val latestPreview: String?,
    val pendingRequest: PendingRequestProjection?,
    val updatedAt: String,
    val archived: Boolean,
) {
    val stableKey: String get() = "thread:$environmentId:$id"
}

data class ShellProjectionState(
    val sequence: Long,
    val projects: List<ProjectShellProjection>,
    val threads: List<ThreadShellProjection>,
) {
    fun terminalCwd(environmentId: String, threadId: String): String? {
        val thread = threads.firstOrNull { it.environmentId == environmentId && it.id == threadId } ?: return null
        return thread.worktreePath ?: projects.firstOrNull {
            it.environmentId == environmentId && it.id == thread.projectId
        }?.workspaceRoot?.takeIf { it.isNotBlank() }
    }
}

sealed interface TimelineRowProjection {
    val stableKey: String
    val ordinalSort: Long

    data class HistoryGapRow(
        val cursor: String,
        val loading: Boolean = false,
    ) : TimelineRowProjection {
        override val stableKey: String get() = "gap:$cursor"
        override val ordinalSort: Long get() = Long.MIN_VALUE
    }

    data class UserMessageRow(
        val id: String,
        val ordinal: Long,
        val text: String,
        val attachmentCount: Int,
        val intent: String,
    ) : TimelineRowProjection {
        override val stableKey: String get() = "item:$id"
        override val ordinalSort: Long get() = ordinal
    }

    data class AssistantMessageRow(
        val id: String,
        val ordinal: Long,
        val text: String,
        val streaming: Boolean,
    ) : TimelineRowProjection {
        override val stableKey: String get() = "item:$id"
        override val ordinalSort: Long get() = ordinal
    }

    data class ReasoningRow(
        val id: String,
        val ordinal: Long,
        val text: String,
        val streaming: Boolean,
    ) : TimelineRowProjection {
        override val stableKey: String get() = "item:$id"
        override val ordinalSort: Long get() = ordinal
    }

    data class CommandExecutionRow(
        val id: String,
        val ordinal: Long,
        val command: String,
        val output: String?,
        val status: String,
    ) : TimelineRowProjection {
        override val stableKey: String get() = "item:$id"
        override val ordinalSort: Long get() = ordinal
    }

    data class FileChangeDiffRow(
        val id: String,
        val ordinal: Long,
        val fileName: String,
        val unifiedDiff: String,
        val status: String,
    ) : TimelineRowProjection {
        override val stableKey: String get() = "item:$id"
        override val ordinalSort: Long get() = ordinal
    }

    data class ApprovalOrOpRow(
        val id: String,
        val ordinal: Long,
        val request: PendingRequestProjection,
    ) : TimelineRowProjection {
        override val stableKey: String get() = if (request.operator == null) "req:${request.requestId}" else "op:${request.requestId}"
        override val ordinalSort: Long get() = ordinal
    }

    data class SystemNoticeRow(
        val id: String,
        val ordinal: Long,
        val level: String,
        val message: String,
    ) : TimelineRowProjection {
        override val stableKey: String get() = "item:$id"
        override val ordinalSort: Long get() = ordinal
    }

    data class OutboxQueuedRow(
        val messageId: String,
        val text: String,
        val attachmentCount: Int,
        val createdAt: String,
    ) : TimelineRowProjection {
        override val stableKey: String get() = "outbox:$messageId"
        override val ordinalSort: Long get() = Long.MAX_VALUE
    }
}

data class ThreadDetailProjectionState(
    val environmentId: String,
    val threadId: String,
    val title: String,
    val sequence: Long,
    val rows: List<TimelineRowProjection>,
    val historyCursor: String?,
    val hasMoreHistory: Boolean,
    val pendingRequest: PendingRequestProjection?,
    val closedRequestIds: Set<String> = emptySet(),
)

object ProjectionParser {
    fun parseShellSnapshot(environmentId: String, json: String): ShellProjectionState {
        val outer = JSONObject(json)
        val root = outer.optJSONObject("snapshot") ?: outer
        val seq = root.optLong("snapshotSequence", 0L)
        val projectsArr = root.optJSONArray("projects") ?: JSONArray()
        val projects = buildList {
            for (i in 0 until projectsArr.length()) {
                val p = projectsArr.optJSONObject(i) ?: continue
                add(
                    ProjectShellProjection(
                        environmentId = environmentId,
                        id = p.optString("id", ""),
                        title = p.optString("title", "Project"),
                        workspaceRoot = p.optString("workspaceRoot", ""),
                    ),
                )
            }
        }
        val threads = buildList {
            parseThreadList(environmentId, root.optJSONArray("threads"), archived = false, into = this)
            parseThreadList(environmentId, root.optJSONArray("archivedThreads"), archived = true, into = this)
        }
        return ShellProjectionState(sequence = seq, projects = projects, threads = threads)
    }

    fun applyShellStreamValue(
        environmentId: String,
        current: ShellProjectionState,
        value: JSONObject,
    ): ShellProjectionState {
        return when (value.optString("kind", "")) {
            "snapshot" -> {
                val snapObj = value.optJSONObject("snapshot") ?: return current
                parseShellSnapshot(environmentId, snapObj.toString())
            }
            "thread.updated" -> {
                val seq = maxOf(current.sequence, value.optLong("sequence", current.sequence))
                val threadObj = value.optJSONObject("thread") ?: return current
                val archived = value.optString("location", "active") == "archive"
                val parsed = parseSingleThread(environmentId, threadObj, archived)
                val updated = current.threads.filterNot { it.id == parsed.id && it.environmentId == environmentId } + parsed
                current.copy(sequence = seq, threads = updated)
            }
            "thread.removed" -> {
                val seq = maxOf(current.sequence, value.optLong("sequence", current.sequence))
                val removedId = value.optString("threadId", "")
                current.copy(
                    sequence = seq,
                    threads = current.threads.filterNot { it.id == removedId && it.environmentId == environmentId },
                )
            }
            "project.updated" -> {
                val seq = maxOf(current.sequence, value.optLong("sequence", current.sequence))
                val p = value.optJSONObject("project") ?: return current
                val proj = ProjectShellProjection(
                    environmentId = environmentId,
                    id = p.optString("id", ""),
                    title = p.optString("title", "Project"),
                    workspaceRoot = p.optString("workspaceRoot", ""),
                )
                current.copy(sequence = seq, projects = current.projects.filterNot {
                    it.environmentId == environmentId && it.id == proj.id
                } + proj)
            }
            "project.removed" -> {
                val seq = maxOf(current.sequence, value.optLong("sequence", current.sequence))
                val removedId = value.optString("projectId", "")
                current.copy(sequence = seq, projects = current.projects.filterNot {
                    it.environmentId == environmentId && it.id == removedId
                })
            }
            else -> current
        }
    }

    private fun parseThreadList(
        environmentId: String,
        arr: JSONArray?,
        archived: Boolean,
        into: MutableList<ThreadShellProjection>,
    ) {
        if (arr == null) return
        for (i in 0 until arr.length()) {
            val t = arr.optJSONObject(i) ?: continue
            into.add(parseSingleThread(environmentId, t, archived))
        }
    }

    private fun parseSingleThread(
        environmentId: String,
        t: JSONObject,
        archived: Boolean,
    ): ThreadShellProjection {
        val latest = t.optJSONObject("latestVisibleMessage")?.optString("text", "")
            ?.takeIf { it.isNotBlank() }
        val pending = t.optJSONObject("pendingRuntimeRequest")?.let(::parsePendingRequest)
        return ThreadShellProjection(
            environmentId = environmentId,
            id = t.optString("id", ""),
            projectId = t.optString("projectId", ""),
            worktreePath = t.optString("worktreePath").takeUnless { t.isNull("worktreePath") || it.isBlank() },
            title = t.optString("title", "Untitled thread"),
            status = t.optString("status", "idle"),
            latestPreview = latest,
            pendingRequest = pending,
            updatedAt = t.optString("updatedAt", ""),
            archived = archived,
        )
    }

    fun parseThreadDetailSnapshot(environmentId: String, json: String): ThreadDetailProjectionState {
        val outer = JSONObject(json)
        val root = outer.optJSONObject("snapshot") ?: outer
        val seq = root.optLong("snapshotSequence", 0L)
        val projection = root.optJSONObject("projection") ?: root
        val threadObj = projection.optJSONObject("thread") ?: JSONObject()
        val threadId = threadObj.getString("id")
        val title = threadObj.optString("title", "Thread")
        val pending = threadObj.optJSONObject("pendingRuntimeRequest")?.let(::parsePendingRequest)
            ?: projection.optJSONObject("pendingRuntimeRequest")?.let(::parsePendingRequest)
        val itemsArr = projection.optJSONArray("visibleTurnItems")
            ?: projection.optJSONArray("turnItems")
            ?: projection.optJSONArray("items")
            ?: JSONArray()
        val cursor = root.optString("historyCursor", "").takeIf { !root.isNull("historyCursor") && it.isNotBlank() }
            ?: projection.optString("historyCursor", "").takeIf { !projection.isNull("historyCursor") && it.isNotBlank() }
        val hasMore = root.optBoolean("hasMoreHistory", false) || projection.optBoolean("hasMoreHistory", false)

        val rows = parseTurnItems(itemsArr)
        val closed = buildSet {
            val requests = projection.optJSONArray("runtimeRequests") ?: return@buildSet
            for (i in 0 until requests.length()) {
                val request = requests.getJSONObject(i)
                if (isClosed(request)) add(request.getString("id"))
            }
        }
        return buildThreadProjection(
            environmentId = environmentId,
            threadId = threadId,
            title = title,
            sequence = seq,
            items = rows,
            historyCursor = cursor,
            hasMoreHistory = hasMore,
            pendingRequest = pending,
            closedRequestIds = closed,
        )
    }

    fun applyThreadStreamValue(
        current: ThreadDetailProjectionState,
        value: JSONObject,
    ): ThreadDetailProjectionState {
        return when (value.optString("kind", "")) {
            "snapshot" -> parseThreadDetailSnapshot(current.environmentId, value.toString())
            "event" -> {
                val seq = value.optLong("sequence", current.sequence)
                if (seq <= current.sequence) return current
                val ev = value.optJSONObject("event") ?: return current.copy(sequence = seq)
                if (ev.optString("type") == "runtime-request.updated") {
                    val request = ev.getJSONObject("payload")
                    if (!isClosed(request)) return current.copy(sequence = seq)
                    val id = request.getString("id")
                    return current.copy(
                        sequence = seq,
                        rows = current.rows.filterNot { it.stableKey == "req:$id" },
                        pendingRequest = current.pendingRequest?.takeUnless { it.requestId == id },
                        closedRequestIds = current.closedRequestIds + id,
                    )
                }
                if (ev.optString("type") == "turn-item.updated") {
                    val itemObj = ev.optJSONObject("payload") ?: return current.copy(sequence = seq)
                    val parsed = parseTurnItems(JSONArray().put(itemObj)).firstOrNull()
                        ?: return current.copy(sequence = seq)
                    val merged = current.rows
                        .filterNot { it is TimelineRowProjection.HistoryGapRow || it.stableKey == parsed.stableKey } + parsed
                    buildThreadProjection(
                        environmentId = current.environmentId,
                        threadId = current.threadId,
                        title = current.title,
                        sequence = seq,
                        items = merged,
                        historyCursor = current.historyCursor,
                        hasMoreHistory = current.hasMoreHistory,
                        pendingRequest = current.pendingRequest,
                        closedRequestIds = current.closedRequestIds,
                    )
                } else {
                    current.copy(sequence = seq)
                }
            }
            else -> current
        }
    }

    fun mergeEarlierHistoryPage(
        current: ThreadDetailProjectionState,
        pageJson: String,
    ): ThreadDetailProjectionState {
        val page = JSONObject(pageJson)
        val pageItems = parseTurnItems(page.optJSONArray("items") ?: JSONArray())
        val nextCursor = page.optString("nextCursor", "").takeIf { !page.isNull("nextCursor") && it.isNotBlank() }
        val hasMore = page.optBoolean("hasMoreHistory", false) && nextCursor != null

        val mergedByKey = LinkedHashMap<String, TimelineRowProjection>()
        for (item in pageItems) {
            mergedByKey[item.stableKey] = item
        }
        for (existing in current.rows) {
            if (existing !is TimelineRowProjection.HistoryGapRow) {
                mergedByKey[existing.stableKey] = existing
            }
        }
        return buildThreadProjection(
            environmentId = current.environmentId,
            threadId = current.threadId,
            title = current.title,
            sequence = current.sequence,
            items = mergedByKey.values.toList(),
            historyCursor = nextCursor,
            hasMoreHistory = hasMore,
            pendingRequest = current.pendingRequest,
            closedRequestIds = current.closedRequestIds,
        )
    }

    private fun isClosed(request: JSONObject): Boolean =
        request.optString("status") != "pending" ||
            request.optJSONObject("responseCapability")?.optString("type") == "not_resumable"

    private fun buildThreadProjection(
        environmentId: String,
        threadId: String,
        title: String,
        sequence: Long,
        items: List<TimelineRowProjection>,
        historyCursor: String?,
        hasMoreHistory: Boolean,
        pendingRequest: PendingRequestProjection?,
        closedRequestIds: Set<String>,
    ): ThreadDetailProjectionState {
        val sorted = items.filterNotTo(mutableListOf()) {
            it is TimelineRowProjection.ApprovalOrOpRow && it.request.operator == null && it.request.requestId in closedRequestIds
        }
        sorted.sortBy { it.ordinalSort }
        if (hasMoreHistory && historyCursor != null) {
            sorted.add(0, TimelineRowProjection.HistoryGapRow(cursor = historyCursor))
        }
        val pending = pendingRequest?.takeUnless { it.requestId in closedRequestIds }
        if (pending != null && sorted.none { it.stableKey == "req:${pending.requestId}" }) {
            val nextOrd = (sorted.maxOfOrNull { if (it.ordinalSort == Long.MAX_VALUE) 0L else it.ordinalSort } ?: 0L) + 1L
            sorted.add(
                TimelineRowProjection.ApprovalOrOpRow(
                    id = pending.requestId,
                    ordinal = nextOrd,
                    request = pending,
                ),
            )
        }
        return ThreadDetailProjectionState(
            environmentId = environmentId,
            threadId = threadId,
            title = title,
            sequence = sequence,
            rows = sorted,
            historyCursor = historyCursor,
            hasMoreHistory = hasMoreHistory,
            pendingRequest = pending,
            closedRequestIds = closedRequestIds,
        )
    }

    private fun parseTurnItems(arr: JSONArray): List<TimelineRowProjection> {
        val list = mutableListOf<TimelineRowProjection>()
        for (i in 0 until arr.length()) {
            val projected = arr.optJSONObject(i) ?: continue
            val obj = projected.optJSONObject("item") ?: projected
            val type = obj.optString("type", "")
            val inherited = projected.optString("visibility") == "inherited"
            val itemId = obj.optString("id", "row-$i")
            val id = if (inherited) "${projected.optString("sourceThreadId")}:$itemId" else itemId
            // Parent ordinals are unrelated to those of the child, which can start again at zero.
            val ordinal = if (inherited) Long.MIN_VALUE + 1 + projected.optLong("position", i.toLong())
                else obj.optLong("ordinal", i.toLong())
            val status = obj.optString("status", "completed")
            when (type) {
                "user_message" -> list.add(
                    TimelineRowProjection.UserMessageRow(
                        id = id,
                        ordinal = ordinal,
                        text = obj.optString("text", ""),
                        attachmentCount = obj.optJSONArray("attachments")?.length() ?: 0,
                        intent = obj.optString("inputIntent", "turn_start"),
                    ),
                )
                "assistant_message" -> list.add(
                    TimelineRowProjection.AssistantMessageRow(
                        id = id,
                        ordinal = ordinal,
                        text = obj.optString("text", ""),
                        streaming = obj.optBoolean("streaming", false),
                    ),
                )
                "reasoning" -> list.add(
                    TimelineRowProjection.ReasoningRow(
                        id = id,
                        ordinal = ordinal,
                        text = obj.optString("text", ""),
                        streaming = obj.optBoolean("streaming", false),
                    ),
                )
                "command_execution" -> list.add(
                    TimelineRowProjection.CommandExecutionRow(
                        id = id,
                        ordinal = ordinal,
                        command = obj.optString("input", ""),
                        output = obj.optString("output", "").takeIf { it.isNotBlank() },
                        status = status,
                    ),
                )
                "file_change" -> list.add(
                    TimelineRowProjection.FileChangeDiffRow(
                        id = id,
                        ordinal = ordinal,
                        fileName = obj.optString("fileName", "file"),
                        unifiedDiff = obj.optString("diffStr", ""),
                        status = status,
                    ),
                )
                "system_notice" -> list.add(
                    TimelineRowProjection.SystemNoticeRow(
                        id = id,
                        ordinal = ordinal,
                        level = obj.optString("level", "info"),
                        message = obj.optString("message", ""),
                    ),
                )
                "approval_request", "operator_request", "user_input_request" -> {
                    val req = if (type == "operator_request") {
                        val record = obj.optJSONObject("request") ?: continue
                        val surfaces = record.optJSONObject("surfaces")
                        PendingRequestProjection(
                            requestId = record.getString("requestId"),
                            kind = type,
                            title = record.getString("title"),
                            summary = record.optString("reason"),
                            options = emptyList(),
                            questions = null,
                            operator = OperatorRequest(
                                turnItemId = record.optString("turnItemId", itemId),
                                status = record.getString("status"),
                                form = surfaces?.optJSONObject("inlineForm")?.let(::parseOperatorForm),
                                cliCommand = surfaces?.optString("cliCommand").orEmpty(),
                            ),
                        )
                    } else parsePendingRequest(obj)
                    if (inherited) {
                        list.add(TimelineRowProjection.SystemNoticeRow(id, ordinal, "Inherited", req.title))
                    } else {
                        list.add(TimelineRowProjection.ApprovalOrOpRow(id, ordinal, req))
                    }
                }
            }
        }
        return list
    }

    private fun parsePendingRequest(obj: JSONObject): PendingRequestProjection {
        val requestId = obj.optString("requestId", obj.optString("id", "req"))
        val kind = obj.optString("kind", obj.optString("type", "approval"))
        val questions = if (kind == "user_input_request" || kind == "user_input") {
            parseQuestions(obj.optJSONArray("questions"))
        } else null
        val title = obj.optString("title", when {
            questions != null -> "Input requested"
            kind.contains("operator") -> "Operator request"
            else -> "Approval required"
        })
        val summary = obj.optString("summary", obj.optString("description", obj.optString("command", "")))
        val optionsArr = obj.optJSONArray("options") ?: JSONArray()
        val options = buildList {
            for (i in 0 until optionsArr.length()) {
                val item = optionsArr.opt(i)
                val option = item as? JSONObject
                val decision = item as? String ?: option?.optString("decision") ?: continue
                when (decision) {
                    "accept", "acceptForSession", "acceptAlways", "decline", "cancel" ->
                        add(ApprovalOption(decision, option?.optString("label", decision) ?: decision, option?.optString("warning").orEmpty()))
                }
            }
        }
        return PendingRequestProjection(
            requestId = requestId,
            kind = kind,
            title = title,
            summary = summary,
            options = options,
            questions = questions,
        )
    }

    private fun parseOptions(options: JSONArray?): List<InputOption> = buildList {
        if (options == null) return@buildList
        for (i in 0 until options.length()) {
            val option = options.getJSONObject(i)
            val label = option.getString("label")
            add(InputOption(label, option.optString("value", label), option.optString("description")))
        }
    }

    private fun parseOperatorForm(form: JSONObject): OperatorForm {
        val actions = form.optJSONArray("quickActions") ?: JSONArray()
        val fields = form.optJSONArray("fields") ?: JSONArray()
        return OperatorForm(
            actions = List(actions.length()) { i ->
                val action = actions.getJSONObject(i)
                OperatorAction(action.getString("id"), action.getString("label"), action.optJSONObject("payload"))
            },
            fields = List(fields.length()) { i ->
                val field = fields.getJSONObject(i)
                val type = field.getString("type")
                val default = field.opt("defaultValue")
                val options = if (type == "boolean") {
                    listOf(InputOption("Yes", "true", ""), InputOption("No", "false", ""))
                } else parseOptions(field.optJSONArray("options"))
                val initial = when {
                    default is JSONArray && type == "multiselect" ->
                        InputAnswer(selected = List(default.length()) { default.getString(it) })
                    default is Boolean && type == "boolean" -> InputAnswer(selected = listOf(default.toString()))
                    default is String && type == "select" -> InputAnswer(selected = listOf(default))
                    else -> InputAnswer(text = (default as? String).orEmpty())
                }
                OperatorField(field.getString("id"), field.getString("label"), type, field.optBoolean("required"), options, initial)
            },
            allowNote = form.optBoolean("allowFreeformNote"),
        )
    }

    private fun parseQuestions(questions: JSONArray?): List<InputQuestion> = buildList {
        if (questions == null) return@buildList
        for (i in 0 until questions.length()) {
            val q = questions.getJSONObject(i)
            add(InputQuestion(
                id = q.getString("id"),
                header = q.optString("header"),
                question = q.getString("question"),
                options = parseOptions(q.optJSONArray("options")),
                multiSelect = q.optBoolean("multiSelect"),
                minSelections = if (q.isNull("minSelections")) null else q.getInt("minSelections"),
                allowCustomAnswer = q.optBoolean("allowCustomAnswer", true),
                initialAnswer = if (q.isNull("initialAnswer")) null else q.getString("initialAnswer"),
                required = if (q.isNull("required")) null else q.getBoolean("required"),
            ))
        }
    }

    fun parseRpcServerFrames(rawJson: String): List<JSONObject> {
        val trimmed = rawJson.trimStart()
        return if (trimmed.startsWith("[")) {
            val arr = JSONArray(trimmed)
            buildList {
                for (i in 0 until arr.length()) {
                    arr.optJSONObject(i)?.let(::add)
                }
            }
        } else {
            listOf(JSONObject(trimmed))
        }
    }

    fun buildRpcRequestFrame(id: Long, tag: String, payload: JSONObject = JSONObject()): String =
        JSONObject()
            .put("_tag", "Request")
            .put("id", id)
            .put("tag", tag)
            .put("payload", payload)
            .put("headers", JSONArray())
            .toString()

    fun buildRpcAckFrame(requestId: Long): String =
        JSONObject()
            .put("_tag", "Ack")
            .put("requestId", requestId)
            .toString()
}

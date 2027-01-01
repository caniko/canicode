package dev.canicode.mobile.data

import org.json.JSONArray
import org.json.JSONObject

data class ProjectShellProjection(
    val id: String,
    val title: String,
    val workspaceRoot: String,
) {
    val stableKey: String get() = "project:$id"
}

data class PendingRequestProjection(
    val requestId: String,
    val kind: String,
    val title: String,
    val summary: String,
    val options: List<String>,
)

data class ThreadShellProjection(
    val environmentId: String,
    val id: String,
    val projectId: String,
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
)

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
        override val stableKey: String get() = "req:${request.requestId}"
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
                    id = p.optString("id", ""),
                    title = p.optString("title", "Project"),
                    workspaceRoot = p.optString("workspaceRoot", ""),
                )
                current.copy(sequence = seq, projects = current.projects.filterNot { it.id == proj.id } + proj)
            }
            "project.removed" -> {
                val seq = maxOf(current.sequence, value.optLong("sequence", current.sequence))
                val removedId = value.optString("projectId", "")
                current.copy(sequence = seq, projects = current.projects.filterNot { it.id == removedId })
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
        val itemsArr = projection.optJSONArray("turnItems")
            ?: projection.optJSONArray("items")
            ?: JSONArray()
        val cursor = root.optString("historyCursor", "").takeIf { !root.isNull("historyCursor") && it.isNotBlank() }
            ?: projection.optString("historyCursor", "").takeIf { !projection.isNull("historyCursor") && it.isNotBlank() }
        val hasMore = root.optBoolean("hasMoreHistory", false) || projection.optBoolean("hasMoreHistory", false)

        val rows = parseTurnItems(itemsArr)
        return buildThreadProjection(
            environmentId = environmentId,
            threadId = threadId,
            title = title,
            sequence = seq,
            items = rows,
            historyCursor = cursor,
            hasMoreHistory = hasMore,
            pendingRequest = pending,
        )
    }

    fun applyThreadStreamValue(
        current: ThreadDetailProjectionState,
        value: JSONObject,
    ): ThreadDetailProjectionState {
        return when (value.optString("kind", "")) {
            "snapshot" -> parseThreadDetailSnapshot(current.environmentId, value.toString())
            "event" -> {
                val seq = maxOf(current.sequence, value.optLong("sequence", current.sequence))
                val ev = value.optJSONObject("event") ?: return current.copy(sequence = seq)
                val evType = ev.optString("type", "")
                val itemObj = ev.optJSONObject("item") ?: ev.optJSONObject("turnItem")
                if (itemObj != null && (evType.contains("turn-item") || evType.contains("message"))) {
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
            sequence = maxOf(current.sequence, page.optLong("snapshotSequence", current.sequence)),
            items = mergedByKey.values.toList(),
            historyCursor = nextCursor,
            hasMoreHistory = hasMore,
            pendingRequest = current.pendingRequest,
        )
    }

    private fun buildThreadProjection(
        environmentId: String,
        threadId: String,
        title: String,
        sequence: Long,
        items: List<TimelineRowProjection>,
        historyCursor: String?,
        hasMoreHistory: Boolean,
        pendingRequest: PendingRequestProjection?,
    ): ThreadDetailProjectionState {
        val sorted = items.sortedBy { it.ordinalSort }.toMutableList()
        if (hasMoreHistory && historyCursor != null) {
            sorted.add(0, TimelineRowProjection.HistoryGapRow(cursor = historyCursor))
        }
        if (pendingRequest != null && sorted.none { it.stableKey == "req:${pendingRequest.requestId}" }) {
            val nextOrd = (sorted.maxOfOrNull { if (it.ordinalSort == Long.MAX_VALUE) 0L else it.ordinalSort } ?: 0L) + 1L
            sorted.add(
                TimelineRowProjection.ApprovalOrOpRow(
                    id = pendingRequest.requestId,
                    ordinal = nextOrd,
                    request = pendingRequest,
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
            pendingRequest = pendingRequest,
        )
    }

    private fun parseTurnItems(arr: JSONArray): List<TimelineRowProjection> {
        val list = mutableListOf<TimelineRowProjection>()
        for (i in 0 until arr.length()) {
            val projected = arr.optJSONObject(i) ?: continue
            val obj = projected.optJSONObject("item") ?: projected
            val type = obj.optString("type", "")
            val id = obj.optString("id", "row-$i")
            val ordinal = obj.optLong("ordinal", i.toLong())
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
                        unifiedDiff = obj.optString("diff", obj.optString("patch", "")),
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
                    val req = parsePendingRequest(obj)
                    list.add(TimelineRowProjection.ApprovalOrOpRow(id = id, ordinal = ordinal, request = req))
                }
            }
        }
        return list
    }

    private fun parsePendingRequest(obj: JSONObject): PendingRequestProjection {
        val requestId = obj.optString("requestId", obj.optString("id", "req"))
        val kind = obj.optString("kind", obj.optString("type", "approval"))
        val title = obj.optString("title", if (kind.contains("operator")) "Operator request" else "Approval required")
        val summary = obj.optString("summary", obj.optString("description", obj.optString("command", "")))
        val optionsArr = obj.optJSONArray("options") ?: JSONArray()
        val options = buildList {
            for (i in 0 until optionsArr.length()) {
                val item = optionsArr.opt(i)
                when (item) {
                    is String -> add(item)
                    is JSONObject -> item.optString("label", item.optString("id", "")).takeIf { it.isNotBlank() }?.let(::add)
                }
            }
        }
        return PendingRequestProjection(
            requestId = requestId,
            kind = kind,
            title = title,
            summary = summary,
            options = options,
        )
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

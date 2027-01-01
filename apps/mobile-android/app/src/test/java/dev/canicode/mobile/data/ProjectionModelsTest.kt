package dev.canicode.mobile.data

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], manifest = Config.NONE)

class ProjectionModelsTest {
    @Test
    fun approvalButtonsRetainWireDecisionsAndProviderWarnings() {
        val detail = ProjectionParser.parseThreadDetailSnapshot("env", """
            {"thread":{"id":"t","pendingRuntimeRequest":{"requestId":"req","options":[
                {"decision":"accept","label":"Allow once"},
                {"decision":"acceptAlways","label":"Always allow","warning":"Includes future requests"},
                "decline"
            ]}}}
        """)
        val options = requireNotNull(detail.pendingRequest).options
        assertEquals(ApprovalOption("accept", "Allow once"), options[0])
        assertEquals(ApprovalOption("acceptAlways", "Always allow", "Includes future requests"), options[1])
        assertEquals("decline", options[2].decision)
    }

    @Test
    fun liveTurnItemsReplaceStreamingRowsWithoutReplayingStaleUpdates() {
        val initial = ProjectionParser.parseThreadDetailSnapshot(
            "env",
            """{"snapshotSequence":7,"projection":{"thread":{"id":"t"},"turnItems":[]}}""",
        )
        fun update(sequence: Long, text: String) = JSONObject(
            """{"kind":"event","sequence":$sequence,"event":{"type":"turn-item.updated",
                "payload":{"type":"assistant_message","id":"a","ordinal":1,"text":"$text"}}}""",
        )
        val first = ProjectionParser.applyThreadStreamValue(initial, update(8, "Hel"))
        val last = ProjectionParser.applyThreadStreamValue(first, update(9, "Hello"))
        assertEquals("Hello", (last.rows.single() as TimelineRowProjection.AssistantMessageRow).text)
        assertEquals(9L, last.sequence)
        assertEquals(last, ProjectionParser.applyThreadStreamValue(last, update(8, "Hel")))
    }

    @Test
    fun forkHistoryPrecedesChildRowsAndCannotAnswerParentRequests() {
        val local = """{"id":"a","type":"assistant_message","ordinal":0,"text":"child"}"""
        val detail = ProjectionParser.parseThreadDetailSnapshot("env", """
            {"projection":{"thread":{"id":"child"},"turnItems":[$local],"visibleTurnItems":[
                {"position":0,"visibility":"inherited","sourceThreadId":"parent",
                 "item":{"id":"a","ordinal":10,"type":"user_message","text":"parent"}},
                {"position":1,"visibility":"inherited","sourceThreadId":"parent",
                 "item":{"id":"b","ordinal":11,"type":"approval_request","requestId":"old"}},
                {"position":2,"visibility":"local","item":$local}
            ]}}
        """)
        assertEquals("parent", (detail.rows.first() as TimelineRowProjection.UserMessageRow).text)
        assertTrue(detail.rows[1] is TimelineRowProjection.SystemNoticeRow)
        assertEquals("child", (detail.rows.last() as TimelineRowProjection.AssistantMessageRow).text)
        assertEquals(3, detail.rows.map { it.stableKey }.distinct().size)
    }

    @Test
    fun operatorAnswersTargetTheNestedRequestWithTypedFieldsAndRetireOnUpdate() {
        fun item(status: String) = """{"type":"operator_request","id":"turn-item","request":{
            "requestId":"operator-id","kind":"custom","status":"$status","title":"Choose a target",
            "reason":"Build needs a target","surfaces":{"inlineForm":{"fields":[
                {"id":"target","type":"text","label":"Target","required":true},
                {"id":"notify","type":"boolean","label":"Notify","defaultValue":false},
                {"id":"systems","type":"multiselect","label":"Systems","defaultValue":["linux"]}
            ]}}}}"""
        val detail = ProjectionParser.parseThreadDetailSnapshot("env",
            """{"projection":{"thread":{"id":"t"},"turnItems":[${item("active")}]}}""")
        val request = (detail.rows.single() as TimelineRowProjection.ApprovalOrOpRow).request
        assertEquals("Choose a target", request.title)
        assertEquals("Build needs a target", request.summary)
        val operator = requireNotNull(request.operator)
        assertTrue(operator.pending)
        val form = requireNotNull(operator.form)
        assertNull(form.answers(emptyMap()))
        val answers = form.answers(mapOf("target" to InputAnswer(text = "debug")))
        val response = RequestResponse.Operator(operator.turnItemId, "submitted", answers = answers)
        val command = response.command(detail.threadId, request.requestId)
        assertEquals("operatorRequests.answer", response.rpcTag)
        assertEquals("operator-id", command.getString("requestId"))
        assertEquals("turn-item", command.getString("turnItemId"))
        assertEquals("submitted", command.getString("status"))
        assertFalse(command.has("decision") || command.has("commandId") || command.has("type"))
        assertEquals("debug", command.getJSONObject("answers").getString("target"))
        assertEquals(false, command.getJSONObject("answers").get("notify"))
        assertEquals("linux", command.getJSONObject("answers").getJSONArray("systems").getString(0))
        val updated = ProjectionParser.applyThreadStreamValue(detail, JSONObject(
            """{"kind":"event","sequence":1,"event":{"type":"turn-item.updated","payload":${item("submitted")}}}""",
        ))
        val closed = (updated.rows.single() as TimelineRowProjection.ApprovalOrOpRow).request
        assertFalse(requireNotNull(closed.operator).pending)
    }

    @Test
    fun userInputSendsAnswersByQuestionIdAndRetiresResolvedRequests() {
        val item = """{"type":"user_input_request","id":"i","requestId":"req","status":"waiting","questions":[
            {"id":"target","header":"Build","question":"Which target?","options":[
                {"label":"Debug","description":"With symbols","value":" debug "},
                {"label":"Release","description":"Optimized"}],"allowCustomAnswer":false},
            {"id":"notes","header":"Details","question":"Any notes?","options":[]},
            {"id":"systems","header":"Test","question":"Where?","multiSelect":true,"required":true,"minSelections":2,
                "options":[{"label":"Linux","description":"CI"},{"label":"Mac","description":"Local"}]}
        ]}"""
        val detail = ProjectionParser.parseThreadDetailSnapshot(
            "env",
            """{"projection":{"thread":{"id":"t"},"runtimeRequests":[{"id":"req","status":"pending"}],
                 "turnItems":[$item]}}""",
        )
        val request = (detail.rows.single() as TimelineRowProjection.ApprovalOrOpRow).request
        val questions = requireNotNull(request.questions)
        assertEquals("Any notes?", questions[1].question)
        val drafts = mapOf(
            "target" to InputAnswer(selected = listOf(questions.first().options.first().value)),
            "notes" to InputAnswer(text = "  Trace it  "),
            "systems" to InputAnswer(selected = listOf("Linux")),
        )
        assertNull(questions.response(drafts))
        val response = questions.response(drafts + ("systems" to InputAnswer(selected = listOf("Mac", "Linux"))))
        val command = requireNotNull(response).command(detail.threadId, request.requestId)
        assertFalse(command.has("decision"))
        assertEquals("req", command.getString("requestId"))
        val answers = command.getJSONObject("answers")
        assertEquals(" debug ", answers.getString("target"))
        assertEquals("Trace it", answers.getString("notes"))
        assertEquals("""["Mac","Linux"]""", answers.getJSONArray("systems").toString())
        val decision = RequestResponse.Decision("accept").command("t", "approval")
        assertEquals("accept", decision.getString("decision"))
        assertFalse(decision.has("answers"))

        val closed = ProjectionParser.applyThreadStreamValue(detail, JSONObject(
            """{"kind":"event","sequence":1,"event":{"type":"runtime-request.updated",
               "payload":{"id":"req","status":"resolved"}}}""",
        ))
        assertTrue(closed.rows.isEmpty())
        assertTrue(ProjectionParser.mergeEarlierHistoryPage(closed, """{"items":[$item]}""").rows.isEmpty())
    }

    @Test
    fun terminalUsesTheThreadWorktreeOrItsOwnEnvironmentsProject() {
        val first = ProjectionParser.parseShellSnapshot(
            "other",
            """{"projects":[{"id":"p","workspaceRoot":"/other"}],"threads":[{"id":"t","projectId":"p"}]}""",
        )
        val second = ProjectionParser.parseShellSnapshot(
            "env",
            """{"projects":[{"id":"p","workspaceRoot":"/project"}],
                "threads":[{"id":"t","projectId":"p","worktreePath":null},
                           {"id":"w","projectId":"p","worktreePath":"/worktree"}]}""",
        )
        val shell = ShellProjectionState(0, first.projects + second.projects, first.threads + second.threads)
        assertEquals("/worktree", shell.terminalCwd("env", "w"))
        assertEquals("/project", shell.terminalCwd("env", "t"))
        assertEquals("/other", shell.terminalCwd("other", "t"))
        assertNull(shell.terminalCwd("other", "w"))
    }

    @Test
    fun parsesShellAndThreadSnapshotsWithStableKeysGapPagingDiffsAndApprovals() {
        val shellJson = """
            {
              "snapshot": {
                "snapshotSequence": 15,
                "projects": [{"id":"proj-1","title":"Canicode","workspaceRoot":"/repo"}],
                "threads": [{
                  "id":"thread-1",
                  "projectId":"proj-1",
                  "title":"Android Native",
                  "status":"running",
                  "latestVisibleMessage":{"text":"Streaming reply"},
                  "pendingRuntimeRequest":{"requestId":"req-9","kind":"approval","title":"Run gradle","summary":"./gradlew test"},
                  "updatedAt":"2026-12-28T00:00:00Z"
                }],
                "archivedThreads": []
              }
            }
        """.trimIndent()
        val shell = ProjectionParser.parseShellSnapshot("env-1", shellJson)
        assertEquals(15L, shell.sequence)
        assertEquals("project:env-1:proj-1", shell.projects.single().stableKey)
        assertEquals("thread:env-1:thread-1", shell.threads.single().stableKey)
        assertEquals("req-9", shell.threads.single().pendingRequest?.requestId)

        val detailJson = """
            {
              "snapshotSequence": 20,
              "hasMoreHistory": true,
              "historyCursor": "cur-10",
              "projection": {
                "thread": {"id":"thread-1","title":"Android Native"},
                "turnItems": [
                  {"id":"i-2","ordinal":2,"type":"file_change","fileName":"App.kt","diffStr":"@@ -1 +1 @@\n-old\n+new","status":"completed"},
                  {"id":"i-3","ordinal":3,"type":"assistant_message","text":"Done","streaming":false}
                ]
              }
            }
        """.trimIndent()
        val detail = ProjectionParser.parseThreadDetailSnapshot("env-1", detailJson)
        assertTrue(detail.rows.first() is TimelineRowProjection.HistoryGapRow)
        assertEquals("gap:cur-10", detail.rows.first().stableKey)
        assertEquals("@@ -1 +1 @@\n-old\n+new", (detail.rows[1] as TimelineRowProjection.FileChangeDiffRow).unifiedDiff)
        val updated = ProjectionParser.applyThreadStreamValue(detail, JSONObject(
            """{"kind":"event","sequence":21,"event":{"type":"turn-item.updated",
                "payload":{"id":"i-2","ordinal":2,"type":"file_change","fileName":"App.kt","diffStr":"+newer"}}}""",
        ))
        assertEquals("+newer", (updated.rows[1] as TimelineRowProjection.FileChangeDiffRow).unifiedDiff)

        val earlierPage = """
            {
              "snapshotSequence": 21,
              "hasMoreHistory": false,
              "nextCursor": null,
              "items": [
                {"id":"i-1","ordinal":1,"type":"user_message","text":"Build Android app","attachments":[],"inputIntent":"turn_start"},
                {"id":"i-2","ordinal":2,"type":"file_change","fileName":"App.kt","diffStr":"@@ -1 +1 @@\n-old\n+new","status":"completed"}
              ]
            }
        """.trimIndent()
        val merged = ProjectionParser.mergeEarlierHistoryPage(detail, earlierPage)
        assertFalse(merged.hasMoreHistory)
        assertEquals(listOf("item:i-1", "item:i-2", "item:i-3"), merged.rows.map { it.stableKey })
        val live = ProjectionParser.applyThreadStreamValue(merged, JSONObject(
            """{"kind":"event","sequence":21,"event":{"type":"turn-item.updated",
               "payload":{"id":"i-3","ordinal":3,"type":"assistant_message","text":"Newer reply"}}}""",
        ))
        assertEquals("Newer reply", (live.rows.last() as TimelineRowProjection.AssistantMessageRow).text)
    }
}

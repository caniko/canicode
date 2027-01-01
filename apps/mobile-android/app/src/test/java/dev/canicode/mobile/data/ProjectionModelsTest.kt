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
    }
}

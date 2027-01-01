package dev.canicode.mobile.data

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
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
        assertEquals("project:proj-1", shell.projects.single().stableKey)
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
                  {"id":"i-2","ordinal":2,"type":"file_change","fileName":"App.kt","diff":"@@ -1 +1 @@\n-old\n+new","status":"completed"},
                  {"id":"i-3","ordinal":3,"type":"assistant_message","text":"Done","streaming":false}
                ]
              }
            }
        """.trimIndent()
        val detail = ProjectionParser.parseThreadDetailSnapshot("env-1", detailJson)
        assertTrue(detail.rows.first() is TimelineRowProjection.HistoryGapRow)
        assertEquals("gap:cur-10", detail.rows.first().stableKey)
        assertTrue(detail.rows[1] is TimelineRowProjection.FileChangeDiffRow)

        val earlierPage = """
            {
              "snapshotSequence": 21,
              "hasMoreHistory": false,
              "nextCursor": null,
              "items": [
                {"id":"i-1","ordinal":1,"type":"user_message","text":"Build Android app","attachments":[],"inputIntent":"turn_start"},
                {"id":"i-2","ordinal":2,"type":"file_change","fileName":"App.kt","diff":"@@ -1 +1 @@\n-old\n+new","status":"completed"}
              ]
            }
        """.trimIndent()
        val merged = ProjectionParser.mergeEarlierHistoryPage(detail, earlierPage)
        assertFalse(merged.hasMoreHistory)
        assertEquals(listOf("item:i-1", "item:i-2", "item:i-3"), merged.rows.map { it.stableKey })
    }
}

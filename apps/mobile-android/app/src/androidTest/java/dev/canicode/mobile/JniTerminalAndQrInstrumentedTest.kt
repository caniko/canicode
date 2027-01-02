package dev.canicode.mobile

import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import uniffi.canicode_mobile_ffi.decodePairingQr
import uniffi.canicode_mobile_ffi.openTerminal
import uniffi.canicode_mobile_ffi.parsePairingUri
import java.nio.charset.StandardCharsets

/**
 * Installed-APK instrumentation tests verifying real JNI execution of `libcanicode_mobile_ffi.so`:
 * terminal attach, replay (zero PTY replies), live feed + DSR reply, Unicode wide glyphs, resize,
 * encodePaste, and real CameraX-strided `rxing` QR decoding.
 */
@RunWith(AndroidJUnit4::class)
class JniTerminalAndQrInstrumentedTest {

    // Generated via qrencode -t ASCIIi -m 2 for:
    // "canicode://pair?url=http%3A%2F%2F192.168.1.5%3A3773&token=qr-live-42"
    // ('#' = light/255, ' ' = dark/0)
    private val qrMatrixInverted = listOf(
        "#####################################",
        "#####################################",
        "##       ### # #  ##  ##   #       ##",
        "## ##### # # ### # # ##  ### ##### ##",
        "## #   # #####  # #  #   # # #   # ##",
        "## #   # #   #  ## ###  #### #   # ##",
        "## #   # ## ####   #### #  # #   # ##",
        "## ##### #  #  # # #  # #  # ##### ##",
        "##       # # # # # # # # # #       ##",
        "###########   # #  #  ##  ###########",
        "##     #    # ##  ####### # # # # ###",
        "### ##### ## # # ###    ###   ## # ##",
        "## #  #  # # ##### ## ##        # ###",
        "###  # ### ###  # #  #   #    #   ###",
        "## #  #  ##  # #   # ##  #  ## ### ##",
        "#####   ####### ### ## #     ## ## ##",
        "#### ##  #  #  ### #  # ##  ### # ###",
        "#### ####  ## ###   # # ##  #    # ##",
        "###  ### #  # ###  ##  #### #  ##  ##",
        "##   # #### ##  #####  ## #  ##  # ##",
        "##  # #      ##  ###  #### #####  ###",
        "### ### ## # #  # # ##  ####  #   ###",
        "## #   # ## ## # ##   #  ## #  ######",
        "## ####### ######   #   # ## ##  # ##",
        "## # #   #     ### ##  ###    #   ###",
        "## ### ## ### ##    # #  #### ##   ##",
        "## # # # #    ### #  #####      #####",
        "########## ###         ##  ### ### ##",
        "##       #   ##  # ### #   # # ## ###",
        "## ##### #####  #   #  #   ### # ####",
        "## #   # # ### #   # #   #     ### ##",
        "## #   # # ####### ## ## # ###  # ###",
        "## #   # # ##  ###### # ###  ## #####",
        "## ##### #    ##  # #######  # # ####",
        "##       #    ####    #     ## ## ###",
        "#####################################",
        "#####################################",
    )

    @Test
    fun terminalAttachReplayLiveReplyUnicodeResizeAndShutdownWorkOverInstalledJni() = runBlocking {
        val session = openTerminal(cols = 40u, rows = 12u, readOnly = false)
        try {
            // 1. Replay with a DA1 query MUST render history and NEVER return PTY replies.
            session.replay("History\r\n\u001B[c".toByteArray(StandardCharsets.UTF_8))
            val afterReplay = session.snapshot()
            assertEquals(40u.toUShort(), afterReplay.cols)
            assertEquals(12u.toUShort(), afterReplay.rows)
            val replayRow0 = afterReplay.cells.take(40).joinToString("") { it.text }.trimEnd()
            assertTrue("Expected replayed history text, got '$replayRow0'", replayRow0.contains("History"))

            // 2. Live feed with DSR cursor-position query + Unicode CJK & emoji
            val liveInput = "\r\n你好🚀\u001B[6n".toByteArray(StandardCharsets.UTF_8)
            val replies = session.feed(liveInput)
            assertTrue("Expected live DSR PTY reply", replies.isNotEmpty())
            val replyStr = String(replies.first(), StandardCharsets.UTF_8)
            assertTrue("Expected CPR reply format ESC[r;cR, got '$replyStr'", replyStr.startsWith("\u001B[") && replyStr.endsWith("R"))

            val afterUnicode = session.snapshot()
            val allText = afterUnicode.cells.joinToString("") { it.text }
            assertTrue("Expected CJK '你好' in snapshot", allText.contains("你") && allText.contains("好"))
            assertTrue("Expected emoji '🚀' in snapshot", allText.contains("🚀"))

            // 3. Resize
            session.resize(cols = 80u, rows = 24u)
            val afterResize = session.snapshot()
            assertEquals(80u.toUShort(), afterResize.cols)
            assertEquals(24u.toUShort(), afterResize.rows)
            assertEquals(80 * 24, afterResize.cells.size)

            // 4. Encode paste
            val pasted = session.encodePaste("echo ok")
            assertTrue(String(pasted, StandardCharsets.UTF_8).contains("echo ok"))
        } finally {
            session.shutdown()
            session.close()
        }
    }

    @Test
    fun pairingUriAndRealCameraXStridedQrDecodeWorkOverInstalledJni() {
        val target = parsePairingUri("canicode://pair?url=http%3A%2F%2F192.168.1.5%3A3773&token=abc123")
        assertEquals("http://192.168.1.5:3773", target.origin)
        assertEquals("abc123", target.token)

        val scale = 4
        val modSize = qrMatrixInverted.size
        val dim = (modSize + 4) * scale
        for ((pixelStride, padding) in listOf(1 to 0, 1 to 16, 2 to 7)) {
            val rowStride = dim * pixelStride + padding
            val luma = ByteArray((dim - 1) * rowStride + (dim - 1) * pixelStride + 1) { 0xFF.toByte() }
            for (my in 0 until modSize) {
                val rowStr = qrMatrixInverted[my]
                for (mx in 0 until modSize) {
                    if (rowStr[mx] == ' ') {
                        for (dy in 0 until scale) {
                            val py = (my + 2) * scale + dy
                            for (dx in 0 until scale) {
                                val px = (mx + 2) * scale + dx
                                luma[py * rowStride + px * pixelStride] = 0
                            }
                        }
                    }
                }
            }
            val decoded = decodePairingQr(
                luma = luma,
                width = dim.toUInt(),
                height = dim.toUInt(),
                rowStride = rowStride.toUInt(),
                pixelStride = pixelStride.toUInt(),
            )
            assertNotNull("Expected rxing JNI decode for stride=$pixelStride pad=$padding", decoded)
            assertEquals("http://192.168.1.5:3773", decoded!!.origin)
            assertEquals("qr-live-42", decoded.token)
        }

        // Blank luma frame returns null (no QR present) without crashing
        val none = decodePairingQr(
            luma = ByteArray(64 * 64) { 0xFF.toByte() },
            width = 64u,
            height = 64u,
            rowStride = 64u,
            pixelStride = 1u,
        )
        assertNull(none)
    }
}

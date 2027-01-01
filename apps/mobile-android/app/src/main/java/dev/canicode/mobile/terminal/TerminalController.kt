package dev.canicode.mobile.terminal

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import uniffi.canicode_mobile_ffi.TerminalKey
import uniffi.canicode_mobile_ffi.TerminalKeyAction
import uniffi.canicode_mobile_ffi.TerminalSession
import uniffi.canicode_mobile_ffi.TerminalSnapshot
import uniffi.canicode_mobile_ffi.openTerminal
import java.nio.charset.StandardCharsets

/**
 * Lifecycle-managed controller over `libcanicode_mobile_ffi.so`'s `wasmi` Ghostty VT terminal.
 *
 * Security/protocol invariant:
 * - `replay(history)` NEVER emits PTY replies.
 * - Only `feed(liveOutput)` returns terminal query replies (DA1/DSR/etc.) for live PTY forwarding.
 */
class TerminalController(
    private val onGeometry: suspend (Int, Int, Boolean) -> Unit,
    private val onDetach: () -> Unit,
    private val onPtyWrite: suspend (ByteArray) -> Unit = {},
) {
    private var session: TerminalSession? = null

    private val _snapshot = MutableStateFlow<TerminalSnapshot?>(null)
    val snapshot: StateFlow<TerminalSnapshot?> = _snapshot.asStateFlow()

    private val _status = MutableStateFlow("Detached")
    val status: StateFlow<String> = _status.asStateFlow()

    suspend fun attach(cols: Int = 80, rows: Int = 24, readOnly: Boolean = false) {
        detach()
        val opened = openTerminal(cols.toUShort(), rows.toUShort(), readOnly)
        session = opened
        _status.value = if (readOnly) "Observing (${cols}x${rows})" else "Attached (${cols}x${rows})"
        _snapshot.value = opened.snapshot()
        onGeometry(cols, rows, true)
    }

    internal suspend fun onRemoteEvent(event: org.json.JSONObject) {
        when (event.optString("type")) {
            "snapshot", "started", "restarted" -> {
                val history = event.optJSONObject("snapshot")?.optString("history") ?: return
                replay(history.toByteArray())
            }
            "output" -> feed(event.optString("data").toByteArray())
            "closed", "exited" -> streamEnded(true)
            "error" -> streamEnded(false)
        }
    }

    internal fun streamEnded(success: Boolean) {
        onDetach()
        _status.value = if (success) "Stream ended" else "Attach failed"
    }

    suspend fun replay(history: ByteArray) {
        val active = session ?: return
        active.replay(history)
        _snapshot.value = active.snapshot()
    }

    suspend fun feed(liveOutput: ByteArray): List<ByteArray> {
        val active = session ?: return emptyList()
        val replies = active.feed(liveOutput)
        for (reply in replies) {
            onPtyWrite(reply)
        }
        _snapshot.value = active.snapshot()
        return replies
    }

    suspend fun resize(cols: Int, rows: Int) {
        val active = session ?: return
        active.resize(cols.toUShort(), rows.toUShort())
        _status.value = "Attached (${cols}x${rows})"
        _snapshot.value = active.snapshot()
        onGeometry(cols, rows, false)
    }

    suspend fun sendLine(text: String) {
        val active = session ?: return
        if (text.isNotEmpty()) {
            val encoded = active.encodePaste(text)
            if (encoded.isEmpty() || session !== active) return
            onPtyWrite(encoded)
        }
        // Readline treats Enter inside bracketed paste as a literal newline.
        if (session === active) sendRawControl("\r")
    }

    suspend fun sendKey(
        keyCode: UInt,
        text: String = "",
        mods: UShort = 0u,
        unshiftedCodepoint: UInt = 0u,
    ) {
        val active = session ?: return
        val encoded = active.encodeKey(
            TerminalKey(
                action = TerminalKeyAction.PRESS,
                key = keyCode,
                mods = mods,
                consumedMods = 0u,
                composing = false,
                unshiftedCodepoint = unshiftedCodepoint,
                text = text,
            ),
        )
        if (encoded.isNotEmpty()) {
            onPtyWrite(encoded)
        }
    }

    suspend fun sendRawControl(sequence: String) {
        onPtyWrite(sequence.toByteArray(StandardCharsets.UTF_8))
    }

    suspend fun hyperlinkAt(col: Int, row: Int): String? {
        val active = session ?: return null
        return active.hyperlinkAt(col.toUShort(), row.toUShort())
    }

    suspend fun detach() {
        val active = session ?: return
        session = null
        _snapshot.value = null
        onDetach()
        try {
            active.shutdown()
        } finally {
            active.close()
        }
        _status.value = "Detached"
    }
}

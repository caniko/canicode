package dev.canicode.mobile.terminal

import android.graphics.Paint
import android.graphics.Typeface
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.drawIntoCanvas
import androidx.compose.ui.graphics.nativeCanvas
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.launch
import uniffi.canicode_mobile_ffi.TerminalSnapshot
import kotlin.math.floor

/**
 * High-performance Canvas monospace cell renderer over `wasmi` UniFFI [TerminalSnapshot].
 * Zero continuous animations; redraws strictly when a new [TerminalSnapshot] arrives.
 */
@Composable
fun TerminalCanvasView(
    controller: TerminalController,
    readOnly: Boolean,
    modifier: Modifier = Modifier,
) {
    val snapshot by controller.snapshot.collectAsState()
    val status by controller.status.collectAsState()
    val scope = rememberCoroutineScope()
    val density = LocalDensity.current
    val textSizePx = with(density) { 12.sp.toPx() }
    val paint = remember(textSizePx) {
        Paint(Paint.ANTI_ALIAS_FLAG).apply {
            typeface = Typeface.MONOSPACE
            textSize = textSizePx
        }
    }
    val cellWidth = remember(paint) { paint.measureText("M").coerceAtLeast(8f) }
    val cellHeight = remember(paint) {
        val fm = paint.fontMetrics
        (fm.descent - fm.ascent).coerceAtLeast(14f)
    }
    val baselineOffset = remember(paint) { -paint.fontMetrics.ascent }

    var inputLine by remember { mutableStateOf("") }
    var lastCols by remember { mutableStateOf(0) }
    var lastRows by remember { mutableStateOf(0) }

    LaunchedEffect(controller, readOnly) {
        try {
            controller.attach(if (lastCols > 0) lastCols else 80, if (lastRows > 0) lastRows else 24, readOnly)
            kotlinx.coroutines.awaitCancellation()
        } finally {
            controller.detach()
        }
    }

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(Color(0xFF0A0E14)),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 12.dp, vertical = 6.dp),
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(
                text = "Terminal • $status",
                style = MaterialTheme.typography.labelMedium,
                color = Color(0xFF94A3B8),
            )
        }

        Canvas(
            modifier = Modifier
                .weight(1f)
                .fillMaxWidth()
                .onSizeChanged { size ->
                    if (!readOnly && size.width > 0 && size.height > 0) {
                        val cols = floor(size.width / cellWidth).toInt().coerceIn(20, 240)
                        val rows = floor(size.height / cellHeight).toInt().coerceIn(6, 120)
                        if (cols != lastCols || rows != lastRows) {
                            lastCols = cols
                            lastRows = rows
                            scope.launch {
                                runCatching { controller.resize(cols, rows) }
                            }
                        }
                    }
                },
        ) {
            val snap = snapshot ?: return@Canvas
            drawTerminalSnapshot(snap, paint, cellWidth, cellHeight, baselineOffset)
        }

        if (!readOnly) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 8.dp, vertical = 4.dp),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                OutlinedButton(onClick = { scope.launch { controller.sendRawControl("\u0003") } }) {
                    Text("Ctrl+C")
                }
                OutlinedButton(onClick = { scope.launch { controller.sendRawControl("\u001B") } }) {
                    Text("Esc")
                }
                OutlinedButton(onClick = { scope.launch { controller.sendRawControl("\t") } }) {
                    Text("Tab")
                }
            }
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(8.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                OutlinedTextField(
                    value = inputLine,
                    onValueChange = { inputLine = it },
                    modifier = Modifier.weight(1f),
                    singleLine = true,
                    placeholder = { Text("Send terminal input…") },
                )
                Button(
                    onClick = {
                        val line = inputLine
                        inputLine = ""
                        scope.launch { controller.sendText("$line\r") }
                    },
                ) {
                    Text("Send")
                }
            }
        }
    }
}

private fun androidx.compose.ui.graphics.drawscope.DrawScope.drawTerminalSnapshot(
    snapshot: TerminalSnapshot,
    paint: Paint,
    cellWidth: Float,
    cellHeight: Float,
    baselineOffset: Float,
) {
    val cols = snapshot.cols.toInt()
    val rows = snapshot.rows.toInt()
    val cells = snapshot.cells
    if (cols <= 0 || rows <= 0 || cells.size < cols * rows) return

    for (r in 0 until rows) {
        val top = r * cellHeight
        if (top > size.height) break
        for (c in 0 until cols) {
            val left = c * cellWidth
            if (left > size.width) break
            val cell = cells[r * cols + c]
            val bg = Color(cell.backgroundArgb.toInt())
            if (bg.alpha > 0f) {
                drawRect(
                    color = bg,
                    topLeft = Offset(left, top),
                    size = Size(cellWidth + 0.5f, cellHeight + 0.5f),
                )
            }
            if (!cell.invisible && cell.text.isNotEmpty() && cell.text != " ") {
                drawIntoCanvas { canvas ->
                    paint.color = cell.foregroundArgb.toInt()
                    paint.isFakeBoldText = cell.bold
                    paint.textSkewX = if (cell.italic) -0.2f else 0f
                    paint.isUnderlineText = cell.underline
                    paint.isStrikeThruText = cell.strikethrough
                    canvas.nativeCanvas.drawText(cell.text, left, top + baselineOffset, paint)
                }
            }
        }
    }

    snapshot.cursor?.let { cursor ->
        val cx = cursor.col.toInt() * cellWidth
        val cy = cursor.row.toInt() * cellHeight
        drawRect(
            color = Color(0x8838BDF8),
            topLeft = Offset(cx, cy),
            size = Size(cellWidth, cellHeight),
        )
    }
}

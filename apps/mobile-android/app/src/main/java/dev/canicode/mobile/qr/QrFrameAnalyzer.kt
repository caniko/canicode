package dev.canicode.mobile.qr

import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import uniffi.canicode_mobile_ffi.MobileException
import uniffi.canicode_mobile_ffi.PairingTarget
import uniffi.canicode_mobile_ffi.decodePairingQr
import java.nio.ByteBuffer
import java.util.concurrent.atomic.AtomicBoolean

data class LumaFrame(
    val bytes: ByteArray,
    val width: Int,
    val height: Int,
    val rowStride: Int,
    val pixelStride: Int,
)

fun interface QrDecoder {
    fun decode(frame: LumaFrame): PairingTarget?
}

object UniffiRxingQrDecoder : QrDecoder {
    override fun decode(frame: LumaFrame): PairingTarget? =
        decodePairingQr(
            luma = frame.bytes,
            width = frame.width.toUInt(),
            height = frame.height.toUInt(),
            rowStride = frame.rowStride.toUInt(),
            pixelStride = frame.pixelStride.toUInt(),
        )
}

/**
 * CameraX Y-plane analyzer that copies raw luma bytes, immediately closes the [ImageProxy],
 * and invokes Rust `rxing` via UniFFI `decodePairingQr`. Zero Play Services or MLKit.
 */
class QrFrameAnalyzer(
    private val decoder: QrDecoder = UniffiRxingQrDecoder,
    private val onPairingTarget: (PairingTarget) -> Unit,
    private val onInvalidQr: () -> Unit = {},
) : ImageAnalysis.Analyzer {

    private val delivered = AtomicBoolean(false)

    fun reset() {
        delivered.set(false)
    }

    override fun analyze(image: ImageProxy) {
        val frame = try {
            if (delivered.get()) return
            extractYPlane(image)
        } finally {
            image.close()
        }

        if (frame == null) return
        try {
            val target = decoder.decode(frame)
            if (target != null && delivered.compareAndSet(false, true)) {
                onPairingTarget(target)
            }
        } catch (_: MobileException.InvalidPairing) {
            onInvalidQr()
        } catch (_: MobileException) {
            // Ignore malformed single frame and continue scanning.
        }
    }

    companion object {
        fun extractYPlane(image: ImageProxy): LumaFrame? {
            if (image.planes.isEmpty() || image.width <= 0 || image.height <= 0) return null
            val yPlane = image.planes[0]
            val buffer: ByteBuffer = yPlane.buffer
            val remaining = buffer.remaining()
            if (remaining <= 0) return null
            val bytes = ByteArray(remaining)
            buffer.get(bytes)
            return LumaFrame(
                bytes = bytes,
                width = image.width,
                height = image.height,
                rowStride = yPlane.rowStride,
                pixelStride = yPlane.pixelStride,
            )
        }
    }
}

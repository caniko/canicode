package dev.canicode.mobile.qr

import android.graphics.ImageFormat
import android.graphics.Rect
import android.media.Image
import androidx.camera.core.ImageInfo
import androidx.camera.core.ImageProxy
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import uniffi.canicode_mobile_ffi.PairingTarget
import java.nio.ByteBuffer

class QrFrameAnalyzerTest {
    @Test
    fun extractsYPlaneAndAlwaysClosesImageProxyBeforeDeliveringTarget() {
        var closed = false
        var seenFrame: LumaFrame? = null
        var delivered: PairingTarget? = null
        val yBytes = byteArrayOf(1, 2, 3, 4, 5, 6, 7, 8)

        val fakeProxy = object : ImageProxy {
            override fun close() { closed = true }
            override fun getCropRect(): Rect = Rect(0, 0, 2, 2)
            override fun setCropRect(rect: Rect?) = Unit
            override fun getFormat(): Int = ImageFormat.YUV_420_888
            override fun getHeight(): Int = 2
            override fun getWidth(): Int = 2
            override fun getPlanes(): Array<ImageProxy.PlaneProxy> = arrayOf(
                object : ImageProxy.PlaneProxy {
                    override fun getRowStride(): Int = 4
                    override fun getPixelStride(): Int = 1
                    override fun getBuffer(): ByteBuffer = ByteBuffer.wrap(yBytes)
                },
            )
            override fun getImageInfo(): ImageInfo = throw UnsupportedOperationException()
            override fun getImage(): Image? = null
        }

        val analyzer = QrFrameAnalyzer(
            decoder = { frame ->
                assertTrue("ImageProxy must be closed before invoking native decoder", closed)
                seenFrame = frame
                PairingTarget(origin = "http://192.168.1.10:3773", token = "pair-123")
            },
            onPairingTarget = { delivered = it },
        )

        analyzer.analyze(fakeProxy)
        assertTrue(closed)
        assertEquals(2, seenFrame?.width)
        assertEquals(2, seenFrame?.height)
        assertEquals(4, seenFrame?.rowStride)
        assertEquals(1, seenFrame?.pixelStride)
        assertEquals(8, seenFrame?.bytes?.size)
        assertEquals("http://192.168.1.10:3773", delivered?.origin)
    }
}

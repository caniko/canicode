package dev.canicode.mobile.migration

import android.util.Base64
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.fail
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.math.BigInteger
import java.nio.charset.StandardCharsets
import java.security.KeyPairGenerator
import java.security.MessageDigest
import java.security.interfaces.ECPrivateKey
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], manifest = Config.NONE)
class DpopKeyMaterialTest {
    private val b64Flags = Base64.URL_SAFE or Base64.NO_PADDING or Base64.NO_WRAP

    private fun toFixed32Bytes(v: BigInteger): ByteArray {
        val raw = v.toByteArray()
        return when {
            raw.size == 32 -> raw
            raw.size > 32 -> raw.copyOfRange(raw.size - 32, raw.size)
            else -> ByteArray(32 - raw.size) + raw
        }
    }

    private fun generateP256Jwk(): Pair<String, String> {
        val kpg = KeyPairGenerator.getInstance("EC")
        kpg.initialize(ECGenParameterSpec("secp256r1"))
        val kp = kpg.generateKeyPair()
        val pub = kp.public as ECPublicKey
        val priv = kp.private as ECPrivateKey
        val x = Base64.encodeToString(toFixed32Bytes(pub.w.affineX), b64Flags)
        val y = Base64.encodeToString(toFixed32Bytes(pub.w.affineY), b64Flags)
        val d = Base64.encodeToString(toFixed32Bytes(priv.s), b64Flags)
        val rawJwk = JSONObject()
            .put("kty", "EC")
            .put("crv", "P-256")
            .put("x", x)
            .put("y", y)
            .put("d", d)
            .toString()
        val canonicalPublic = """{"crv":"P-256","kty":"EC","x":"$x","y":"$y"}"""
        val expectedTp = Base64.encodeToString(
            MessageDigest.getInstance("SHA-256").digest(canonicalPublic.toByteArray(StandardCharsets.UTF_8)),
            b64Flags,
        )
        return rawJwk to expectedTp
    }

    @Test
    fun validatesP256KeyComputesExactRfc7638ThumbprintAndRewrapsIntact() {
        val (rawJwk, expectedThumbprint) = generateP256Jwk()
        val validated = DpopKeyMaterial.parseAndValidate(rawJwk)
        assertEquals(expectedThumbprint, validated.thumbprint)
        assertFalse(validated.toString().contains("\"d\""))

        val box = InMemorySecretBox()
        val wrapped = validated.sealForGeneration(box, generation = 7L)
        val reopened = DpopKeyMaterial.verifyRewrappedKey(box, generation = 7L, expectedThumbprint, wrapped)
        assertEquals(expectedThumbprint, reopened.thumbprint)

        // Wrong generation AAD must fail authentication.
        try {
            DpopKeyMaterial.verifyRewrappedKey(box, generation = 8L, expectedThumbprint, wrapped)
            fail("Expected AAD failure on mismatched generation")
        } catch (_: Exception) {
            // expected
        }
    }

    @Test
    fun rejectsMismatchedPrivateScalarAndInvalidCurve() {
        val (jwk1, _) = generateP256Jwk()
        val (jwk2, _) = generateP256Jwk()
        val obj1 = JSONObject(jwk1)
        val obj2 = JSONObject(jwk2)

        // Swap private scalar d from key2 onto public (x, y) from key1 -> d*G != (x, y)
        val mismatched = JSONObject(obj1.toString()).put("d", obj2.getString("d")).toString()
        try {
            DpopKeyMaterial.parseAndValidate(mismatched)
            fail("Expected DPOP_KEY_INVALID on mismatched d")
        } catch (e: MigrationException) {
            assertEquals(MigrationErrorCode.DPOP_KEY_INVALID, e.code)
        }

        val wrongCurve = JSONObject(obj1.toString()).put("crv", "P-384").toString()
        try {
            DpopKeyMaterial.parseAndValidate(wrongCurve)
            fail("Expected DPOP_KEY_INVALID on P-384")
        } catch (e: MigrationException) {
            assertEquals(MigrationErrorCode.DPOP_KEY_INVALID, e.code)
        }
    }
}

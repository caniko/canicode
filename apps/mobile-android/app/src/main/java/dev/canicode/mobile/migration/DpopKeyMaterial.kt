package dev.canicode.mobile.migration

import android.util.Base64
import org.json.JSONException
import org.json.JSONObject
import java.math.BigInteger
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.security.AlgorithmParameters
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.PrivateKey
import java.security.Signature
import java.security.interfaces.ECPrivateKey
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import java.security.spec.ECParameterSpec
import java.security.spec.ECPoint
import java.security.spec.ECPrivateKeySpec
import java.security.spec.ECPublicKeySpec
import java.util.UUID

class ValidatedDpopKey internal constructor(
    val thumbprint: String,
    val publicJwkJson: String,
    private val privateJwkJson: String,
    private val signingKey: PrivateKey,
) {
    /**
     * Seals the private EC P-256 JWK under the app-private Keystore box, bound to generation & thumbprint via AAD.
     */
    fun sealForGeneration(secretBox: SecretBox, generation: Long): ByteArray {
        val plaintext = privateJwkJson.toByteArray(StandardCharsets.UTF_8)
        return try {
            secretBox.seal(
                alias = AndroidKeystoreSecretBox.ALIAS_DPOP_JWK,
                plaintext = plaintext,
                aad = aadFor(generation, thumbprint),
            )
        } finally {
            plaintext.fill(0)
        }
    }

    internal fun proof(method: String, url: String, token: String? = null): String {
        fun encode(bytes: ByteArray) = Base64.encodeToString(bytes, Base64.NO_PADDING or Base64.URL_SAFE or Base64.NO_WRAP)
        val header = JSONObject().put("typ", "dpop+jwt").put("alg", "ES256").put("jwk", JSONObject(publicJwkJson))
        val payload = JSONObject().put("htm", method).put("htu", url.substringBefore('?').substringBefore('#'))
            .put("iat", System.currentTimeMillis() / 1000).put("jti", UUID.randomUUID().toString())
        if (token != null) payload.put("ath", encode(MessageDigest.getInstance("SHA-256").digest(token.toByteArray())))
        val input = encode(header.toString().toByteArray()) + "." + encode(payload.toString().toByteArray())
        val der = Signature.getInstance("SHA256withECDSA").run {
            initSign(signingKey)
            update(input.toByteArray())
            sign()
        }
        // JCA emits two DER INTEGERs. JOSE requires exactly 32 unsigned bytes per component.
        val raw = ByteArray(64)
        var pos = 2
        for (end in intArrayOf(32, 64)) {
            check(der[pos++].toInt() == 2)
            val length = der[pos++].toInt()
            val size = minOf(length, 32)
            pos += length
            der.copyInto(raw, end - size, pos - size, pos)
        }
        return "$input.${encode(raw)}"
    }

    override fun toString(): String = "ValidatedDpopKey(thumbprint=$thumbprint)"

    companion object {
        fun aadFor(generation: Long, thumbprint: String): ByteArray =
            "dpop-p256:v1:gen=$generation:tp=$thumbprint".toByteArray(StandardCharsets.UTF_8)
    }
}

/**
 * Validates EC P-256 DPoP private JWKs and computes RFC 7638 SHA-256 base64url thumbprints
 * matching `packages/client-runtime/src/relay/dpopProof.ts` and `apps/mobile/src/features/cloud/dpop.ts`.
 */
object DpopKeyMaterial {
    private val curve = ECGenParameterSpec("secp256r1")
    private val params by lazy {
        AlgorithmParameters.getInstance("EC").apply { init(curve) }.getParameterSpec(ECParameterSpec::class.java)
    }

    internal fun generate(): ValidatedDpopKey {
        val pair = KeyPairGenerator.getInstance("EC").apply { initialize(curve) }.generateKeyPair()
        val point = (pair.public as ECPublicKey).w
        fun coordinate(value: BigInteger): String {
            val bytes = value.toByteArray()
            val width = minOf(32, bytes.size)
            return Base64.encodeToString(bytes.copyInto(ByteArray(32), 32 - width, bytes.size - width), BASE64_URL_FLAGS)
        }
        val jwk = JSONObject(canonicalPublicJwkJson(coordinate(point.affineX), coordinate(point.affineY)))
        return parseAndValidate(jwk.put("d", coordinate((pair.private as ECPrivateKey).s)).toString())
    }

    private const val BASE64_URL_FLAGS = Base64.URL_SAFE or Base64.NO_PADDING or Base64.NO_WRAP

    fun parseAndValidate(rawJson: String): ValidatedDpopKey {
        val obj = try {
            JSONObject(rawJson)
        } catch (_: JSONException) {
            throw MigrationException(MigrationErrorCode.DPOP_KEY_INVALID, "Malformed DPoP JWK JSON")
        }
        val kty = obj.optString("kty", "")
        val crv = obj.optString("crv", "")
        val xStr = obj.optString("x", "")
        val yStr = obj.optString("y", "")
        val dStr = obj.optString("d", "")

        if (kty != "EC" || crv != "P-256") {
            throw MigrationException(MigrationErrorCode.DPOP_KEY_INVALID, "DPoP key must be EC P-256")
        }
        val xBytes = decodeCanonicalCoordinate(xStr)
        val yBytes = decodeCanonicalCoordinate(yStr)
        val dBytes = decodeCanonicalCoordinate(dStr)

        val x = BigInteger(1, xBytes)
        val y = BigInteger(1, yBytes)
        val d = BigInteger(1, dBytes)
        val privateKey = try {
            val prime = (params.curve.field as java.security.spec.ECFieldFp).p
            if (x >= prime || y >= prime || d <= BigInteger.ZERO || d >= params.order) {
                throw MigrationException(MigrationErrorCode.DPOP_KEY_INVALID, "DPoP P-256 coordinate out of field/order range")
            }
            val factory = KeyFactory.getInstance("EC")
            val publicKey = factory.generatePublic(ECPublicKeySpec(ECPoint(x, y), params))
            val privateKey = factory.generatePrivate(ECPrivateKeySpec(d, params))
            val challenge = publicKey.encoded
            val verifier = Signature.getInstance("SHA256withECDSA")
            verifier.initSign(privateKey)
            verifier.update(challenge)
            val signature = verifier.sign()
            verifier.initVerify(publicKey)
            verifier.update(challenge)
            if (!verifier.verify(signature)) throw MigrationException(MigrationErrorCode.DPOP_KEY_INVALID, "DPoP key mismatch")
            privateKey
        } catch (_: java.security.GeneralSecurityException) {
            throw MigrationException(MigrationErrorCode.DPOP_KEY_INVALID, "Invalid P-256 key")
        } finally {
            dBytes.fill(0)
        }

        val publicCanonicalJson = canonicalPublicJwkJson(xStr, yStr)
        val thumbprint = computeThumbprintFromCanonicalJson(publicCanonicalJson)
        val privateCanonicalJson = JSONObject()
            .put("crv", "P-256")
            .put("d", dStr)
            .put("kty", "EC")
            .put("x", xStr)
            .put("y", yStr)
            .toString()

        return ValidatedDpopKey(
            thumbprint = thumbprint,
            publicJwkJson = publicCanonicalJson,
            privateJwkJson = privateCanonicalJson,
            signingKey = privateKey,
        )
    }

    fun computeThumbprint(x: String, y: String): String {
        decodeCanonicalCoordinate(x)
        decodeCanonicalCoordinate(y)
        return computeThumbprintFromCanonicalJson(canonicalPublicJwkJson(x, y))
    }

    fun verifyRewrappedKey(
        secretBox: SecretBox,
        generation: Long,
        expectedThumbprint: String,
        wrappedBlob: ByteArray,
    ): ValidatedDpopKey {
        val raw = secretBox.open(
            alias = AndroidKeystoreSecretBox.ALIAS_DPOP_JWK,
            blob = wrappedBlob,
            aad = ValidatedDpopKey.aadFor(generation, expectedThumbprint),
        )
        return try {
            val parsed = parseAndValidate(String(raw, StandardCharsets.UTF_8))
            if (parsed.thumbprint != expectedThumbprint) {
                throw MigrationException(
                    MigrationErrorCode.DPOP_THUMBPRINT_MISMATCH,
                    "Rewrapped DPoP key thumbprint mismatch",
                )
            }
            parsed
        } finally {
            raw.fill(0)
        }
    }

    private fun canonicalPublicJwkJson(x: String, y: String): String =
        """{"crv":"P-256","kty":"EC","x":"$x","y":"$y"}"""

    private fun computeThumbprintFromCanonicalJson(canonicalJson: String): String {
        val digest = MessageDigest.getInstance("SHA-256")
            .digest(canonicalJson.toByteArray(StandardCharsets.UTF_8))
        return Base64.encodeToString(digest, BASE64_URL_FLAGS)
    }

    private fun decodeCanonicalCoordinate(value: String): ByteArray {
        if (value.isEmpty() || '=' in value || '+' in value || '/' in value || value.any(Char::isWhitespace)) {
            throw MigrationException(MigrationErrorCode.DPOP_KEY_INVALID, "Non-canonical base64url coordinate")
        }
        val decoded = try {
            Base64.decode(value, BASE64_URL_FLAGS)
        } catch (_: IllegalArgumentException) {
            throw MigrationException(MigrationErrorCode.DPOP_KEY_INVALID, "Invalid base64url coordinate")
        }
        if (decoded.size != 32 || Base64.encodeToString(decoded, BASE64_URL_FLAGS) != value) {
            throw MigrationException(MigrationErrorCode.DPOP_KEY_INVALID, "DPoP coordinate is not 32 canonical bytes")
        }
        return decoded
    }
}

package dev.canicode.mobile.migration

import android.content.Context
import android.util.Base64
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.nio.charset.StandardCharsets
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], manifest = Config.NONE)
class ExpoSecureStoreReaderTest {
    private val context = RuntimeEnvironment.getApplication()
    private val random = SecureRandom()

    private class MapKeyStoreLookup(
        private val secrets: Map<String, KeyStore.SecretKeyEntry> = emptyMap(),
        private val privates: Map<String, KeyStore.PrivateKeyEntry> = emptyMap(),
    ) : ExpoKeyStoreLookup {
        override fun getSecretKeyEntry(alias: String): KeyStore.SecretKeyEntry? = secrets[alias]
        override fun getPrivateKeyEntry(alias: String): KeyStore.PrivateKeyEntry? = privates[alias]
    }

    private fun generateAesKey(): SecretKey =
        KeyGenerator.getInstance("AES").apply { init(256, random) }.generateKey()

    private fun encryptAesItem(
        plaintext: String,
        key: SecretKey,
        usesSuffix: Boolean,
        requireAuth: Boolean = false,
        keychainService: String = ExpoSecureStoreReader.DEFAULT_KEYSTORE_ALIAS,
        tlen: Int = 128,
    ): String {
        val iv = ByteArray(12).also(random::nextBytes)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key, GCMParameterSpec(tlen, iv))
        val ct = cipher.doFinal(plaintext.toByteArray(StandardCharsets.UTF_8))
        return JSONObject()
            .put("ct", Base64.encodeToString(ct, Base64.NO_WRAP))
            .put("iv", Base64.encodeToString(iv, Base64.NO_WRAP))
            .put("tlen", tlen)
            .put("scheme", "aes")
            .put("keystoreAlias", keychainService)
            .put("usesKeystoreSuffix", usesSuffix)
            .put("requireAuthentication", requireAuth)
            .toString()
    }

    private fun encryptHybridItem(
        plaintext: String,
        rsaPublic: java.security.PublicKey,
        usesSuffix: Boolean,
        requireAuth: Boolean = false,
        keychainService: String = ExpoSecureStoreReader.DEFAULT_KEYSTORE_ALIAS,
    ): String {
        val ephemeralAes = generateAesKey()
        val iv = ByteArray(12).also(random::nextBytes)
        val aesCipher = Cipher.getInstance("AES/GCM/NoPadding")
        aesCipher.init(Cipher.ENCRYPT_MODE, ephemeralAes, GCMParameterSpec(128, iv))
        val ct = aesCipher.doFinal(plaintext.toByteArray(StandardCharsets.UTF_8))

        val rsaCipher = Cipher.getInstance("RSA/ECB/PKCS1Padding")
        rsaCipher.init(Cipher.ENCRYPT_MODE, rsaPublic)
        val esk = rsaCipher.doFinal(ephemeralAes.encoded)

        return JSONObject()
            .put("ct", Base64.encodeToString(ct, Base64.NO_WRAP))
            .put("iv", Base64.encodeToString(iv, Base64.NO_WRAP))
            .put("tlen", 128)
            .put("esk", Base64.encodeToString(esk, Base64.NO_WRAP))
            .put("scheme", "hybrid")
            .put("keystoreAlias", keychainService)
            .put("usesKeystoreSuffix", usesSuffix)
            .put("requireAuthentication", requireAuth)
            .toString()
    }

    @Test
    fun decryptsAesPrefixedAndFallbackKeysWithLegacyAndExtendedAliases() {
        val prefs = context.getSharedPreferences("SecureStore_aes_test", Context.MODE_PRIVATE)
        prefs.edit().clear().commit()

        val extendedKey = generateAesKey()
        val legacyKey = generateAesKey()
        val authKey = generateAesKey()

        val extendedAlias = "AES/GCM/NoPadding:key_v1:keystoreUnauthenticated"
        val authAlias = "AES/GCM/NoPadding:key_v1:keystoreAuthenticated"
        val legacyAlias = "AES/GCM/NoPadding:key_v1"

        prefs.edit()
            .putString(
                "key_v1-t3code.connection-catalog.v1",
                encryptAesItem("""{"schemaVersion":1,"targets":[]}""", extendedKey, usesSuffix = true, requireAuth = false),
            )
            .putString(
                "t3code.agent-awareness.device-id",
                encryptAesItem("dev-legacy-123", legacyKey, usesSuffix = false, requireAuth = false),
            )
            .putString(
                "key_v1-t3code.auth-item",
                encryptAesItem("auth-secret-value", authKey, usesSuffix = true, requireAuth = true),
            )
            .commit()

        val reader = ExpoSecureStoreReader(
            prefs = prefs,
            keyStore = MapKeyStoreLookup(
                secrets = mapOf(
                    extendedAlias to KeyStore.SecretKeyEntry(extendedKey),
                    legacyAlias to KeyStore.SecretKeyEntry(legacyKey),
                    authAlias to KeyStore.SecretKeyEntry(authKey),
                ),
            ),
        )

        val catalog = reader.readItem("t3code.connection-catalog.v1") as SecureStoreReadResult.Present
        assertEquals("""{"schemaVersion":1,"targets":[]}""", catalog.value)
        assertEquals("aes", catalog.scheme)
        assertTrue(catalog.usedPrefixedKey)
        assertTrue(catalog.usedKeystoreSuffix)

        val device = reader.readItem("t3code.agent-awareness.device-id") as SecureStoreReadResult.Present
        assertEquals("dev-legacy-123", device.value)
        assertFalse(device.usedPrefixedKey)
        assertFalse(device.usedKeystoreSuffix)

        val authItem = reader.readItem("t3code.auth-item") as SecureStoreReadResult.Present
        assertEquals("auth-secret-value", authItem.value)

        assertEquals(SecureStoreReadResult.Absent, reader.readItem("t3code.absent-key"))
    }

    @Test
    fun decryptsHybridRsaAesEntriesForBothLegacyAndSuffixAliases() {
        val prefs = context.getSharedPreferences("SecureStore_hybrid_test", Context.MODE_PRIVATE)
        prefs.edit().clear().commit()

        val legacyPair = KeyPairGenerator.getInstance("RSA").apply { initialize(2048) }.generateKeyPair()
        val extPair = KeyPairGenerator.getInstance("RSA").apply { initialize(2048) }.generateKeyPair()

        // Fake PrivateKeyEntry using a stub certificate array (KeyStore.PrivateKeyEntry requires non-empty chain)
        val stubCert = generateSelfSignedStubCert(legacyPair)
        val stubCert2 = generateSelfSignedStubCert(extPair)

        prefs.edit()
            .putString(
                "t3code.connections",
                encryptHybridItem("""{"connections":[]}""", legacyPair.public, usesSuffix = false),
            )
            .putString(
                "key_v1-t3code.cloud.dpop-proof-key",
                encryptHybridItem("""{"kty":"EC","crv":"P-256"}""", extPair.public, usesSuffix = true),
            )
            .commit()

        val reader = ExpoSecureStoreReader(
            prefs = prefs,
            keyStore = MapKeyStoreLookup(
                privates = mapOf(
                    "RSA/None/PKCS1Padding:key_v1" to KeyStore.PrivateKeyEntry(legacyPair.private, arrayOf(stubCert)),
                    "RSA/None/PKCS1Padding:key_v1:keystoreUnauthenticated" to KeyStore.PrivateKeyEntry(extPair.private, arrayOf(stubCert2)),
                ),
            ),
        )

        val legacy = reader.readItem("t3code.connections") as SecureStoreReadResult.Present
        assertEquals("hybrid", legacy.scheme)
        assertEquals("""{"connections":[]}""", legacy.value)

        val dpop = reader.readItem("t3code.cloud.dpop-proof-key") as SecureStoreReadResult.Present
        assertEquals("hybrid", dpop.scheme)
        assertEquals("""{"kty":"EC","crv":"P-256"}""", dpop.value)
    }

    @Test
    fun decryptFailureNeverDeletesEntryOrReturnsEmptySuccessAndLeaksZeroSecrets() {
        val prefs = context.getSharedPreferences("SecureStore_fail_test", Context.MODE_PRIVATE)
        prefs.edit().clear().commit()

        val realKey = generateAesKey()
        val wrongKey = generateAesKey()
        val secretPayload = "super-secret-bearer-token-DO-NOT-LEAK-987654"
        val prefKey = "key_v1-t3code.connection-catalog.v1"
        val rawCipherJson = encryptAesItem(secretPayload, realKey, usesSuffix = true)
        prefs.edit().putString(prefKey, rawCipherJson).commit()

        // 1. Wrong key (AEADBadTagException / BadPaddingException)
        val wrongKeyReader = ExpoSecureStoreReader(
            prefs = prefs,
            keyStore = MapKeyStoreLookup(
                secrets = mapOf("AES/GCM/NoPadding:key_v1:keystoreUnauthenticated" to KeyStore.SecretKeyEntry(wrongKey)),
            ),
        )
        try {
            wrongKeyReader.readItem("t3code.connection-catalog.v1")
            fail("Expected MigrationException on wrong key")
        } catch (e: MigrationException) {
            assertEquals(MigrationErrorCode.SECURE_STORE_DECRYPT_FAILED, e.code)
            assertFalse(e.message.orEmpty().contains(secretPayload))
            assertFalse(e.message.orEmpty().contains(rawCipherJson))
        }
        // Entry must remain untouched on disk!
        assertEquals(rawCipherJson, prefs.getString(prefKey, null))

        // 2. Missing key in AndroidKeyStore must also fail closed, not return Absent
        val missingKeyReader = ExpoSecureStoreReader(prefs = prefs, keyStore = MapKeyStoreLookup())
        try {
            missingKeyReader.readItem("t3code.connection-catalog.v1")
            fail("Expected MigrationException on missing key")
        } catch (e: MigrationException) {
            assertEquals(MigrationErrorCode.SECURE_STORE_KEY_MISSING, e.code)
        }
        assertEquals(rawCipherJson, prefs.getString(prefKey, null))

        // 3. Tag length < 96 rejected
        prefs.edit().putString(
            "key_v1-short-tag",
            JSONObject()
                .put("ct", Base64.encodeToString(ByteArray(32), Base64.NO_WRAP))
                .put("iv", Base64.encodeToString(ByteArray(12), Base64.NO_WRAP))
                .put("tlen", 64)
                .put("scheme", "aes")
                .put("usesKeystoreSuffix", true)
                .toString(),
        ).commit()
        try {
            wrongKeyReader.readItem("short-tag")
            fail("Expected MigrationException on short GCM tag")
        } catch (e: MigrationException) {
            assertEquals(MigrationErrorCode.SECURE_STORE_CORRUPT, e.code)
        }
    }

    private fun generateSelfSignedStubCert(pair: java.security.KeyPair): java.security.cert.Certificate {
        return object : java.security.cert.Certificate("X.509") {
            override fun getEncoded(): ByteArray = ByteArray(0)
            override fun verify(key: java.security.PublicKey?) = Unit
            override fun verify(key: java.security.PublicKey?, sigProvider: String?) = Unit
            override fun toString(): String = "StubCert"
            override fun getPublicKey(): java.security.PublicKey = pair.public
        }
    }
}

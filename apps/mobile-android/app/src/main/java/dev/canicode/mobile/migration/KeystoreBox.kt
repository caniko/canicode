package dev.canicode.mobile.migration

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.nio.ByteBuffer
import java.security.KeyStore
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Envelope encryption backed by app-private AndroidKeyStore AES-256-GCM keys.
 * Envelope format: [version:1][ivLen:1][iv:ivLen][ciphertext+tag].
 */
interface SecretBox {
    fun seal(alias: String, plaintext: ByteArray, aad: ByteArray): ByteArray
    fun open(alias: String, blob: ByteArray, aad: ByteArray): ByteArray
}

class AndroidKeystoreSecretBox(
    private val keyStoreProvider: String = ANDROID_KEYSTORE,
) : SecretBox {

    override fun seal(alias: String, plaintext: ByteArray, aad: ByteArray): ByteArray {
        val key = getOrCreateKey(alias)
        val cipher = Cipher.getInstance(AES_GCM_TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, key)
        if (aad.isNotEmpty()) {
            cipher.updateAAD(aad)
        }
        val iv = cipher.iv
        require(iv.size == GCM_IV_BYTES) { "Unexpected GCM IV length" }
        val ciphertext = cipher.doFinal(plaintext)
        return ByteBuffer.allocate(2 + iv.size + ciphertext.size)
            .put(ENVELOPE_VERSION)
            .put(iv.size.toByte())
            .put(iv)
            .put(ciphertext)
            .array()
    }

    override fun open(alias: String, blob: ByteArray, aad: ByteArray): ByteArray {
        if (blob.size < 2 + GCM_IV_BYTES + GCM_TAG_BYTES) {
            throw MigrationException(MigrationErrorCode.SECRET_BOX_OPEN_FAILED, "Truncated sealed blob")
        }
        if (blob[0] != ENVELOPE_VERSION) {
            throw MigrationException(MigrationErrorCode.SECRET_BOX_OPEN_FAILED, "Unsupported sealed envelope version")
        }
        val ivLen = blob[1].toInt() and 0xFF
        if (ivLen != GCM_IV_BYTES || blob.size < 2 + ivLen + GCM_TAG_BYTES) {
            throw MigrationException(MigrationErrorCode.SECRET_BOX_OPEN_FAILED, "Invalid sealed IV length")
        }
        val iv = blob.copyOfRange(2, 2 + ivLen)
        val ciphertext = blob.copyOfRange(2 + ivLen, blob.size)
        val key = getExistingKey(alias)
            ?: throw MigrationException(MigrationErrorCode.SECRET_BOX_OPEN_FAILED, "Missing app keystore wrapping key")
        val cipher = Cipher.getInstance(AES_GCM_TRANSFORMATION)
        cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(GCM_TAG_BITS, iv))
        if (aad.isNotEmpty()) {
            cipher.updateAAD(aad)
        }
        return cipher.doFinal(ciphertext)
    }

    private fun loadKeyStore(): KeyStore = KeyStore.getInstance(keyStoreProvider).apply { load(null) }

    private fun getExistingKey(alias: String): SecretKey? {
        val ks = loadKeyStore()
        if (!ks.containsAlias(alias)) return null
        val entry = ks.getEntry(alias, null) as? KeyStore.SecretKeyEntry ?: return null
        return entry.secretKey
    }

    private fun getOrCreateKey(alias: String): SecretKey {
        getExistingKey(alias)?.let { return it }
        val spec = KeyGenParameterSpec.Builder(
            alias,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
        )
            .setKeySize(256)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setRandomizedEncryptionRequired(true)
            .setUserAuthenticationRequired(false)
            .build()
        val keyGen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, keyStoreProvider)
        keyGen.init(spec)
        return keyGen.generateKey()
    }

    companion object {
        const val ANDROID_KEYSTORE = "AndroidKeyStore"
        const val ALIAS_DPOP_JWK = "dev.canicode.mobile.keystore.dpop.v1"
        const val ALIAS_CATALOG_SECRET = "dev.canicode.mobile.keystore.catalog.v1"
        private const val AES_GCM_TRANSFORMATION = "AES/GCM/NoPadding"
        private const val ENVELOPE_VERSION: Byte = 1
        private const val GCM_IV_BYTES = 12
        private const val GCM_TAG_BITS = 128
        private const val GCM_TAG_BYTES = 16
    }
}

/**
 * In-memory AES-256-GCM SecretBox for JVM/Robolectric unit tests where AndroidKeyStore is absent.
 */
class InMemorySecretBox : SecretBox {
    private val keys = mutableMapOf<String, SecretKey>()
    private val random = SecureRandom()

    override fun seal(alias: String, plaintext: ByteArray, aad: ByteArray): ByteArray {
        val key = keys.getOrPut(alias) {
            KeyGenerator.getInstance("AES").apply { init(256, random) }.generateKey()
        }
        val iv = ByteArray(12).also(random::nextBytes)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key, GCMParameterSpec(128, iv))
        if (aad.isNotEmpty()) cipher.updateAAD(aad)
        val ciphertext = cipher.doFinal(plaintext)
        return ByteBuffer.allocate(2 + iv.size + ciphertext.size)
            .put(1.toByte())
            .put(iv.size.toByte())
            .put(iv)
            .put(ciphertext)
            .array()
    }

    override fun open(alias: String, blob: ByteArray, aad: ByteArray): ByteArray {
        if (blob.size < 30 || blob[0] != 1.toByte()) {
            throw MigrationException(MigrationErrorCode.SECRET_BOX_OPEN_FAILED, "Invalid sealed blob")
        }
        val ivLen = blob[1].toInt() and 0xFF
        val iv = blob.copyOfRange(2, 2 + ivLen)
        val ciphertext = blob.copyOfRange(2 + ivLen, blob.size)
        val key = keys[alias]
            ?: throw MigrationException(MigrationErrorCode.SECRET_BOX_OPEN_FAILED, "Missing key for alias")
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, iv))
        if (aad.isNotEmpty()) cipher.updateAAD(aad)
        return cipher.doFinal(ciphertext)
    }
}

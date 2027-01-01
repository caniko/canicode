package dev.canicode.mobile.migration

import android.content.Context
import android.content.SharedPreferences
import android.util.Base64
import org.json.JSONException
import org.json.JSONObject
import java.nio.charset.StandardCharsets
import java.security.GeneralSecurityException
import java.security.KeyStore
import java.security.NoSuchAlgorithmException
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

interface ExpoKeyStoreLookup {
    fun getSecretKeyEntry(alias: String): KeyStore.SecretKeyEntry?
    fun getPrivateKeyEntry(alias: String): KeyStore.PrivateKeyEntry?
}

class AndroidExpoKeyStoreLookup(
    private val provider: String = "AndroidKeyStore",
) : ExpoKeyStoreLookup {
    private val keyStore: KeyStore by lazy {
        KeyStore.getInstance(provider).apply { load(null) }
    }

    override fun getSecretKeyEntry(alias: String): KeyStore.SecretKeyEntry? {
        if (!keyStore.containsAlias(alias)) return null
        val entry = keyStore.getEntry(alias, null)
        return entry as? KeyStore.SecretKeyEntry
            ?: throw MigrationException(
                MigrationErrorCode.SECURE_STORE_DECRYPT_FAILED,
                "Keystore entry type mismatch for AES alias",
            )
    }

    override fun getPrivateKeyEntry(alias: String): KeyStore.PrivateKeyEntry? {
        if (!keyStore.containsAlias(alias)) return null
        val entry = keyStore.getEntry(alias, null)
        return entry as? KeyStore.PrivateKeyEntry
            ?: throw MigrationException(
                MigrationErrorCode.SECURE_STORE_DECRYPT_FAILED,
                "Keystore entry type mismatch for hybrid alias",
            )
    }
}

sealed interface SecureStoreReadResult {
    data object Absent : SecureStoreReadResult
    data class Present(
        val value: String,
        val scheme: String,
        val usedPrefixedKey: Boolean,
        val usedKeystoreSuffix: Boolean,
    ) : SecureStoreReadResult
}

/**
 * Read-only, fail-closed reader for expo-secure-store 58.0.3 Android SharedPreferences entries.
 *
 * Lookup order matches SecureStoreModule.kt:
 * 1. `key_v1-<key>`
 * 2. `<key>`
 *
 * Keystore alias rules match AESEncryptor.kt and HybridAESEncryptor.kt:
 * - Legacy (`usesKeystoreSuffix == false`):
 *   - `aes`: `AES/GCM/NoPadding:<keystoreAlias>`
 *   - `hybrid`: `RSA/None/PKCS1Padding:<keystoreAlias>`
 * - Extended (`usesKeystoreSuffix == true`):
 *   - `<baseAlias>:keystoreAuthenticated` when `requireAuthentication == true`
 *   - `<baseAlias>:keystoreUnauthenticated` when `requireAuthentication == false`
 *
 * Unlike expo-secure-store, this reader NEVER deletes entries or returns Absent on decrypt failure.
 */
class ExpoSecureStoreReader(
    private val prefs: SharedPreferences,
    private val keyStore: ExpoKeyStoreLookup,
    private val defaultKeychainService: String = DEFAULT_KEYSTORE_ALIAS,
) {
    constructor(context: Context) : this(
        prefs = context.getSharedPreferences(SHARED_PREFERENCES_NAME, Context.MODE_PRIVATE),
        keyStore = AndroidExpoKeyStoreLookup(),
    )

    fun hasAnyKnownKey(keys: Iterable<String>): Boolean =
        keys.any { key ->
            val prefixed = "$defaultKeychainService-$key"
            prefs.contains(prefixed) || prefs.contains(key)
        }

    fun readItem(logicalKey: String): SecureStoreReadResult {
        val prefixedKey = "$defaultKeychainService-$logicalKey"
        val prefixedRaw = if (prefs.contains(prefixedKey)) readRawString(prefixedKey, logicalKey) else null
        val (rawValue, usedPrefixed) = when {
            prefixedRaw != null -> prefixedRaw to true
            prefs.contains(logicalKey) -> readRawString(logicalKey, logicalKey) to false
            else -> return SecureStoreReadResult.Absent
        }

        if (rawValue == null) return SecureStoreReadResult.Absent

        val json = try {
            JSONObject(rawValue)
        } catch (_: JSONException) {
            throw MigrationException(
                MigrationErrorCode.SECURE_STORE_CORRUPT,
                "Malformed SecureStore JSON envelope for $logicalKey",
            )
        }

        val scheme = json.optString(SCHEME_PROPERTY, "").trim()
        if (scheme.isEmpty()) {
            throw MigrationException(
                MigrationErrorCode.SECURE_STORE_CORRUPT,
                "Missing SecureStore scheme for $logicalKey",
            )
        }
        val keychainService = json.optString(KEYSTORE_ALIAS_PROPERTY, "").ifBlank { defaultKeychainService }
        val requireAuth = json.optBoolean(REQUIRE_AUTHENTICATION_PROPERTY, false)
        val usesSuffix = json.optBoolean(USES_KEYSTORE_SUFFIX_PROPERTY, false)

        val plaintext = try {
            when (scheme) {
                SCHEME_AES -> decryptAesEntry(logicalKey, json, keychainService, requireAuth, usesSuffix)
                SCHEME_HYBRID -> decryptHybridEntry(logicalKey, json, keychainService, requireAuth, usesSuffix)
                else -> throw MigrationException(
                    MigrationErrorCode.SECURE_STORE_CORRUPT,
                    "Unsupported SecureStore scheme for $logicalKey",
                )
            }
        } catch (e: MigrationException) {
            throw e
        } catch (_: GeneralSecurityException) {
            throw MigrationException(
                MigrationErrorCode.SECURE_STORE_DECRYPT_FAILED,
                "Failed to decrypt SecureStore key $logicalKey (scheme=$scheme)",
            )
        } catch (_: IllegalArgumentException) {
            throw MigrationException(
                MigrationErrorCode.SECURE_STORE_CORRUPT,
                "Invalid base64 or cipher parameter in SecureStore key $logicalKey",
            )
        } catch (_: JSONException) {
            throw MigrationException(
                MigrationErrorCode.SECURE_STORE_CORRUPT,
                "Missing encrypted field in SecureStore key $logicalKey",
            )
        }

        return SecureStoreReadResult.Present(
            value = plaintext,
            scheme = scheme,
            usedPrefixedKey = usedPrefixed,
            usedKeystoreSuffix = usesSuffix,
        )
    }

    private fun readRawString(prefKey: String, logicalKey: String): String? {
        val raw = prefs.all[prefKey] ?: return null
        return raw as? String ?: throw MigrationException(
            MigrationErrorCode.SECURE_STORE_CORRUPT,
            "Unexpected non-string preference type for $logicalKey",
        )
    }

    private fun decryptAesEntry(
        logicalKey: String,
        json: JSONObject,
        keychainService: String,
        requireAuth: Boolean,
        usesSuffix: Boolean,
    ): String {
        val alias = resolveKeyStoreAlias(AES_CIPHER, keychainService, requireAuth, usesSuffix)
        val entry = keyStore.getSecretKeyEntry(alias)
            ?: throw MigrationException(
                MigrationErrorCode.SECURE_STORE_KEY_MISSING,
                "Missing AndroidKeyStore AES key for $logicalKey",
            )
        return decryptAesGcm(logicalKey, json, entry.secretKey)
    }

    private fun decryptHybridEntry(
        logicalKey: String,
        json: JSONObject,
        keychainService: String,
        requireAuth: Boolean,
        usesSuffix: Boolean,
    ): String {
        val alias = resolveKeyStoreAlias(RSA_CIPHER, keychainService, requireAuth, usesSuffix)
        val entry = keyStore.getPrivateKeyEntry(alias)
            ?: throw MigrationException(
                MigrationErrorCode.SECURE_STORE_KEY_MISSING,
                "Missing AndroidKeyStore hybrid key for $logicalKey",
            )
        val eskString = json.getString(ENCRYPTED_SECRET_KEY_PROPERTY)
        val eskBytes = Base64.decode(eskString, Base64.DEFAULT)
        val rsaCipher = try {
            Cipher.getInstance(RSA_CIPHER)
        } catch (_: NoSuchAlgorithmException) {
            // Standard desktop JDKs expose RSA PKCS1 padding as RSA/ECB/PKCS1Padding;
            // AndroidKeyStore / Conscrypt uses RSA/None/PKCS1Padding above.
            Cipher.getInstance(RSA_CIPHER_JVM_FALLBACK)
        }
        rsaCipher.init(Cipher.DECRYPT_MODE, entry.privateKey)
        val secretKeyBytes = rsaCipher.doFinal(eskBytes)
        try {
            if (secretKeyBytes.size !in setOf(16, 24, 32)) {
                throw MigrationException(
                    MigrationErrorCode.SECURE_STORE_DECRYPT_FAILED,
                    "Unwrapped hybrid AES key has invalid length for $logicalKey",
                )
            }
            val secretKey = SecretKeySpec(secretKeyBytes, "AES")
            return decryptAesGcm(logicalKey, json, secretKey)
        } finally {
            secretKeyBytes.fill(0)
        }
    }

    private fun decryptAesGcm(
        logicalKey: String,
        json: JSONObject,
        secretKey: javax.crypto.SecretKey,
    ): String {
        val ctString = json.getString(CIPHERTEXT_PROPERTY)
        val ivString = json.getString(IV_PROPERTY)
        val tlen = json.getInt(GCM_AUTHENTICATION_TAG_LENGTH_PROPERTY)
        if (tlen !in VALID_GCM_TAG_LENGTHS) {
            throw MigrationException(
                MigrationErrorCode.SECURE_STORE_CORRUPT,
                "Invalid GCM tag length for $logicalKey",
            )
        }
        val ctBytes = Base64.decode(ctString, Base64.DEFAULT)
        val ivBytes = Base64.decode(ivString, Base64.DEFAULT)
        if (ivBytes.isEmpty() || ctBytes.size < tlen / 8) {
            throw MigrationException(
                MigrationErrorCode.SECURE_STORE_CORRUPT,
                "Invalid GCM payload lengths for $logicalKey",
            )
        }
        val cipher = Cipher.getInstance(AES_CIPHER)
        cipher.init(Cipher.DECRYPT_MODE, secretKey, GCMParameterSpec(tlen, ivBytes))
        val plaintextBytes = cipher.doFinal(ctBytes)
        return try {
            String(plaintextBytes, StandardCharsets.UTF_8)
        } finally {
            plaintextBytes.fill(0)
        }
    }

    companion object {
        const val SHARED_PREFERENCES_NAME = "SecureStore"
        const val DEFAULT_KEYSTORE_ALIAS = "key_v1"
        const val AUTHENTICATED_KEYSTORE_SUFFIX = "keystoreAuthenticated"
        const val UNAUTHENTICATED_KEYSTORE_SUFFIX = "keystoreUnauthenticated"
        const val SCHEME_AES = "aes"
        const val SCHEME_HYBRID = "hybrid"
        const val AES_CIPHER = "AES/GCM/NoPadding"
        const val RSA_CIPHER = "RSA/None/PKCS1Padding"
        private const val RSA_CIPHER_JVM_FALLBACK = "RSA/ECB/PKCS1Padding"

        private const val SCHEME_PROPERTY = "scheme"
        private const val KEYSTORE_ALIAS_PROPERTY = "keystoreAlias"
        private const val USES_KEYSTORE_SUFFIX_PROPERTY = "usesKeystoreSuffix"
        private const val REQUIRE_AUTHENTICATION_PROPERTY = "requireAuthentication"
        private const val CIPHERTEXT_PROPERTY = "ct"
        private const val IV_PROPERTY = "iv"
        private const val GCM_AUTHENTICATION_TAG_LENGTH_PROPERTY = "tlen"
        private const val ENCRYPTED_SECRET_KEY_PROPERTY = "esk"
        private val VALID_GCM_TAG_LENGTHS = setOf(96, 104, 112, 120, 128)

        fun resolveKeyStoreAlias(
            cipherPrefix: String,
            keychainService: String,
            requireAuthentication: Boolean,
            usesKeystoreSuffix: Boolean,
        ): String {
            val base = "$cipherPrefix:$keychainService"
            if (!usesKeystoreSuffix) return base
            val suffix = if (requireAuthentication) {
                AUTHENTICATED_KEYSTORE_SUFFIX
            } else {
                UNAUTHENTICATED_KEYSTORE_SUFFIX
            }
            return "$base:$suffix"
        }
    }
}

package dev.canicode.mobile

import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.work.WorkInfo
import androidx.work.WorkManager
import dev.canicode.androidshare.AndroidShareService
import dev.canicode.androidshare.EligibilityDecision
import dev.canicode.androidshare.ShareEvent
import dev.canicode.androidshare.ShareGrantSnapshot
import dev.canicode.androidshare.ShareNetworkMonitor
import dev.canicode.androidshare.SharePolicy
import dev.canicode.androidshare.ShareQuery
import dev.canicode.androidshare.ShareRecoveryStore
import dev.canicode.androidshare.WorkManagerShareRecoveryScheduler
import dev.canicode.mobile.migration.AndroidExpoKeyStoreLookup
import dev.canicode.mobile.migration.AndroidKeystoreSecretBox
import dev.canicode.mobile.migration.DpopKeyMaterial
import dev.canicode.mobile.migration.ExpoSecureStoreReader
import dev.canicode.mobile.migration.SecureStoreReadResult
import okhttp3.Request
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.math.BigInteger
import java.nio.charset.StandardCharsets
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.SecureRandom
import java.security.interfaces.ECPrivateKey
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.spec.GCMParameterSpec

@RunWith(AndroidJUnit4::class)
class Android15ShareAndKeystoreInstrumentedTest {

    private val context: Context
        get() = InstrumentationRegistry.getInstrumentation().targetContext

    @Test
    fun realAndroidKeyStoreAesHybridAndDpopRewrapRoundTrip() {
        val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        val aesAlias = "AES/GCM/NoPadding:key_v1_inst:keystoreUnauthenticated"
        val hybridAlias = "RSA/None/PKCS1Padding:key_v1_inst:keystoreUnauthenticated"
        if (ks.containsAlias(aesAlias)) ks.deleteEntry(aesAlias)
        if (ks.containsAlias(hybridAlias)) ks.deleteEntry(hybridAlias)

        try {
            // 1. Provision a real AndroidKeyStore AES-256-GCM key matching Expo's alias rule
            val aesGen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
            aesGen.init(
                KeyGenParameterSpec.Builder(
                    aesAlias,
                    KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
                )
                    .setKeySize(256)
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .build(),
            )
            val aesKey = aesGen.generateKey()
            val aesCipher = Cipher.getInstance("AES/GCM/NoPadding")
            aesCipher.init(Cipher.ENCRYPT_MODE, aesKey)
            val aesSpec = aesCipher.parameters.getParameterSpec(GCMParameterSpec::class.java)
            val aesCt = aesCipher.doFinal("real-keystore-aes-ok".toByteArray(StandardCharsets.UTF_8))

            // 2. Provision a real AndroidKeyStore RSA key matching Expo's HybridAESEncryptor alias rule
            val rsaGen = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_RSA, "AndroidKeyStore")
            rsaGen.initialize(
                KeyGenParameterSpec.Builder(
                    hybridAlias,
                    KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
                )
                    .setKeySize(2048)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_RSA_PKCS1)
                    .build(),
            )
            val rsaPair = rsaGen.generateKeyPair()
            val ephAes = KeyGenerator.getInstance("AES").apply { init(256, SecureRandom()) }.generateKey()
            val iv = ByteArray(12).also { SecureRandom().nextBytes(it) }
            val ephCipher = Cipher.getInstance("AES/GCM/NoPadding")
            ephCipher.init(Cipher.ENCRYPT_MODE, ephAes, GCMParameterSpec(128, iv))
            val hybCt = ephCipher.doFinal("real-keystore-hybrid-ok".toByteArray(StandardCharsets.UTF_8))
            val rsaWrap = Cipher.getInstance("RSA/ECB/PKCS1Padding")
            rsaWrap.init(Cipher.ENCRYPT_MODE, rsaPair.public)
            val esk = rsaWrap.doFinal(ephAes.encoded)

            val prefs = context.getSharedPreferences("SecureStore_inst_test", Context.MODE_PRIVATE)
            prefs.edit()
                .clear()
                .putString(
                    "key_v1_inst-aes.item",
                    JSONObject()
                        .put("ct", Base64.encodeToString(aesCt, Base64.NO_WRAP))
                        .put("iv", Base64.encodeToString(aesSpec.iv, Base64.NO_WRAP))
                        .put("tlen", aesSpec.tLen)
                        .put("scheme", "aes")
                        .put("keystoreAlias", "key_v1_inst")
                        .put("usesKeystoreSuffix", true)
                        .put("requireAuthentication", false)
                        .toString(),
                )
                .putString(
                    "key_v1_inst-hybrid.item",
                    JSONObject()
                        .put("ct", Base64.encodeToString(hybCt, Base64.NO_WRAP))
                        .put("iv", Base64.encodeToString(iv, Base64.NO_WRAP))
                        .put("tlen", 128)
                        .put("esk", Base64.encodeToString(esk, Base64.NO_WRAP))
                        .put("scheme", "hybrid")
                        .put("keystoreAlias", "key_v1_inst")
                        .put("usesKeystoreSuffix", true)
                        .put("requireAuthentication", false)
                        .toString(),
                )
                .commit()

            val reader = ExpoSecureStoreReader(prefs, AndroidExpoKeyStoreLookup(), defaultKeychainService = "key_v1_inst")
            val aesRes = reader.readItem("aes.item") as SecureStoreReadResult.Present
            assertEquals("real-keystore-aes-ok", aesRes.value)

            val hybRes = reader.readItem("hybrid.item") as SecureStoreReadResult.Present
            assertEquals("real-keystore-hybrid-ok", hybRes.value)

            // 3. Verify real AndroidKeystoreSecretBox DPoP EC P-256 JWK rewrap round-trip
            val ecGen = KeyPairGenerator.getInstance("EC").apply { initialize(ECGenParameterSpec("secp256r1")) }
            val kp = ecGen.generateKeyPair()
            val pub = kp.public as ECPublicKey
            val priv = kp.private as ECPrivateKey
            val flags = Base64.URL_SAFE or Base64.NO_PADDING or Base64.NO_WRAP
            fun pad32(v: BigInteger): ByteArray {
                val b = v.toByteArray()
                return when {
                    b.size == 32 -> b
                    b.size > 32 -> b.copyOfRange(b.size - 32, b.size)
                    else -> ByteArray(32 - b.size) + b
                }
            }
            val jwkJson = JSONObject()
                .put("kty", "EC")
                .put("crv", "P-256")
                .put("x", Base64.encodeToString(pad32(pub.w.affineX), flags))
                .put("y", Base64.encodeToString(pad32(pub.w.affineY), flags))
                .put("d", Base64.encodeToString(pad32(priv.s), flags))
                .toString()

            val box = AndroidKeystoreSecretBox()
            val validated = DpopKeyMaterial.parseAndValidate(jwkJson)
            val wrapped = validated.sealForGeneration(box, 99L)
            val verified = DpopKeyMaterial.verifyRewrappedKey(box, 99L, validated.thumbprint, wrapped)
            assertEquals(validated.thumbprint, verified.thumbprint)
        } finally {
            if (ks.containsAlias(aesAlias)) ks.deleteEntry(aesAlias)
            if (ks.containsAlias(hybridAlias)) ks.deleteEntry(hybridAlias)
        }
    }

    /**
     * Exercises REAL Android 15 OS `data_sync_fgs_timeout_duration` firing `AndroidShareService.onTimeout`
     * when `device_config put activity_manager data_sync_fgs_timeout_duration 5000` is set by the runner,
     * followed by real WorkManager `ShareRecoveryWorker` execution.
     */
    @Test
    fun realAndroid15DataSyncFgsOnTimeoutStopsCleanlyAndRunsWorkManagerRecovery() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.VANILLA_ICE_CREAM) return

        val instr = InstrumentationRegistry.getInstrumentation()
        instr.uiAutomation.grantRuntimePermission(context.packageName, android.Manifest.permission.POST_NOTIFICATIONS)
        AndroidShareService.createChannel(context)
        ShareRecoveryStore.clear(context)

        val cm = context.getSystemService(ConnectivityManager::class.java)
        val activeNet = cm.activeNetwork
        assertNotNull("Emulator must have an active network for FGS timeout test", activeNet)

        val monitor = ShareNetworkMonitor(context.applicationContext)
        val events = CopyOnWriteArrayList<ShareEvent>()
        val timeoutLatch = CountDownLatch(1)
        val policy = SharePolicy("10.42.7.3", "10.42.7.1", "https://server.vpn.example.org")
        val query = ShareQuery(
            policy = policy,
            pairedOrigin = policy.origin,
            grant = ShareGrantSnapshot(true, System.currentTimeMillis() + 300_000L),
        )

        val noOpWsFactory = WebSocket.Factory { req, _ ->
            object : WebSocket {
                override fun request(): Request = req
                override fun queueSize(): Long = 0L
                override fun send(text: String): Boolean = false
                override fun send(bytes: ByteString): Boolean = false
                override fun close(code: Int, reason: String?): Boolean = true
                override fun cancel() = Unit
            }
        }

        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            // Wait briefly for window focus
            Thread.sleep(500)
            scenario.onActivity { activity ->
                val startResult = AndroidShareService.start(
                    activity = activity,
                    monitor = monitor,
                    query = query,
                    serverWsUrl = "wss://server.vpn.example.org/api/android-share",
                    authToken = "fgs-timeout-test-ticket",
                    client = { _, _ -> noOpWsFactory },
                    evaluate = { EligibilityDecision.Eligible(activeNet!!.networkHandle, activeNet.networkHandle) },
                    defaultNetworkProvider = { activeNet },
                ) { ev ->
                    events.add(ev)
                    if (ev["reason"] == AndroidShareService.REASON_FGS_TIMEOUT) {
                        timeoutLatch.countDown()
                    }
                }
                assertEquals("pairing", startResult["lifecycleState"])
            }
            // Allow startForeground to attach, then move Activity to background so Android 15
            // starts the dataSync FGS time-limit countdown (TOP state pauses dataSync limits).
            Thread.sleep(600)
            scenario.onActivity { activity -> activity.moveTaskToBack(true) }

            // Wait up to 20s for the REAL Android 15 OS ActivityManager to invoke Service.onTimeout!
            val timedOut = timeoutLatch.await(20, TimeUnit.SECONDS)
            assertTrue("Expected real Android 15 OS onTimeout(dataSync) callback; events=$events", timedOut)

            val last = events.last()
            assertEquals("not_sharing", last["lifecycleState"])
            assertEquals(AndroidShareService.REASON_FGS_TIMEOUT, last["reason"])
            assertEquals(true, last["recoveryScheduled"])

            // Wait for WorkManager ShareRecoveryWorker to complete on real Android 15
            val wm = WorkManager.getInstance(context)
            var state: WorkInfo.State? = null
            val deadline = System.currentTimeMillis() + 15_000L
            while (System.currentTimeMillis() < deadline) {
                val infos = wm.getWorkInfosForUniqueWork(WorkManagerShareRecoveryScheduler.UNIQUE_WORK_NAME).get()
                state = infos.firstOrNull()?.state
                if (state == WorkInfo.State.SUCCEEDED) break
                Thread.sleep(200)
            }
            assertEquals("Expected ShareRecoveryWorker to succeed", WorkInfo.State.SUCCEEDED, state)

            val rec = ShareRecoveryStore.read(context)
            assertNotNull(rec)
            assertEquals(AndroidShareService.REASON_FGS_TIMEOUT, rec!!.reason)
            assertEquals(ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC, rec.fgsType)
            assertNotNull("Expected ShareRecoveryWorker to stamp reconciledAtEpochMs", rec.reconciledAtEpochMs)
        }
        AndroidShareService.detach(monitor)
    }

    /**
     * Exercises real Android 15 Doze (`dumpsys deviceidle force-idle`) tearing down an active
     * `AndroidShareService` session and reconciling via WorkManager once Doze exits.
     */
    @Test
    fun realAndroid15DozeModeTearsDownActiveSharingAndRunsRecovery() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.VANILLA_ICE_CREAM) return
        val instr = InstrumentationRegistry.getInstrumentation()
        instr.uiAutomation.grantRuntimePermission(context.packageName, android.Manifest.permission.POST_NOTIFICATIONS)
        AndroidShareService.createChannel(context)
        ShareRecoveryStore.clear(context)

        val cm = context.getSystemService(ConnectivityManager::class.java)
        val activeNet = cm.activeNetwork
        assertNotNull(activeNet)

        val monitor = ShareNetworkMonitor(context.applicationContext)
        monitor.start()
        val events = CopyOnWriteArrayList<ShareEvent>()
        val dozeLatch = CountDownLatch(1)
        val policy = SharePolicy("10.42.7.3", "10.42.7.1", "https://server.vpn.example.org")
        val query = ShareQuery(
            policy = policy,
            pairedOrigin = policy.origin,
            grant = ShareGrantSnapshot(true, System.currentTimeMillis() + 300_000L),
        )
        val noOpWsFactory = WebSocket.Factory { req, _ ->
            object : WebSocket {
                override fun request(): Request = req
                override fun queueSize(): Long = 0L
                override fun send(text: String): Boolean = false
                override fun send(bytes: ByteString): Boolean = false
                override fun close(code: Int, reason: String?): Boolean = true
                override fun cancel() = Unit
            }
        }

        try {
            ActivityScenario.launch(MainActivity::class.java).use { scenario ->
                Thread.sleep(500)
                scenario.onActivity { activity ->
                    val res = AndroidShareService.start(
                        activity = activity,
                        monitor = monitor,
                        query = query,
                        serverWsUrl = "wss://server.vpn.example.org/api/android-share",
                        authToken = "doze-test-ticket",
                        client = { _, _ -> noOpWsFactory },
                        evaluate = {
                            if (monitor.isDeviceIdleMode) {
                                EligibilityDecision.Blocked(listOf(dev.canicode.androidshare.EligibilityBlocker.PHONE_LOCKED))
                            } else {
                                EligibilityDecision.Eligible(activeNet!!.networkHandle, activeNet.networkHandle)
                            }
                        },
                        defaultNetworkProvider = { activeNet },
                    ) { ev ->
                        events.add(ev)
                        if (ev["reason"] == AndroidShareService.REASON_DOZE_INTERRUPTED) {
                            dozeLatch.countDown()
                        }
                    }
                    assertEquals("pairing", res["lifecycleState"])
                }
                Thread.sleep(600)
                instr.uiAutomation.executeShellCommand("dumpsys deviceidle enable").close()
                instr.uiAutomation.executeShellCommand("dumpsys battery unplug").close()
                instr.uiAutomation.executeShellCommand("dumpsys deviceidle force-idle").close()

                val stoppedByDoze = dozeLatch.await(10, TimeUnit.SECONDS)
                assertTrue("Expected Doze interruption; events=$events", stoppedByDoze)
                assertEquals(true, events.last()["recoveryScheduled"])
            }
        } finally {
            instr.uiAutomation.executeShellCommand("dumpsys deviceidle unforce").close()
            instr.uiAutomation.executeShellCommand("dumpsys battery reset").close()
            AndroidShareService.detach(monitor)
        }

        val wm = WorkManager.getInstance(context)
        var state: WorkInfo.State? = null
        val deadline = System.currentTimeMillis() + 15_000L
        while (System.currentTimeMillis() < deadline) {
            val infos = wm.getWorkInfosForUniqueWork(WorkManagerShareRecoveryScheduler.UNIQUE_WORK_NAME).get()
            state = infos.firstOrNull()?.state
            if (state == WorkInfo.State.SUCCEEDED) break
            Thread.sleep(200)
        }
        assertEquals(WorkInfo.State.SUCCEEDED, state)
        val rec = ShareRecoveryStore.read(context)
        assertNotNull(rec)
        assertEquals(AndroidShareService.REASON_DOZE_INTERRUPTED, rec!!.reason)
        assertNotNull(rec.reconciledAtEpochMs)
    }
}

package dev.canicode.mobile.qr

import android.Manifest
import android.content.pm.PackageManager
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.Preview
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.LocalLifecycleOwner
import uniffi.canicode_mobile_ffi.MobileException
import uniffi.canicode_mobile_ffi.PairingTarget
import uniffi.canicode_mobile_ffi.parsePairingUri
import java.util.concurrent.Executors

/**
 * CameraX -> Rust `rxing` QR pairing screen with manual `canicode://pair?...` fallback.
 * Zero Google Play Services / MLKit dependencies.
 */
@Composable
fun QrPairingScreen(
    initialPairingUri: String?,
    statusMessage: String?,
    pairingInFlight: Boolean,
    onSubmitTarget: (PairingTarget) -> Unit,
    onClose: () -> Unit,
) {
    val context = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current
    var cameraGranted by remember {
        mutableStateOf(
            ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) ==
                PackageManager.PERMISSION_GRANTED,
        )
    }
    var manualUri by remember(initialPairingUri) { mutableStateOf(initialPairingUri.orEmpty()) }
    var parseError by remember { mutableStateOf<String?>(null) }

    val cameraPermissionLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { granted ->
        cameraGranted = granted
    }

    val analyzerExecutor = remember { Executors.newSingleThreadExecutor() }
    val analyzer = remember {
        QrFrameAnalyzer(
            onPairingTarget = { target ->
                ContextCompat.getMainExecutor(context).execute {
                    parseError = null
                    onSubmitTarget(target)
                }
            },
            onInvalidQr = {
                ContextCompat.getMainExecutor(context).execute {
                    parseError = "QR code is not a valid Canicode pairing link."
                }
            },
        )
    }

    DisposableEffect(Unit) {
        onDispose { analyzerExecutor.shutdown() }
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text("Pair Environment (QR)", style = MaterialTheme.typography.titleLarge)
            OutlinedButton(onClick = onClose) { Text("Back") }
        }

        if (cameraGranted) {
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(280.dp),
            ) {
                AndroidView(
                    modifier = Modifier.fillMaxSize(),
                    factory = { ctx ->
                        val previewView = PreviewView(ctx)
                        val providerFuture = ProcessCameraProvider.getInstance(ctx)
                        providerFuture.addListener(
                            {
                                val provider = providerFuture.get()
                                val preview = Preview.Builder().build().also {
                                    it.surfaceProvider = previewView.surfaceProvider
                                }
                                val analysis = ImageAnalysis.Builder()
                                    .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
                                    .build()
                                    .also { it.setAnalyzer(analyzerExecutor, analyzer) }
                                runCatching {
                                    provider.unbindAll()
                                    provider.bindToLifecycle(
                                        lifecycleOwner,
                                        CameraSelector.DEFAULT_BACK_CAMERA,
                                        preview,
                                        analysis,
                                    )
                                }
                            },
                            ContextCompat.getMainExecutor(ctx),
                        )
                        previewView
                    },
                )
            }
        } else {
            Card(modifier = Modifier.fillMaxWidth()) {
                Column(
                    modifier = Modifier.padding(16.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(
                        "Camera access enables offline QR scanning via CameraX + native rxing.",
                        style = MaterialTheme.typography.bodyMedium,
                    )
                    Button(onClick = { cameraPermissionLauncher.launch(Manifest.permission.CAMERA) }) {
                        Text("Grant Camera Permission")
                    }
                }
            }
        }

        OutlinedTextField(
            value = manualUri,
            onValueChange = {
                manualUri = it
                parseError = null
            },
            modifier = Modifier.fillMaxWidth(),
            singleLine = true,
            visualTransformation = androidx.compose.ui.text.input.PasswordVisualTransformation(),
            label = { Text("Pairing URI (canicode://pair?url=...&token=...)") },
        )

        parseError?.let {
            Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodyMedium)
        }
        statusMessage?.let {
            Text(it, style = MaterialTheme.typography.bodyMedium)
        }

        Button(
            enabled = !pairingInFlight && manualUri.isNotBlank(),
            onClick = {
                try {
                    val target = parsePairingUri(manualUri.trim())
                    parseError = null
                    onSubmitTarget(target)
                } catch (_: MobileException) {
                    parseError = "Invalid pairing URI format."
                }
            },
            modifier = Modifier.fillMaxWidth(),
        ) {
            Text(if (pairingInFlight) "Pairing…" else "Pair Environment")
        }
    }
}

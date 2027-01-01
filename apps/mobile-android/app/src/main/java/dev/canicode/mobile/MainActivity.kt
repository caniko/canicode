package dev.canicode.mobile

import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.runtime.mutableStateOf
import dev.canicode.mobile.data.CapturedIncomingShare
import dev.canicode.mobile.data.IncomingShareHandler
import dev.canicode.mobile.migration.MigrationState
import dev.canicode.mobile.ui.CanicodeApp
import dev.canicode.mobile.ui.theme.CanicodeTheme

class MainActivity : ComponentActivity() {
    private val pendingPairingUri = mutableStateOf<String?>(null)
    private val latestIncomingShare = mutableStateOf<CapturedIncomingShare?>(null)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        val app = application as CanicodeApplication
        handleIncomingIntent(intent, app)

        setContent {
            CanicodeTheme {
                CanicodeApp(
                    app = app,
                    activity = this,
                    pendingPairingUri = pendingPairingUri.value,
                    onConsumePairingUri = { pendingPairingUri.value = null },
                    latestIncomingShare = latestIncomingShare.value,
                    onConsumeIncomingShareBanner = { latestIncomingShare.value = null },
                )
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIncomingIntent(intent, application as CanicodeApplication)
    }

    private fun handleIncomingIntent(intent: Intent?, app: CanicodeApplication) {
        if (intent == null) return
        val data = intent.data
        if (intent.action == Intent.ACTION_VIEW && data != null && data.scheme == "canicode") {
            pendingPairingUri.value = data.toString()
            return
        }
        if (app.migrationState is MigrationState.Ready && IncomingShareHandler.isShareIntent(intent)) {
            latestIncomingShare.value = IncomingShareHandler.captureIntent(
                intent = intent,
                contentResolver = contentResolver,
                repository = app.repository,
            )
        }
    }
}

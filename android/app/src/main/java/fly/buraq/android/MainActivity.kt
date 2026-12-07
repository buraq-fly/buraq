// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity
import fly.buraq.android.ui.screens.BuraqRoot
import fly.buraq.android.ui.theme.BuraqTheme

class MainActivity : FragmentActivity() {
    private val incomingLink = mutableStateOf<String?>(null)

    private val notifPermLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { /* Transfer still works even if user declines notifications. */ }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        handleIntent(intent)

        val repo = (application as BuraqApp).repository
        setContent {
            val themeMode by repo.prefs.theme.collectAsState()
            BuraqTheme(themeMode = themeMode) {
                BuraqRoot(
                    repo = repo,
                    incomingLink = incomingLink.value,
                    onConsumeIncomingLink = { incomingLink.value = null },
                    onRequestNotifications = ::maybeRequestNotifications,
                )
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIntent(intent)
    }

    override fun onResume() {
        super.onResume()
        val repo = (application as BuraqApp).repository
        repo.refreshAccount()
        repo.refreshLinkCount()
    }

    private fun handleIntent(intent: Intent?) {
        if (intent == null) return
        val extraLink = intent.getStringExtra(EXTRA_RECEIVE_LINK)
        if (!extraLink.isNullOrBlank()) {
            incomingLink.value = extraLink
            return
        }
        val data = intent.data ?: return
        if (data.scheme == "https" && data.path?.startsWith("/t/") == true) {
            incomingLink.value = data.toString()
        }
    }

    private fun maybeRequestNotifications() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) !=
                PackageManager.PERMISSION_GRANTED
            ) {
                notifPermLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
            }
        }
    }

    companion object {
        const val EXTRA_RECEIVE_LINK = "fly.buraq.android.EXTRA_RECEIVE_LINK"
    }
}

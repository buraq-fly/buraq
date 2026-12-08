// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.os.Build
import android.os.Bundle
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.graphics.toArgb
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity
import fly.buraq.android.core.ThemeMode
import fly.buraq.android.platform.TransferForegroundService
import fly.buraq.android.ui.screens.BuraqRoot
import fly.buraq.android.ui.screens.RootTab
import fly.buraq.android.ui.theme.BuraqTheme
import fly.buraq.android.ui.theme.BuraqThemeTokens

class MainActivity : FragmentActivity() {
    private val incomingLink = mutableStateOf<String?>(null)
    private val requestedTab = mutableStateOf<RootTab?>(null)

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
            val systemDark = isSystemInDarkTheme()
            val dark = when (themeMode) {
                ThemeMode.SYSTEM -> systemDark
                ThemeMode.DARK -> true
                ThemeMode.LIGHT -> false
            }

            BuraqTheme(themeMode = themeMode) {
                val pageArgb = BuraqThemeTokens.colors.page.toArgb()
                SideEffect {
                    window.setBackgroundDrawable(ColorDrawable(pageArgb))
                    enableEdgeToEdge(
                        statusBarStyle = if (dark) {
                            SystemBarStyle.dark(Color.TRANSPARENT)
                        } else {
                            SystemBarStyle.light(Color.TRANSPARENT, Color.TRANSPARENT)
                        },
                        navigationBarStyle = if (dark) {
                            SystemBarStyle.dark(Color.TRANSPARENT)
                        } else {
                            SystemBarStyle.light(Color.TRANSPARENT, Color.TRANSPARENT)
                        },
                    )
                }
                BuraqRoot(
                    repo = repo,
                    incomingLink = incomingLink.value,
                    onConsumeIncomingLink = { incomingLink.value = null },
                    requestedTab = requestedTab.value,
                    onConsumeRequestedTab = { requestedTab.value = null },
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
        if (repo.bootReady.value) {
            repo.refreshAccount()
            repo.refreshLinkCount()
        }
    }

    private fun handleIntent(intent: Intent?) {
        if (intent == null) return
        val openTab = intent.getStringExtra(EXTRA_OPEN_TAB)
        if (!openTab.isNullOrBlank()) {
            requestedTab.value = when (openTab) {
                TransferForegroundService.TARGET_RECEIVE -> RootTab.RECEIVE
                TransferForegroundService.TARGET_SEND -> RootTab.SEND
                else -> RootTab.SEND
            }
            return
        }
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
        const val EXTRA_OPEN_TAB = "fly.buraq.android.EXTRA_OPEN_TAB"
    }
}

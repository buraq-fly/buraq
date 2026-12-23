// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android

import android.Manifest
import android.app.UiModeManager
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.os.Build
import android.os.Bundle
import android.window.SplashScreenView
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.graphics.toArgb
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity
import fly.buraq.android.core.ThemeMode
import fly.buraq.android.core.isReceivingLink
import fly.buraq.android.platform.TransferForegroundService
import fly.buraq.android.ui.launch.LaunchHandoff
import fly.buraq.android.ui.screens.BuraqRoot
import fly.buraq.android.ui.screens.RootTab
import fly.buraq.android.ui.theme.BuraqTheme
import fly.buraq.android.ui.theme.BuraqThemeTokens

class MainActivity : FragmentActivity() {
    private val incomingLink = mutableStateOf<String?>(null)
    private val requestedTab = mutableStateOf<RootTab?>(null)
    private val launch = LaunchHandoff()

    private val notifPermLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { /* Transfer still works even if user declines notifications. */ }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        // Rotating, or coming back from Recents, hands the same intent over again. Acting on it twice
        // would look the link up again and drop whatever is on screen.
        val fromHistory = intent?.flags?.and(Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) ?: 0
        if (savedInstanceState == null && fromHistory == 0) handleIntent(intent)

        val repo = (application as BuraqApp).repository
        // A cold start plays the opening; a recreated activity with the app already loaded doesn't.
        val playOpening = savedInstanceState == null && !repo.bootReady.value
        handOffSplash(playOpening)
        setContent {
            val themeMode by repo.prefs.theme.collectAsState()
            val systemDark = isSystemInDarkTheme()
            val dark = when (themeMode) {
                ThemeMode.SYSTEM -> systemDark
                ThemeMode.DARK -> true
                ThemeMode.LIGHT -> false
            }

            LaunchedEffect(themeMode) { syncSplashTheme(themeMode) }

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
                    launch = if (playOpening) launch else null,
                    incomingLink = incomingLink.value,
                    onConsumeIncomingLink = { incomingLink.value = null },
                    requestedTab = requestedTab.value,
                    onConsumeRequestedTab = { requestedTab.value = null },
                    onRequestNotifications = ::maybeRequestNotifications,
                )
            }
        }
    }

    /**
     * Takes over from the system splash screen. On Android 12 and later the splash stays up until
     * the app's first frame; when the opening plays, the cover has drawn the same mark in the same
     * place by then, so the splash is removed in one frame and the cover carries on from there.
     * Android 10 and 11 draw the mark in the window background instead, at the default spot.
     */
    private fun handOffSplash(playOpening: Boolean) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
            launch.released = true
            return
        }
        splashScreen.setOnExitAnimationListener { view: SplashScreenView ->
            val icon = view.iconView
            if (!playOpening) {
                view.animate().alpha(0f).setDuration(180L).withEndAction { view.remove() }.start()
                return@setOnExitAnimationListener
            }
            if (icon != null && icon.width > 0) {
                val at = IntArray(2)
                icon.getLocationInWindow(at)
                // The icon view shows the middle 192 dp of the 288 dp splash_mark canvas; the
                // mark's 160-unit box fills 160/192 of the view, centred.
                val box = icon.width * (160f / 192f)
                val cx = at[0] + icon.width / 2f
                val cy = at[1] + icon.height / 2f
                launch.markRect = Rect(cx - box / 2f, cy - box / 2f, cx + box / 2f, cy + box / 2f)
            } else {
                launch.fromSplash = false
            }
            // Let the cover draw one frame with the exact position before the splash leaves.
            view.postOnAnimation {
                view.postOnAnimation {
                    view.remove()
                    launch.released = true
                }
            }
        }
    }

    /**
     * Tells the system which theme the app uses, so the splash screen on the next launch matches
     * the app instead of the phone's setting. The activity handles the resulting uiMode change
     * itself, so changing the theme never restarts it.
     */
    private fun syncSplashTheme(mode: ThemeMode) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return
        val ui = getSystemService(UiModeManager::class.java) ?: return
        val wanted = when (mode) {
            ThemeMode.SYSTEM -> UiModeManager.MODE_NIGHT_AUTO
            ThemeMode.LIGHT -> UiModeManager.MODE_NIGHT_NO
            ThemeMode.DARK -> UiModeManager.MODE_NIGHT_YES
        }
        runCatching { ui.setApplicationNightMode(wanted) }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIntent(intent)
    }

    override fun onResume() {
        super.onResume()
        TransferForegroundService.appVisible()
        val repo = (application as BuraqApp).repository
        if (repo.bootReady.value) {
            repo.refreshAccount()
            repo.refreshLinkCount()
        }
    }

    private fun handleIntent(intent: Intent?) {
        if (intent == null) return
        // Browsers mark what a web page asks for. A page may open a receiving link of this app's
        // own service, and nothing else: no nearby code, no other server's link, no chosen screen.
        if (!intent.hasCategory(Intent.CATEGORY_BROWSABLE)) {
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
        }
        val data = intent.dataString ?: return
        if (isReceivingLink(data, BuildConfig.BURAQ_RECEIVE_URL)) incomingLink.value = data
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

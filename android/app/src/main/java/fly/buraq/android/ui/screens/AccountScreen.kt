// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.ui.screens

import android.app.Activity
import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.Logout
import androidx.compose.material.icons.outlined.Key
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.fragment.app.FragmentActivity
import fly.buraq.android.BuildConfig
import fly.buraq.android.core.BuraqRepository
import fly.buraq.android.core.Formatters
import fly.buraq.android.core.ThemeMode
import fly.buraq.android.platform.ApkUpdater
import fly.buraq.android.platform.BiometricGate
import fly.buraq.android.platform.CustomTabsHelper
import fly.buraq.android.ui.components.HandleKeyboard
import fly.buraq.android.ui.fold.DeskButton
import fly.buraq.android.ui.fold.DeskChoose
import fly.buraq.android.ui.fold.DeskFact
import fly.buraq.android.ui.fold.DeskField
import fly.buraq.android.ui.fold.DeskGo
import fly.buraq.android.ui.fold.DeskGroup
import fly.buraq.android.ui.fold.DeskLine
import fly.buraq.android.ui.fold.DeskLink
import fly.buraq.android.ui.fold.DeskMeter
import fly.buraq.android.ui.fold.DeskPage
import fly.buraq.android.ui.fold.DeskProblem
import fly.buraq.android.ui.fold.DeskSheet
import fly.buraq.android.ui.fold.DeskToggle
import fly.buraq.android.ui.theme.BuraqThemeTokens

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun AccountScreen(
    repo: BuraqRepository,
    onBack: () -> Unit,
    onOpenPlans: () -> Unit = {},
    onOpenChipIn: () -> Unit = {},
) {
    val colors = BuraqThemeTokens.colors
    val context = LocalContext.current
    val activity = context as? Activity

    val account by repo.account.collectAsState()
    val lastHandle by repo.prefs.handle.collectAsState()
    val themeMode by repo.prefs.theme.collectAsState()
    val warnMetered by repo.prefs.warnMetered.collectAsState()
    val biometricLock by repo.prefs.biometricLock.collectAsState()
    val nearbyEnabled by repo.nearbyEnabled.collectAsState()
    val update by repo.update.collectAsState()
    val updateDl by repo.updateDownload.collectAsState()
    val authError by repo.authError.collectAsState()
    val authBusy by repo.authBusy.collectAsState()

    val canBiometric = remember { BiometricGate.isAvailable(context) }
    val biometricActivity = LocalActivity.current as? FragmentActivity
    var createMode by remember { mutableStateOf(false) }
    var handleInput by remember { mutableStateOf("") }

    val siteOrigin = BuildConfig.BURAQ_MARKETING_URL.trimEnd('/')

    // An old sign-in error shouldn't greet the person the next time they open this screen.
    DisposableEffect(Unit) { onDispose { repo.clearAuthError() } }

    DeskPage("Account", onBack = onBack) {
        authError?.let { Column(Modifier.padding(horizontal = 18.dp)) { DeskProblem(it, null) } }

        val acc = account
        val away = lastHandle
        if (acc == null && away != null) {
            DeskSheet {
                Text("@$away", style = MaterialTheme.typography.headlineSmall, color = BuraqThemeTokens.colors.ink)
                Text(
                    text = "You are signed in, but Buraq cannot be reached right now. Nearby still works.",
                    style = MaterialTheme.typography.bodyLarge,
                    color = BuraqThemeTokens.colors.muted,
                    modifier = Modifier.padding(top = 4.dp, bottom = 18.dp),
                )
                DeskButton("Try again", repo::refreshAccount, Modifier.fillMaxWidth())
            }
        } else if (acc == null) {
            DeskSheet {
                Text(
                    text = if (createMode) "Choose your @handle" else "You are sending as a guest",
                    style = MaterialTheme.typography.headlineSmall,
                    color = BuraqThemeTokens.colors.ink,
                )
                Text(
                    text = if (createMode) {
                        "It is the only thing we ask for. Your passkey stays on this phone, and there is no email or password."
                    } else {
                        "A free account gives you larger files, links that stay open longer, and a private inbox. All it takes is a passkey, no email."
                    },
                    style = MaterialTheme.typography.bodyLarge,
                    color = BuraqThemeTokens.colors.muted,
                    modifier = Modifier.padding(top = 8.dp, bottom = 20.dp),
                )
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    if (!createMode) {
                        DeskButton(
                            text = "Sign in with passkey",
                            onClick = {
                                if (activity != null) repo.signInWithPasskey(activity) else repo.startBrowserAuth(create = false)
                            },
                            modifier = Modifier.fillMaxWidth(),
                            icon = Icons.Outlined.Key,
                            busy = authBusy,
                        )
                        DeskButton(
                            text = "Create a free account",
                            onClick = {
                                repo.clearAuthError()
                                createMode = true
                            },
                            modifier = Modifier.fillMaxWidth(),
                            quiet = true,
                            enabled = !authBusy,
                        )
                        DeskLink("Sign in with the browser instead", { repo.startBrowserAuth(create = false) }, enabled = !authBusy)
                    } else {
                        fun create() {
                            if (authBusy || handleInput.trim().length < 3) return
                            if (activity != null) repo.registerWithPasskey(activity, handleInput) else repo.startBrowserAuth(create = true)
                        }
                        DeskField(
                            value = handleInput,
                            onValue = { handleInput = it.replace(" ", "") },
                            label = "3 to 32 characters",
                            enabled = !authBusy,
                            keyboard = HandleKeyboard,
                            onDone = ::create,
                        )
                        DeskButton(
                            text = "Create passkey and account",
                            onClick = ::create,
                            modifier = Modifier.fillMaxWidth().padding(top = 10.dp),
                            icon = Icons.Outlined.Key,
                            enabled = handleInput.trim().length >= 3,
                            busy = authBusy,
                        )
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                            DeskLink("Back", { createMode = false }, enabled = !authBusy)
                            DeskLink("Create in the browser", { repo.startBrowserAuth(create = true) }, enabled = !authBusy)
                        }
                    }
                }
            }
        } else {
            acc.unseenGift?.let { gift ->
                DeskSheet {
                    Text(
                        text = (gift.fromHandle?.let { "@$it gave you " } ?: "Someone gave you ") +
                            (if (gift.period == "yearly") "a year" else "a month") + " of Pro",
                        style = MaterialTheme.typography.headlineSmall,
                        color = BuraqThemeTokens.colors.ink,
                    )
                    if (gift.note.isNotBlank()) {
                        Text(
                            text = "“${gift.note}”",
                            style = MaterialTheme.typography.bodyLarge,
                            color = BuraqThemeTokens.colors.muted,
                            modifier = Modifier.padding(top = 6.dp),
                        )
                    }
                    DeskButton("Thank you", { repo.acknowledgeGift(gift.id) }, Modifier.fillMaxWidth().padding(top = 18.dp), quiet = true)
                }
            }

            DeskSheet {
                val paper = BuraqThemeTokens.colors
                Text(
                    text = "@${acc.username}",
                    style = MaterialTheme.typography.headlineLarge,
                    color = paper.ink,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    text = when {
                        acc.tier == "pro" -> "Buraq Pro"
                        acc.isNew -> "Free account, in its first week"
                        else -> "Free account"
                    },
                    style = MaterialTheme.typography.bodyLarge,
                    color = paper.muted,
                )
                acc.quota?.let { q ->
                    Row(Modifier.fillMaxWidth().padding(top = 20.dp), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                        DeskFact(Formatters.bytes(q.maxTransferBytes.toLong()), "per link", Modifier.weight(1f))
                        DeskFact(Formatters.ttlMinutes(q.maxTtlMinutes.toInt()), "open for", Modifier.weight(1f))
                        val most = q.maxDownloads.toInt()
                        DeskFact(
                            value = if (most >= Formatters.UNLIMITED_DOWNLOADS) "No limit" else "%,d".format(java.util.Locale.US, most),
                            label = "downloads",
                            modifier = Modifier.weight(1f),
                        )
                    }
                    acc.remainingLiveBytes?.let { rem ->
                        val total = q.liveBytes.toLong().coerceAtLeast(1L)
                        val used = (total - rem.toLong()).coerceAtLeast(0L)
                        Text(
                            text = "${Formatters.bytes(rem.toLong())} free of ${Formatters.bytes(total)} for open links",
                            style = MaterialTheme.typography.bodyMedium,
                            color = paper.muted,
                            modifier = Modifier.padding(top = 18.dp, bottom = 7.dp),
                        )
                        DeskMeter(used.toFloat() / total.toFloat())
                    }
                }
                DeskButton(
                    text = if (acc.tier == "pro") "Manage Pro" else "See what Pro adds",
                    onClick = onOpenPlans,
                    modifier = Modifier.fillMaxWidth().padding(top = 22.dp, bottom = 6.dp),
                )
                DeskLink("Sign out", repo::signOut, icon = Icons.AutoMirrored.Outlined.Logout)
            }
        }

        DeskGroup("Keep Buraq going") {
            if (acc == null) DeskGo("Compare plans", "Free, Pro, or Pro as a gift.", onClick = onOpenPlans)
            DeskGo("Chip in", "A one-time tip in Monero or Bitcoin.", onClick = onOpenChipIn)
        }

        DeskGroup("On this phone") {
            DeskChoose(
                options = ThemeMode.entries,
                value = themeMode,
                onChange = { repo.prefs.setTheme(it) },
                modifier = Modifier.padding(start = 18.dp, end = 18.dp, bottom = 6.dp),
            ) { it.label }
            DeskToggle(
                title = "Nearby",
                about = "Send and receive straight over the same Wi-Fi when you can, without a server.",
                checked = nearbyEnabled,
                onChange = repo::setNearbyEnabled,
            )
            DeskToggle(
                title = "Ask before using mobile data",
                about = "For anything over 100 MB.",
                checked = warnMetered,
                onChange = repo.prefs::setWarnMetered,
            )
            if (canBiometric || biometricLock) {
                DeskToggle(
                    title = "Lock your links",
                    about = "Ask for a fingerprint, face or screen lock before showing them.",
                    checked = biometricLock,
                    onChange = { repo.setSavedLinksLock(it, biometricActivity) },
                )
            }
            val guideState by repo.prefs.guide.collectAsState()
            DeskLine(
                title = "Tips",
                about = if (guideState.silenced) "Hidden for now." else "Each one shows once, where it is useful.",
            ) {
                if (guideState.hasHistory) {
                    DeskLink(
                        text = if (guideState.silenced) "Turn on" else "Show again",
                        onClick = {
                            repo.prefs.resetGuide()
                            repo.showMessage("Tips will show again")
                        },
                    )
                }
            }
        }

        update?.let { avail ->
            DeskSheet {
                val paper = BuraqThemeTokens.colors
                Text("Version ${avail.version} is ready", style = MaterialTheme.typography.headlineSmall, color = paper.ink)
                Text(Formatters.bytes(avail.size.toLong()), style = MaterialTheme.typography.bodyLarge, color = paper.muted)
                Column(Modifier.padding(top = 14.dp, bottom = 18.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    avail.notes.take(4).forEach { Text(it, style = MaterialTheme.typography.bodyMedium, color = paper.ink) }
                }
                if (updateDl.downloading) {
                    DeskMeter(if (updateDl.total > 0L) updateDl.done.toFloat() / updateDl.total.toFloat() else 0f)
                    Text(
                        text = "Downloading, then checking its signature",
                        style = MaterialTheme.typography.bodyMedium,
                        color = paper.muted,
                        modifier = Modifier.padding(top = 8.dp),
                    )
                } else {
                    DeskButton(
                        text = "Download and install",
                        onClick = {
                            if (!ApkUpdater.canInstall(context)) {
                                repo.showMessage("Allow Buraq to install updates, then try again.")
                                ApkUpdater.openInstallPermissionSettings(context)
                            } else {
                                repo.downloadAndInstallUpdate { file -> ApkUpdater.installVerifiedApk(context, file) }
                            }
                        },
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
                updateDl.error?.let {
                    Text(it, style = MaterialTheme.typography.bodyMedium, color = paper.error, modifier = Modifier.padding(top = 8.dp))
                }
            }
        }

        DeskGroup("About") {
            DeskLine("Buraq ${BuildConfig.VERSION_NAME}", "Every update is checked against our signing key on this phone.") {
                DeskLink("Check", { repo.checkUpdate(announce = true) })
            }
            DeskGo("Read the code", "This app is open source, all of it.", out = true) {
                CustomTabsHelper.open(context, "https://github.com/buraq-fly/buraq", colors.isDark)
            }
            DeskGo("Privacy", out = true) { CustomTabsHelper.open(context, "$siteOrigin/privacy/", colors.isDark) }
            DeskGo("Terms", out = true) { CustomTabsHelper.open(context, "$siteOrigin/terms/", colors.isDark) }
        }
    }
}

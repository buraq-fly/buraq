// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.ui.screens

import android.app.Activity
import androidx.activity.compose.LocalActivity
import androidx.fragment.app.FragmentActivity
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.automirrored.outlined.KeyboardArrowRight
import androidx.compose.material.icons.automirrored.outlined.Logout
import androidx.compose.material.icons.automirrored.outlined.OpenInNew
import androidx.compose.material.icons.outlined.Bolt
import androidx.compose.material.icons.outlined.CardGiftcard
import androidx.compose.material.icons.outlined.FavoriteBorder
import androidx.compose.material.icons.outlined.Key
import androidx.compose.material.icons.outlined.SystemUpdate
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import fly.buraq.android.ui.components.HandleKeyboard
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.unit.dp
import fly.buraq.android.BuildConfig
import fly.buraq.android.core.BuraqRepository
import fly.buraq.android.core.Formatters
import fly.buraq.android.core.ThemeMode
import fly.buraq.android.platform.ApkUpdater
import fly.buraq.android.platform.BiometricGate
import fly.buraq.android.platform.CustomTabsHelper
import fly.buraq.android.ui.components.ButtonLeadingIcon
import fly.buraq.android.ui.components.MobileSection
import fly.buraq.android.ui.components.MobileSectionLabel
import fly.buraq.android.ui.components.ProblemBanner
import fly.buraq.android.ui.components.SurfaceCard
import fly.buraq.android.ui.components.TransferProgressBar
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

    Column(modifier = Modifier.fillMaxSize()) {
        TopAppBar(
            title = { Text("Account & settings") },
            navigationIcon = {
                IconButton(onClick = onBack) {
                    Icon(Icons.AutoMirrored.Outlined.ArrowBack, contentDescription = "Back")
                }
            },
            colors = TopAppBarDefaults.topAppBarColors(
                containerColor = colors.page,
                titleContentColor = colors.ink,
                navigationIconContentColor = colors.ink,
            ),
        )

        Column(
            modifier = Modifier
                .fillMaxSize()
                .verticalScroll(rememberScrollState())
                .navigationBarsPadding()
                .padding(vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            if (authError != null) {
                ProblemBanner(message = authError!!)
            }

            val acc = account
            if (acc == null) {
                SurfaceCard {
                    Text("GUEST", style = MaterialTheme.typography.labelSmall, color = colors.accent)
                    Text(
                        text = "Sending as a guest.",
                        style = MaterialTheme.typography.headlineMedium.copy(fontStyle = FontStyle.Italic),
                        color = colors.brand,
                    )
                    Text(
                        text = "Sign in with a passkey directly on this phone for larger transfers, longer-lasting links, and your encrypted Buraq Inbox. No email required.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = colors.muted,
                    )

                    if (!createMode) {
                        Button(
                            onClick = {
                                if (activity != null) {
                                    repo.signInWithPasskey(activity)
                                } else {
                                    repo.startBrowserAuth(create = false)
                                }
                            },
                            enabled = !authBusy,
                            modifier = Modifier
                                .fillMaxWidth()
                                .height(50.dp),
                            shape = RoundedCornerShape(14.dp),
                            colors = ButtonDefaults.buttonColors(
                                containerColor = colors.button,
                                contentColor = colors.buttonInk,
                                disabledContainerColor = colors.button.copy(alpha = 0.62f),
                                disabledContentColor = colors.buttonInk.copy(alpha = 0.85f),
                            ),
                        ) {
                            ButtonLeadingIcon(
                                loading = authBusy,
                                icon = Icons.Outlined.Key,
                                tint = colors.buttonInk,
                                size = 18.dp,
                            )
                            Spacer(Modifier.size(8.dp))
                            Text("Sign in with passkey", maxLines = 1, softWrap = false)
                        }

                        OutlinedButton(
                            onClick = {
                                repo.clearAuthError()
                                createMode = true
                            },
                            enabled = !authBusy,
                            modifier = Modifier.fillMaxWidth(),
                            shape = RoundedCornerShape(14.dp),
                        ) {
                            Text("Create a free account", maxLines = 1, softWrap = false)
                        }

                        TextButton(
                            onClick = { repo.startBrowserAuth(create = false) },
                            enabled = !authBusy,
                            modifier = Modifier.align(Alignment.CenterHorizontally),
                        ) {
                            Text("Sign in with browser instead", maxLines = 1, softWrap = false)
                        }
                    } else {
                        OutlinedTextField(
                            value = handleInput,
                            onValueChange = { handleInput = it.replace(" ", "") },
                            label = { Text("Choose a handle (3-32 chars, no email)") },
                            singleLine = true,
                            keyboardOptions = HandleKeyboard,
                            enabled = !authBusy,
                            modifier = Modifier.fillMaxWidth(),
                            shape = RoundedCornerShape(14.dp),
                        )
                        Button(
                            onClick = {
                                if (activity != null) {
                                    repo.registerWithPasskey(activity, handleInput)
                                } else {
                                    repo.startBrowserAuth(create = true)
                                }
                            },
                            enabled = !authBusy && handleInput.trim().length >= 3,
                            modifier = Modifier
                                .fillMaxWidth()
                                .height(50.dp),
                            shape = RoundedCornerShape(14.dp),
                            colors = ButtonDefaults.buttonColors(
                                containerColor = colors.button,
                                contentColor = colors.buttonInk,
                                disabledContainerColor = colors.button.copy(alpha = 0.62f),
                                disabledContentColor = colors.buttonInk.copy(alpha = 0.85f),
                            ),
                        ) {
                            ButtonLeadingIcon(
                                loading = authBusy,
                                icon = Icons.Outlined.Key,
                                tint = colors.buttonInk,
                                size = 18.dp,
                            )
                            Spacer(Modifier.size(8.dp))
                            Text("Create passkey & account", maxLines = 1, softWrap = false)
                        }
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            TextButton(onClick = { createMode = false }, enabled = !authBusy) {
                                Text("Back", maxLines = 1, softWrap = false)
                            }
                            TextButton(onClick = { repo.startBrowserAuth(create = true) }, enabled = !authBusy) {
                                Text("Create in browser", maxLines = 1, softWrap = false)
                            }
                        }
                    }
                }
            } else {
                val planLabel = when {
                    acc.tier == "pro" -> "Pro"
                    acc.isNew -> "Free · first week"
                    else -> "Free"
                }

                acc.unseenGift?.let { gift ->
                    Surface(
                        shape = RoundedCornerShape(18.dp),
                        color = colors.lit,
                        border = BorderStroke(1.dp, colors.accent.copy(alpha = 0.35f)),
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 16.dp),
                    ) {
                        Column(
                            modifier = Modifier.padding(16.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Icon(Icons.Outlined.CardGiftcard, contentDescription = null, tint = colors.accent)
                                Text("PRO PASS RECEIVED", style = MaterialTheme.typography.labelSmall, color = colors.accent)
                            }
                            Text(
                                text = (gift.fromHandle?.let { "@$it gifted you " } ?: "Someone gifted you ") +
                                    (if (gift.period == "yearly") "a year" else "a month") + " of Buraq Pro.",
                                style = MaterialTheme.typography.titleMedium,
                                color = colors.ink,
                            )
                            if (gift.note.isNotBlank()) {
                                Text("“${gift.note}”", style = MaterialTheme.typography.bodySmall, color = colors.muted)
                            }
                            TextButton(onClick = { repo.acknowledgeGift(gift.id) }) { Text("Got it", maxLines = 1, softWrap = false) }
                        }
                    }
                }

                SurfaceCard {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            Text(planLabel.uppercase(), style = MaterialTheme.typography.labelSmall, color = colors.accent)
                            Text(
                                text = "@${acc.username}",
                                style = MaterialTheme.typography.headlineMedium,
                                color = colors.brand,
                            )
                        }
                        TextButton(onClick = repo::signOut) {
                            Icon(Icons.AutoMirrored.Outlined.Logout, contentDescription = null, modifier = Modifier.size(18.dp))
                            Spacer(Modifier.size(4.dp))
                            Text("Sign out", maxLines = 1, softWrap = false)
                        }
                    }

                    acc.quota?.let { q ->
                        HorizontalDivider(color = colors.line)
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            LimitStat("Per link", Formatters.bytes(q.maxTransferBytes.toLong()))
                            LimitStat("Expiry", Formatters.ttlMinutes(q.maxTtlMinutes.toInt()))
                            LimitStat("Downloads", Formatters.downloadsLabel(q.maxDownloads.toInt()))
                        }

                        acc.remainingLiveBytes?.let { rem ->
                            val total = q.liveBytes.toLong().coerceAtLeast(1L)
                            val used = (total - rem.toLong()).coerceAtLeast(0L)
                            Column(verticalArrangement = Arrangement.spacedBy(5.dp)) {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                ) {
                                    Text("Active sharing space", style = MaterialTheme.typography.bodySmall, color = colors.muted)
                                    Text("${Formatters.bytes(rem.toLong())} left", style = MaterialTheme.typography.labelMedium, color = colors.ink)
                                }
                                TransferProgressBar(progress = used.toFloat() / total.toFloat(), label = "Sharing space used")
                            }
                        }
                    }

                    Button(
                        onClick = onOpenPlans,
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(50.dp),
                        shape = RoundedCornerShape(14.dp),
                        colors = ButtonDefaults.buttonColors(
                            containerColor = colors.button,
                            contentColor = colors.buttonInk,
                        ),
                    ) {
                        Icon(Icons.Outlined.Bolt, contentDescription = null, modifier = Modifier.size(18.dp))
                        Spacer(Modifier.size(8.dp))
                        Text(
                            if (acc.tier == "pro") "Manage Pro & plans" else "Upgrade to Pro",
                            maxLines = 1,
                            softWrap = false,
                        )
                    }
                }
            }

            // Plans & Support (In-App)
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                MobileSectionLabel("Plans & support")
                MobileSection(padded = false) {
                    InAppNavRow(
                        icon = Icons.Outlined.Bolt,
                        title = if (account?.tier == "pro") "Buraq Pro · Active" else "Compare plans & Pro",
                        subtitle = "See limits, subscribe, or gift Pro right inside the app.",
                        highlighted = account?.tier != "pro",
                        onClick = onOpenPlans,
                    )
                    HorizontalDivider(color = colors.line, modifier = Modifier.padding(start = 52.dp))
                    InAppNavRow(
                        icon = Icons.Outlined.FavoriteBorder,
                        title = "Chip in (XMR / BTC)",
                        subtitle = "One-time private tip to help keep free transfers running.",
                        highlighted = false,
                        onClick = onOpenChipIn,
                    )
                }
            }

            // Appearance & device preferences
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                MobileSectionLabel("Preferences")
                SurfaceCard {
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text("Appearance", style = MaterialTheme.typography.titleSmall, color = colors.ink)
                        SingleChoiceSegmentedButtonRow(modifier = Modifier.fillMaxWidth()) {
                            ThemeMode.entries.forEachIndexed { idx, mode ->
                                SegmentedButton(
                                    selected = themeMode == mode,
                                    onClick = { repo.prefs.setTheme(mode) },
                                    shape = SegmentedButtonDefaults.itemShape(idx, ThemeMode.entries.size),
                                    colors = SegmentedButtonDefaults.colors(
                                        activeContainerColor = colors.lit,
                                        activeContentColor = colors.accent,
                                        activeBorderColor = colors.line,
                                        inactiveContainerColor = colors.surface,
                                        inactiveContentColor = colors.ink,
                                        inactiveBorderColor = colors.line,
                                    ),
                                    label = { Text(mode.label, maxLines = 1, softWrap = false) },
                                )
                            }
                        }
                    }

                    HorizontalDivider(color = colors.line)

                    SettingToggleRow(
                        title = "Use Nearby when possible",
                        subtitle = "Send and receive directly over the same Wi-Fi without touching a server.",
                        checked = nearbyEnabled,
                        onCheckedChange = repo::setNearbyEnabled,
                    )

                    HorizontalDivider(color = colors.line)

                    SettingToggleRow(
                        title = "Warn on mobile data",
                        subtitle = "Ask before uploading transfers larger than 100 MB on cellular networks.",
                        checked = warnMetered,
                        onCheckedChange = repo.prefs::setWarnMetered,
                    )

                    if (canBiometric || biometricLock) {
                        HorizontalDivider(color = colors.line)
                        SettingToggleRow(
                            title = "Biometric lock for saved links",
                            subtitle = "Require fingerprint, face, or screen lock to open Your Links.",
                            checked = biometricLock,
                            onCheckedChange = { repo.setSavedLinksLock(it, biometricActivity) },
                        )
                    }

                    val guideState by repo.prefs.guide.collectAsState()
                    HorizontalDivider(color = colors.line)
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Column(
                            modifier = Modifier.weight(1f).padding(end = 12.dp),
                            verticalArrangement = Arrangement.spacedBy(3.dp),
                        ) {
                            Text("Guided tips", style = MaterialTheme.typography.titleSmall, color = colors.ink)
                            Text(
                                text = when {
                                    guideState.silenced -> "Hidden. Turn them back on to see contextual tips as you explore."
                                    guideState.seen.isNotEmpty() -> "Contextual spotlight tips appear once per feature."
                                    else -> "Active as you explore features."
                                },
                                style = MaterialTheme.typography.bodySmall,
                                color = colors.muted,
                            )
                        }
                        if (guideState.hasHistory) {
                            TextButton(
                                onClick = {
                                    repo.prefs.resetGuide()
                                    repo.showMessage("Guided tips reset")
                                },
                            ) {
                                Text(if (guideState.silenced) "Turn on" else "Replay", maxLines = 1, softWrap = false)
                            }
                        }
                    }
                }
            }

            // Verified App Updates
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                MobileSectionLabel("App version")
                SurfaceCard {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            Text(
                                text = "Buraq ${BuildConfig.VERSION_NAME}",
                                style = MaterialTheme.typography.titleMedium,
                                color = colors.ink,
                            )
                            Text(
                                text = "Signed release builds verified on device",
                                style = MaterialTheme.typography.bodySmall,
                                color = colors.muted,
                            )
                        }
                        TextButton(onClick = { repo.checkUpdate(announce = true) }) { Text("Check", maxLines = 1, softWrap = false) }
                    }

                    update?.let { avail ->
                        HorizontalDivider(color = colors.line)
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Icon(Icons.Outlined.SystemUpdate, contentDescription = null, tint = colors.accent)
                            Text(
                                text = "Update ${avail.version} available (${Formatters.bytes(avail.size.toLong())})",
                                style = MaterialTheme.typography.titleSmall,
                                color = colors.accent,
                            )
                        }
                        avail.notes.take(4).forEach { note ->
                            Text("• $note", style = MaterialTheme.typography.bodySmall, color = colors.muted)
                        }
                        if (updateDl.downloading) {
                            val frac = if (updateDl.total > 0L) updateDl.done.toFloat() / updateDl.total.toFloat() else 0f
                            TransferProgressBar(progress = frac)
                            Text(
                                "Downloading and verifying release signature",
                                style = MaterialTheme.typography.bodySmall,
                                color = colors.muted,
                            )
                        } else {
                            Button(
                                onClick = {
                                    if (!ApkUpdater.canInstall(context)) {
                                        repo.showMessage("Allow Buraq to install updates, then tap Install again.")
                                        ApkUpdater.openInstallPermissionSettings(context)
                                    } else {
                                        repo.downloadAndInstallUpdate { file ->
                                            ApkUpdater.installVerifiedApk(context, file)
                                        }
                                    }
                                },
                                modifier = Modifier.fillMaxWidth().height(48.dp),
                                shape = RoundedCornerShape(14.dp),
                            ) {
                                Text("Download & verify update", maxLines = 1, softWrap = false)
                            }
                        }
                        updateDl.error?.let { err ->
                            Text(err, style = MaterialTheme.typography.bodySmall, color = colors.error)
                        }
                    }
                }
            }

            // Legal & Source Links (Custom Tabs)
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                MobileSectionLabel("About Buraq")
                MobileSection(padded = false) {
                    ExternalLinkRow("Privacy policy") { CustomTabsHelper.open(context, "$siteOrigin/privacy/", colors.isDark) }
                    HorizontalDivider(color = colors.line, modifier = Modifier.padding(start = 18.dp))
                    ExternalLinkRow("Terms of service") { CustomTabsHelper.open(context, "$siteOrigin/terms/", colors.isDark) }
                    HorizontalDivider(color = colors.line, modifier = Modifier.padding(start = 18.dp))
                    ExternalLinkRow("Open-source client code") {
                        CustomTabsHelper.open(context, "https://github.com/buraq-fly/buraq", colors.isDark)
                    }
                }
            }

            Spacer(Modifier.height(16.dp))
        }
    }
}

@Composable
private fun LimitStat(label: String, value: String) {
    val colors = BuraqThemeTokens.colors
    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
        Text(label, style = MaterialTheme.typography.bodySmall, color = colors.subtle)
        Text(value, style = MaterialTheme.typography.titleMedium, color = colors.ink)
    }
}

@Composable
private fun SettingToggleRow(
    title: String,
    subtitle: String,
    checked: Boolean,
    onCheckedChange: (Boolean) -> Unit,
) {
    val colors = BuraqThemeTokens.colors
    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(
            modifier = Modifier.weight(1f).padding(end = 14.dp),
            verticalArrangement = Arrangement.spacedBy(3.dp),
        ) {
            Text(title, style = MaterialTheme.typography.titleSmall, color = colors.ink)
            Text(subtitle, style = MaterialTheme.typography.bodySmall, color = colors.muted)
        }
        Switch(checked = checked, onCheckedChange = onCheckedChange)
    }
}

@Composable
private fun InAppNavRow(
    icon: ImageVector,
    title: String,
    subtitle: String,
    highlighted: Boolean,
    onClick: () -> Unit,
) {
    val colors = BuraqThemeTokens.colors
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onClick)
            .padding(horizontal = 18.dp, vertical = 14.dp),
        horizontalArrangement = Arrangement.spacedBy(14.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(
            imageVector = icon,
            contentDescription = null,
            tint = if (highlighted) colors.accent else colors.muted,
            modifier = Modifier.size(20.dp),
        )
        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(3.dp),
        ) {
            Text(
                text = title,
                style = MaterialTheme.typography.titleSmall,
                color = if (highlighted) colors.accent else colors.ink,
            )
            Text(
                text = subtitle,
                style = MaterialTheme.typography.bodySmall,
                color = colors.muted,
            )
        }
        Icon(
            imageVector = Icons.AutoMirrored.Outlined.KeyboardArrowRight,
            contentDescription = null,
            tint = colors.subtle,
            modifier = Modifier.size(20.dp),
        )
    }
}

@Composable
private fun ExternalLinkRow(label: String, onClick: () -> Unit) {
    val colors = BuraqThemeTokens.colors
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onClick)
            .padding(horizontal = 18.dp, vertical = 15.dp),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(label, style = MaterialTheme.typography.titleSmall, color = colors.ink)
        Icon(
            imageVector = Icons.AutoMirrored.Outlined.OpenInNew,
            contentDescription = null,
            tint = colors.subtle,
            modifier = Modifier.size(16.dp),
        )
    }
}

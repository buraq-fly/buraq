// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.ui.screens

import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.tween
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.ArrowDownward
import androidx.compose.material.icons.outlined.ArrowUpward
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.Inbox
import androidx.compose.material.icons.outlined.Link
import androidx.compose.material.icons.outlined.PersonOutline
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.Button
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.NavigationBarItemDefaults
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.unit.dp
import fly.buraq.android.BuildConfig
import fly.buraq.android.core.BuraqRepository
import fly.buraq.android.core.GuideCues
import fly.buraq.android.core.SendPhase
import fly.buraq.android.platform.CustomTabsHelper
import fly.buraq.android.platform.TurnstileBottomSheet
import fly.buraq.android.ui.components.Lanternwing
import fly.buraq.android.ui.guide.GuideController
import fly.buraq.android.ui.guide.GuideSpotlightOverlay
import fly.buraq.android.ui.guide.LocalGuideController
import fly.buraq.android.ui.guide.RegisterGuideCue
import fly.buraq.android.ui.guide.guideTarget
import fly.buraq.android.ui.theme.BuraqThemeTokens

enum class RootTab(val label: String) {
    SEND("Send"),
    RECEIVE("Receive"),
    INBOX("Inbox"),
    LINKS("Links"),
}

@Composable
fun BuraqRoot(
    repo: BuraqRepository,
    initialTab: RootTab = RootTab.SEND,
    incomingLink: String? = null,
    onConsumeIncomingLink: () -> Unit = {},
    onRequestNotifications: () -> Unit = {},
) {
    val colors = BuraqThemeTokens.colors
    val context = LocalContext.current

    var tab by remember { mutableStateOf(initialTab) }
    var showAccount by remember { mutableStateOf(false) }
    val guideController = remember { GuideController() }

    val account by repo.account.collectAsState()
    val plans by repo.plans.collectAsState()
    val options by repo.transferOptions.collectAsState()
    val linkCount by repo.linkCount.collectAsState()
    val inbox by repo.inbox.collectAsState()
    val turnstile by repo.turnstile.collectAsState()
    val browserAuth by repo.browserAuth.collectAsState()
    val sendState by repo.send.collectAsState()
    val receiveState by repo.receive.collectAsState()
    val snackbarMessage by repo.snackbar.collectAsState()
    val supportDismissedUntil by repo.prefs.supportDismissedUntil.collectAsState()
    val guideState by repo.prefs.guide.collectAsState()

    val snackbarHostState = remember { SnackbarHostState() }

    val isTransferActive = sendState.phase == SendPhase.UPLOADING ||
        sendState.phase == SendPhase.PREPARING ||
        receiveState.phase == fly.buraq.android.core.ReceivePhase.DOWNLOADING
    LaunchedEffect(isTransferActive) {
        if (isTransferActive) {
            onRequestNotifications()
        }
    }

    LaunchedEffect(snackbarMessage) {
        if (snackbarMessage != null) {
            snackbarHostState.showSnackbar(snackbarMessage!!)
            repo.clearSnackbar()
        }
    }

    LaunchedEffect(incomingLink) {
        if (!incomingLink.isNullOrBlank()) {
            showAccount = false
            tab = RootTab.RECEIVE
            repo.setReceiveInput(incomingLink)
            repo.lookupInput(incomingLink)
            onConsumeIncomingLink()
        }
    }

    // Automatically open Custom Tab when browser approval is triggered as a fallback.
    val activeBrowserPrompt = browserAuth ?: sendState.browserVerify
    LaunchedEffect(activeBrowserPrompt?.browserUrl) {
        activeBrowserPrompt?.let { prompt ->
            CustomTabsHelper.open(context, prompt.browserUrl, colors.isDark)
        }
    }

    BackHandler(enabled = showAccount) {
        showAccount = false
    }

    CompositionLocalProvider(LocalGuideController provides guideController) {
        val onSendTab = !showAccount && tab == RootTab.SEND
        val noBlockingOverlay = turnstile == null && activeBrowserPrompt == null

        RegisterGuideCue(
            if (onSendTab && noBlockingOverlay && sendState.phase == SendPhase.DONE && !sendState.link.isNullOrBlank()) {
                GuideCues.savedLinks { tab = RootTab.LINKS }
            } else {
                null
            },
        )

        val freeTier = plans?.tiers?.firstOrNull { it.tier == "free" }
        val proTier = plans?.tiers?.firstOrNull { it.tier == "pro" }

        RegisterGuideCue(
            if (onSendTab && noBlockingOverlay && account == null && guideState.sends >= 1 &&
                (sendState.phase == SendPhase.IDLE || sendState.phase == SendPhase.SELECTED) &&
                freeTier != null
            ) {
                GuideCues.guestAccount(free = freeTier) { showAccount = true }
            } else {
                null
            },
        )

        val selBytes = sendState.selection?.size?.toLong() ?: 0L
        val maxBytes = options?.maxTransferBytes?.toLong() ?: Long.MAX_VALUE
        val nearCap = maxBytes in 1L until Long.MAX_VALUE && selBytes >= (maxBytes * 3L) / 4L
        RegisterGuideCue(
            if (onSendTab && noBlockingOverlay && account?.tier != "pro" &&
                (nearCap || guideState.sends >= 2) &&
                (sendState.phase == SendPhase.IDLE || sendState.phase == SendPhase.SELECTED) &&
                proTier != null
            ) {
                GuideCues.proOverview(pro = proTier, nearCap = nearCap) {
                    val siteOrigin = BuildConfig.BURAQ_MARKETING_URL.trimEnd('/')
                    CustomTabsHelper.open(context, "$siteOrigin/pricing/#pro", colors.isDark)
                }
            } else {
                null
            },
        )

        Box(modifier = Modifier.fillMaxSize()) {
            AnimatedContent(
                targetState = showAccount,
                transitionSpec = {
                    if (targetState) {
                        (slideInHorizontally(tween(240, easing = FastOutSlowInEasing)) { it / 5 } + fadeIn(tween(200)))
                            .togetherWith(fadeOut(tween(150)))
                    } else {
                        fadeIn(tween(200)).togetherWith(
                            slideOutHorizontally(tween(220, easing = FastOutSlowInEasing)) { it / 5 } + fadeOut(tween(150)),
                        )
                    }
                },
                label = "accountTransition",
            ) { accountOpen ->
                if (accountOpen) {
                    Surface(color = colors.page, modifier = Modifier.fillMaxSize()) {
                        AccountScreen(repo = repo, onBack = { showAccount = false })
                    }
                } else {
                    Scaffold(
                        containerColor = colors.page,
                        snackbarHost = { SnackbarHost(snackbarHostState) },
                        topBar = {
                            Column(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .statusBarsPadding(),
                            ) {
                                val supportUrl = plans?.supportUrl
                                val showSupport = !supportUrl.isNullOrBlank() &&
                                    account?.tier != "pro" &&
                                    System.currentTimeMillis() > supportDismissedUntil
                                AnimatedVisibility(
                                    visible = showSupport,
                                    enter = expandVertically(tween(220)) + fadeIn(tween(180)),
                                    exit = shrinkVertically(tween(200)) + fadeOut(tween(150)),
                                ) {
                                    Surface(
                                        color = colors.soft,
                                        modifier = Modifier.fillMaxWidth(),
                                    ) {
                                        Row(
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .padding(start = 16.dp, end = 6.dp, top = 2.dp, bottom = 2.dp),
                                            horizontalArrangement = Arrangement.SpaceBetween,
                                            verticalAlignment = Alignment.CenterVertically,
                                        ) {
                                            TextButton(
                                                onClick = { CustomTabsHelper.open(context, supportUrl!!, colors.isDark) },
                                            ) {
                                                Text(
                                                    text = "Buraq is independent and ad-free. Chip in →",
                                                    style = MaterialTheme.typography.bodySmall,
                                                    color = colors.accent,
                                                )
                                            }
                                            IconButton(
                                                onClick = { repo.prefs.dismissSupportFor30Days() },
                                                modifier = Modifier.size(32.dp),
                                            ) {
                                                Icon(Icons.Outlined.Close, contentDescription = "Dismiss", tint = colors.subtle, modifier = Modifier.size(16.dp))
                                            }
                                        }
                                    }
                                }

                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(horizontal = 18.dp, vertical = 10.dp),
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Row(
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                                    ) {
                                        Lanternwing(size = 26.dp, animated = false, withGlow = false)
                                        Text(
                                            text = "Buraq",
                                            style = MaterialTheme.typography.headlineMedium.copy(fontStyle = FontStyle.Italic),
                                            color = colors.brand,
                                        )
                                        if (BuildConfig.BURAQ_STAGE.isNotBlank()) {
                                            Surface(
                                                shape = RoundedCornerShape(8.dp),
                                                color = colors.lit,
                                            ) {
                                                Text(
                                                    text = BuildConfig.BURAQ_STAGE,
                                                    style = MaterialTheme.typography.labelSmall,
                                                    color = colors.accent,
                                                    modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
                                                )
                                            }
                                        }
                                    }

                                    Surface(
                                        onClick = { showAccount = true },
                                        shape = RoundedCornerShape(20.dp),
                                        color = colors.surface,
                                        border = BorderStroke(1.dp, colors.line),
                                        modifier = Modifier.guideTarget("account-chip"),
                                    ) {
                                        Row(
                                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 7.dp),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                                        ) {
                                            Icon(
                                                Icons.Outlined.PersonOutline,
                                                contentDescription = "Account",
                                                tint = if (account != null) colors.accent else colors.muted,
                                                modifier = Modifier.size(17.dp),
                                            )
                                            Text(
                                                text = account?.let { "@${it.username}" } ?: "Guest",
                                                style = MaterialTheme.typography.labelMedium,
                                                color = colors.ink,
                                            )
                                        }
                                    }
                                }
                            }
                        },
                        bottomBar = {
                            NavigationBar(
                                containerColor = colors.surface,
                                tonalElevation = 0.dp,
                                windowInsets = WindowInsets.navigationBars,
                            ) {
                                val unread = inbox?.unreadCount?.toInt() ?: 0
                                RootTab.entries.forEach { destination ->
                                    val icon = when (destination) {
                                        RootTab.SEND -> Icons.Outlined.ArrowUpward
                                        RootTab.RECEIVE -> Icons.Outlined.ArrowDownward
                                        RootTab.INBOX -> Icons.Outlined.Inbox
                                        RootTab.LINKS -> Icons.Outlined.Link
                                    }
                                    val badgeCount = when (destination) {
                                        RootTab.INBOX -> unread
                                        RootTab.LINKS -> linkCount
                                        else -> 0
                                    }
                                    NavigationBarItem(
                                        selected = tab == destination,
                                        onClick = { tab = destination },
                                        modifier = if (destination == RootTab.LINKS) {
                                            Modifier.guideTarget("links-tab")
                                        } else {
                                            Modifier
                                        },
                                        icon = {
                                            if (badgeCount > 0) {
                                                BadgedBox(
                                                    badge = {
                                                        Badge(
                                                            containerColor = colors.accent,
                                                            contentColor = colors.surface,
                                                        ) {
                                                            Text(if (badgeCount > 99) "99+" else badgeCount.toString())
                                                        }
                                                    },
                                                ) {
                                                    Icon(icon, contentDescription = destination.label)
                                                }
                                            } else {
                                                Icon(icon, contentDescription = destination.label)
                                            }
                                        },
                                        label = { Text(destination.label) },
                                        colors = NavigationBarItemDefaults.colors(
                                            selectedIconColor = colors.accent,
                                            selectedTextColor = colors.accent,
                                            indicatorColor = colors.lit,
                                            unselectedIconColor = colors.muted,
                                            unselectedTextColor = colors.muted,
                                        ),
                                    )
                                }
                            }
                        },
                    ) { innerPadding ->
                        Box(
                            modifier = Modifier
                                .fillMaxSize()
                                .padding(innerPadding),
                        ) {
                            AnimatedContent(
                                targetState = tab,
                                transitionSpec = {
                                    val dir = if (targetState.ordinal >= initialState.ordinal) 1 else -1
                                    (slideInHorizontally(tween(210, easing = FastOutSlowInEasing)) { dir * (it / 18) } +
                                        fadeIn(tween(190)))
                                        .togetherWith(fadeOut(tween(130)))
                                },
                                label = "rootTab",
                            ) { current ->
                                when (current) {
                                    RootTab.SEND -> SendScreen(repo = repo)
                                    RootTab.RECEIVE -> ReceiveScreen(repo = repo)
                                    RootTab.INBOX -> InboxScreen(
                                        repo = repo,
                                        onOpenReceiveLink = { link ->
                                            tab = RootTab.RECEIVE
                                            repo.setReceiveInput(link)
                                            repo.lookupInput(link)
                                        },
                                        onOpenAccount = { showAccount = true },
                                    )

                                    RootTab.LINKS -> LinksScreen(
                                        repo = repo,
                                        onOpenAccount = { showAccount = true },
                                    )
                                }
                            }
                        }
                    }
                }
            }

            if (turnstile == null && activeBrowserPrompt == null) {
                GuideSpotlightOverlay(
                    controller = guideController,
                    state = guideState,
                    onComplete = repo.prefs::completeGuideStep,
                    onSilence = repo.prefs::silenceGuide,
                )
            }
        }
    }

    // Isolated ephemeral Turnstile WebView bottom sheet
    turnstile?.let { prompt ->
        TurnstileBottomSheet(
            action = prompt.action,
            darkTheme = colors.isDark,
            onToken = { token -> repo.completeTurnstile(token) },
            onFallbackBrowser = { repo.completeTurnstile(null) },
            onDismiss = { repo.completeTurnstile(null) },
        )
    }

    // Browser approval fallback code dialog
    activeBrowserPrompt?.let { prompt ->
        AlertDialog(
            onDismissRequest = { repo.cancelBrowserAuth() },
            title = { Text(prompt.title) },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text(
                        "Enter this confirmation code in the tab that just opened:",
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.muted,
                    )
                    Surface(
                        shape = RoundedCornerShape(12.dp),
                        color = colors.soft,
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text(
                            text = prompt.code,
                            style = MaterialTheme.typography.headlineSmall.copy(fontFamily = FontFamily.Monospace),
                            color = colors.brand,
                            modifier = Modifier.padding(14.dp),
                        )
                    }
                }
            },
            confirmButton = {
                Button(onClick = { CustomTabsHelper.open(context, prompt.browserUrl, colors.isDark) }) {
                    Text("Open tab again")
                }
            },
            dismissButton = {
                TextButton(onClick = { repo.cancelBrowserAuth() }) { Text("Cancel") }
            },
        )
    }
}

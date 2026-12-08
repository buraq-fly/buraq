// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.ui.screens

import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.ContentTransform
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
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
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.style.TextOverflow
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
import kotlinx.coroutines.delay

enum class RootTab(val label: String) {
    SEND("Send"),
    RECEIVE("Receive"),
    INBOX("Inbox"),
    LINKS("Links"),
}

private enum class OverlayScreen {
    NONE,
    ACCOUNT,
    PLANS,
    CHIP_IN,
}

@Composable
fun BuraqRoot(
    repo: BuraqRepository,
    initialTab: RootTab = RootTab.SEND,
    incomingLink: String? = null,
    onConsumeIncomingLink: () -> Unit = {},
    requestedTab: RootTab? = null,
    onConsumeRequestedTab: () -> Unit = {},
    onRequestNotifications: () -> Unit = {},
) {
    val colors = BuraqThemeTokens.colors
    val context = LocalContext.current

    var tab by remember { mutableStateOf(initialTab) }
    var overlay by remember { mutableStateOf(OverlayScreen.NONE) }
    var overlayReturnTo by remember { mutableStateOf(OverlayScreen.NONE) }
    val guideController = remember { GuideController() }

    fun openOverlay(target: OverlayScreen, returnTo: OverlayScreen = OverlayScreen.NONE) {
        overlayReturnTo = returnTo
        overlay = target
    }

    fun closeOverlay() {
        overlay = overlayReturnTo
        overlayReturnTo = OverlayScreen.NONE
    }

    val bootReady by repo.bootReady.collectAsState()
    var minSplashDone by remember { mutableStateOf(bootReady) }
    LaunchedEffect(Unit) {
        if (!minSplashDone) {
            delay(460L)
            minSplashDone = true
        }
    }
    val showBootCover = !bootReady || !minSplashDone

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

    LaunchedEffect(requestedTab) {
        if (requestedTab != null) {
            overlay = OverlayScreen.NONE
            overlayReturnTo = OverlayScreen.NONE
            tab = requestedTab
            onConsumeRequestedTab()
        }
    }

    LaunchedEffect(incomingLink) {
        if (!incomingLink.isNullOrBlank()) {
            overlay = OverlayScreen.NONE
            overlayReturnTo = OverlayScreen.NONE
            tab = RootTab.RECEIVE
            repo.setReceiveInput(incomingLink)
            repo.lookupInput(incomingLink)
            onConsumeIncomingLink()
        }
    }

    val activeBrowserPrompt = browserAuth ?: sendState.browserVerify
    LaunchedEffect(activeBrowserPrompt?.browserUrl) {
        activeBrowserPrompt?.let { prompt ->
            CustomTabsHelper.open(context, prompt.browserUrl, colors.isDark)
        }
    }

    BackHandler(enabled = overlay != OverlayScreen.NONE) {
        closeOverlay()
    }

    CompositionLocalProvider(LocalGuideController provides guideController) {
        val onSendTab = overlay == OverlayScreen.NONE && tab == RootTab.SEND
        val noBlockingOverlay = !showBootCover && turnstile == null && activeBrowserPrompt == null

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
                GuideCues.guestAccount(free = freeTier) { openOverlay(OverlayScreen.ACCOUNT) }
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
                    openOverlay(OverlayScreen.PLANS)
                }
            } else {
                null
            },
        )

        Box(
            modifier = Modifier
                .fillMaxSize()
                .background(colors.page),
        ) {
            AnimatedContent(
                targetState = overlay,
                transitionSpec = {
                    val entering = targetState != OverlayScreen.NONE &&
                        (initialState == OverlayScreen.NONE || targetState.ordinal > initialState.ordinal)
                    if (entering) {
                        ContentTransform(
                            targetContentEnter = slideInHorizontally(
                                animationSpec = tween(250, easing = FastOutSlowInEasing),
                                initialOffsetX = { fullWidth -> fullWidth / 3 },
                            ) + fadeIn(tween(180, easing = FastOutSlowInEasing)),
                            initialContentExit = slideOutHorizontally(
                                animationSpec = tween(250, easing = FastOutSlowInEasing),
                                targetOffsetX = { fullWidth -> -fullWidth / 12 },
                            ) + scaleOut(
                                animationSpec = tween(250, easing = FastOutSlowInEasing),
                                targetScale = 0.97f,
                            ),
                            targetContentZIndex = 2f,
                        )
                    } else {
                        ContentTransform(
                            targetContentEnter = slideInHorizontally(
                                animationSpec = tween(230, easing = FastOutSlowInEasing),
                                initialOffsetX = { fullWidth -> -fullWidth / 12 },
                            ) + scaleIn(
                                animationSpec = tween(230, easing = FastOutSlowInEasing),
                                initialScale = 0.97f,
                            ),
                            initialContentExit = slideOutHorizontally(
                                animationSpec = tween(230, easing = FastOutSlowInEasing),
                                targetOffsetX = { fullWidth -> fullWidth / 3 },
                            ) + fadeOut(tween(180, easing = FastOutSlowInEasing)),
                            targetContentZIndex = 1f,
                        )
                    }
                },
                label = "overlayTransition",
            ) { activeOverlay ->
                when (activeOverlay) {
                    OverlayScreen.ACCOUNT -> {
                        Surface(color = colors.page, modifier = Modifier.fillMaxSize()) {
                            AccountScreen(
                                repo = repo,
                                onBack = ::closeOverlay,
                                onOpenPlans = { openOverlay(OverlayScreen.PLANS, returnTo = OverlayScreen.ACCOUNT) },
                                onOpenChipIn = { openOverlay(OverlayScreen.CHIP_IN, returnTo = OverlayScreen.ACCOUNT) },
                            )
                        }
                    }

                    OverlayScreen.PLANS -> {
                        Surface(color = colors.page, modifier = Modifier.fillMaxSize()) {
                            PlansScreen(
                                repo = repo,
                                onBack = ::closeOverlay,
                                onOpenAccount = { openOverlay(OverlayScreen.ACCOUNT, returnTo = OverlayScreen.PLANS) },
                            )
                        }
                    }

                    OverlayScreen.CHIP_IN -> {
                        Surface(color = colors.page, modifier = Modifier.fillMaxSize()) {
                            ChipInScreen(
                                repo = repo,
                                onBack = ::closeOverlay,
                                onOpenPlans = { openOverlay(OverlayScreen.PLANS, returnTo = OverlayScreen.CHIP_IN) },
                            )
                        }
                    }

                    OverlayScreen.NONE -> {
                        Scaffold(
                            containerColor = colors.page,
                            snackbarHost = { SnackbarHost(snackbarHostState) },
                            topBar = {
                                Column(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .statusBarsPadding(),
                                ) {
                                    val showSupport = account?.tier != "pro" &&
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
                                                    onClick = { openOverlay(OverlayScreen.CHIP_IN) },
                                                ) {
                                                    Text(
                                                        text = "Buraq is independent and ad-free. Chip in →",
                                                        style = MaterialTheme.typography.bodySmall,
                                                        color = colors.accent,
                                                        maxLines = 1,
                                                        softWrap = false,
                                                        overflow = TextOverflow.Ellipsis,
                                                    )
                                                }
                                                IconButton(
                                                    onClick = { repo.prefs.dismissSupportFor30Days() },
                                                    modifier = Modifier.size(32.dp),
                                                ) {
                                                    Icon(
                                                        Icons.Outlined.Close,
                                                        contentDescription = "Dismiss",
                                                        tint = colors.subtle,
                                                        modifier = Modifier.size(16.dp),
                                                    )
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
                                            maxLines = 1,
                                            softWrap = false,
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
                                                    maxLines = 1,
                                                    softWrap = false,
                                                    modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
                                                )
                                            }
                                        }
                                    }

                                    Surface(
                                        onClick = { openOverlay(OverlayScreen.ACCOUNT) },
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
                                                maxLines = 1,
                                                softWrap = false,
                                                overflow = TextOverflow.Ellipsis,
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
                                        label = {
                                            Text(
                                                text = destination.label,
                                                maxLines = 1,
                                                softWrap = false,
                                            )
                                        },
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
                                .background(colors.page)
                                .padding(innerPadding),
                        ) {
                            AnimatedContent(
                                targetState = tab,
                                transitionSpec = {
                                    val dir = if (targetState.ordinal >= initialState.ordinal) 1 else -1
                                    (slideInHorizontally(tween(210, easing = FastOutSlowInEasing)) { dir * (it / 20) } +
                                        fadeIn(tween(180)))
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
                                        onOpenAccount = { openOverlay(OverlayScreen.ACCOUNT) },
                                    )

                                    RootTab.LINKS -> LinksScreen(
                                        repo = repo,
                                        onOpenAccount = { openOverlay(OverlayScreen.ACCOUNT) },
                                    )
                                }
                            }
                        }
                    }
                    }
                }
            }

            if (noBlockingOverlay) {
                GuideSpotlightOverlay(
                    controller = guideController,
                    state = guideState,
                    onComplete = repo.prefs::completeGuideStep,
                    onSilence = repo.prefs::silenceGuide,
                )
            }

            AnimatedVisibility(
                visible = showBootCover,
                enter = fadeIn(tween(1)),
                exit = fadeOut(tween(280, easing = FastOutSlowInEasing)) +
                    scaleOut(tween(280, easing = FastOutSlowInEasing), targetScale = 1.03f),
            ) {
                BuraqIntroCover()
            }
        }
    }

    turnstile?.let { prompt ->
        TurnstileBottomSheet(
            action = prompt.action,
            darkTheme = colors.isDark,
            onToken = { token -> repo.completeTurnstile(token) },
            onFallbackBrowser = { repo.completeTurnstile(null) },
            onDismiss = { repo.completeTurnstile(null) },
        )
    }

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
                    Text("Open tab again", maxLines = 1, softWrap = false)
                }
            },
            dismissButton = {
                TextButton(onClick = { repo.cancelBrowserAuth() }) {
                    Text("Cancel", maxLines = 1, softWrap = false)
                }
            },
        )
    }
}

@Composable
private fun BuraqIntroCover() {
    val colors = BuraqThemeTokens.colors
    val infinite = rememberInfiniteTransition(label = "intro-shimmer")
    val sweep by infinite.animateFloat(
        initialValue = -0.35f,
        targetValue = 1.35f,
        animationSpec = infiniteRepeatable(
            animation = tween(durationMillis = 1200, easing = LinearEasing),
            repeatMode = RepeatMode.Restart,
        ),
        label = "intro-bar",
    )
    val breathe by infinite.animateFloat(
        initialValue = 0.96f,
        targetValue = 1.03f,
        animationSpec = infiniteRepeatable(
            animation = tween(durationMillis = 1400, easing = FastOutSlowInEasing),
            repeatMode = RepeatMode.Reverse,
        ),
        label = "intro-breathe",
    )

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(colors.page),
        contentAlignment = Alignment.Center,
    ) {
        Column(
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            Box(
                modifier = Modifier.graphicsLayer {
                    scaleX = breathe
                    scaleY = breathe
                },
            ) {
                Lanternwing(size = 64.dp, animated = true, withGlow = true)
            }
            Text(
                text = "Buraq",
                style = MaterialTheme.typography.displaySmall.copy(fontStyle = FontStyle.Italic),
                color = colors.brand,
            )
            Spacer(Modifier.height(6.dp))
            Box(
                modifier = Modifier
                    .width(120.dp)
                    .height(3.dp)
                    .clip(RoundedCornerShape(999.dp))
                    .background(colors.line),
            ) {
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .background(
                            Brush.horizontalGradient(
                                colorStops = arrayOf(
                                    (sweep - 0.3f).coerceIn(0f, 1f) to colors.line.copy(alpha = 0f),
                                    sweep.coerceIn(0f, 1f) to colors.accent,
                                    (sweep + 0.3f).coerceIn(0f, 1f) to colors.line.copy(alpha = 0f),
                                ),
                            ),
                        ),
                )
            }
            Text(
                text = "Preparing your workspace",
                style = MaterialTheme.typography.bodySmall,
                color = colors.subtle,
            )
        }
    }
}

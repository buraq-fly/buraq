// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.ui.screens

import android.app.Activity
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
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
import androidx.compose.material.icons.outlined.Bolt
import androidx.compose.material.icons.outlined.CardGiftcard
import androidx.compose.material.icons.outlined.CheckCircle
import androidx.compose.material.icons.outlined.CloudUpload
import androidx.compose.material.icons.outlined.Download
import androidx.compose.material.icons.outlined.Inbox
import androidx.compose.material.icons.outlined.Key
import androidx.compose.material.icons.outlined.Schedule
import androidx.compose.material.icons.outlined.Storage
import androidx.compose.material.icons.outlined.VerifiedUser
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
import fly.buraq.android.ui.components.HandleKeyboard
import androidx.compose.runtime.LaunchedEffect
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
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import fly.buraq.android.core.BuraqRepository
import fly.buraq.android.core.Formatters
import fly.buraq.android.core.readable
import fly.buraq.android.platform.CustomTabsHelper
import fly.buraq.android.platform.PaddleCheckoutBottomSheet
import fly.buraq.android.ui.components.ButtonLeadingIcon
import fly.buraq.android.ui.components.MobileSection
import fly.buraq.android.ui.components.MobileSectionLabel
import fly.buraq.android.ui.components.ProblemBanner
import fly.buraq.android.ui.components.SmoothSpinner
import fly.buraq.android.ui.components.SurfaceCard
import fly.buraq.android.ui.components.TicketCard
import fly.buraq.android.ui.theme.BuraqThemeTokens
import uniffi.buraq_mobile.GiftCheckInfo
import uniffi.buraq_mobile.PlanLimitInfo

private enum class PlansTab(val label: String) {
    SELF("For you"),
    GIFT("Gift Pro"),
}

private data class ActiveCheckout(
    val title: String,
    val subtitle: String,
    val transactionId: String,
    val isGift: Boolean,
    val receiptToken: String? = null,
    val giftRecipient: String? = null,
)

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun PlansScreen(
    repo: BuraqRepository,
    onBack: () -> Unit,
    onOpenAccount: () -> Unit,
) {
    val colors = BuraqThemeTokens.colors
    val context = LocalContext.current
    val activity = context as? Activity

    val account by repo.account.collectAsState()
    val plans by repo.plans.collectAsState()
    val billing by repo.billing.collectAsState()
    val authBusy by repo.authBusy.collectAsState()

    var mode by remember { mutableStateOf(PlansTab.SELF) }
    var period by remember { mutableStateOf("yearly") }
    var checkoutBusy by remember { mutableStateOf(false) }
    var portalBusy by remember { mutableStateOf(false) }
    var verifyingPro by remember { mutableStateOf(false) }
    var proJustActivated by remember { mutableStateOf(false) }
    var errorMsg by remember { mutableStateOf<String?>(null) }
    var activeCheckout by remember { mutableStateOf<ActiveCheckout?>(null) }

    // Gift Pro state
    var giftHandle by remember { mutableStateOf("") }
    var giftNote by remember { mutableStateOf("") }
    var giftShowSender by remember { mutableStateOf(true) }
    var giftChecking by remember { mutableStateOf(false) }
    var giftCheck by remember { mutableStateOf<GiftCheckInfo?>(null) }
    var giftDeliveredTo by remember { mutableStateOf<String?>(null) }
    var verifyingGift by remember { mutableStateOf(false) }

    LaunchedEffect(account?.username) {
        repo.refreshPlans()
        repo.refreshBilling()
    }

    val freeTier = plans?.tiers?.firstOrNull { it.tier == "free" }
    val proTier = plans?.tiers?.firstOrNull { it.tier == "pro" }
    val guestTier = plans?.tiers?.firstOrNull { it.tier == "guest" }

    val currency = plans?.proCurrency ?: "USD"
    val monthlyCents = plans?.proMonthlyCents?.toLong()
    val yearlyCents = plans?.proYearlyCents?.toLong()
    val yearlySavingsPct = if (monthlyCents != null && yearlyCents != null && monthlyCents > 0L) {
        val fullYear = monthlyCents * 12L
        (((fullYear - yearlyCents) * 100L) / fullYear).toInt().coerceIn(0, 99)
    } else {
        null
    }

    val isPro = account?.tier == "pro"
    val giftsEnabled = billing?.giftsEnabled == true

    Column(modifier = Modifier.fillMaxSize()) {
        TopAppBar(
            title = { Text("Buraq Pro") },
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
            if (giftsEnabled) {
                SingleChoiceSegmentedButtonRow(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 18.dp),
                ) {
                    PlansTab.entries.forEachIndexed { idx, tab ->
                        SegmentedButton(
                            selected = mode == tab,
                            onClick = {
                                errorMsg = null
                                mode = tab
                            },
                            shape = SegmentedButtonDefaults.itemShape(idx, PlansTab.entries.size),
                            colors = SegmentedButtonDefaults.colors(
                                activeContainerColor = colors.lit,
                                activeContentColor = colors.accent,
                                activeBorderColor = colors.line,
                                inactiveContainerColor = colors.surface,
                                inactiveContentColor = colors.ink,
                                inactiveBorderColor = colors.line,
                            ),
                            label = { Text(tab.label, maxLines = 1, softWrap = false) },
                        )
                    }
                }
            }

            errorMsg?.let { err ->
                ProblemBanner(message = err)
            }

            AnimatedContent(
                targetState = mode,
                transitionSpec = {
                    fadeIn(tween(180, easing = FastOutSlowInEasing))
                        .togetherWith(fadeOut(tween(120, easing = FastOutSlowInEasing)))
                },
                label = "plansMode",
            ) { currentMode ->
                if (currentMode == PlansTab.SELF) {
                    Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
                        if (verifyingPro) {
                            SurfaceCard {
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(14.dp),
                                ) {
                                    SmoothSpinner(size = 24.dp, strokeWidth = 2.4.dp, color = colors.accent)
                                    Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
                                        Text(
                                            text = "Activating your Pro pass",
                                            style = MaterialTheme.typography.titleMedium,
                                            color = colors.ink,
                                        )
                                        Text(
                                            text = "Confirming payment and raising your transfer limits right now.",
                                            style = MaterialTheme.typography.bodySmall,
                                            color = colors.muted,
                                        )
                                    }
                                }
                            }
                        }

                        if (isPro) {
                            ProActiveTicket(
                                username = account!!.username,
                                proUntil = account?.proUntil,
                                proJustActivated = proJustActivated,
                                proTier = proTier,
                                canManage = billing?.canManage == true,
                                portalBusy = portalBusy,
                                giftsEnabled = giftsEnabled,
                                onManageBilling = {
                                    portalBusy = true
                                    errorMsg = null
                                    repo.openBillingPortal { res ->
                                        portalBusy = false
                                        res.onSuccess { url ->
                                            CustomTabsHelper.open(context, url, colors.isDark)
                                        }.onFailure {
                                            errorMsg = it.readable("Could not open billing portal.")
                                        }
                                    }
                                },
                                onGiftClick = { mode = PlansTab.GIFT },
                            )
                        } else {
                            // Hero
                            Column(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 18.dp),
                                verticalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Text(
                                    text = "PRO · FUNDS FREE TRANSFERS",
                                    style = MaterialTheme.typography.labelSmall,
                                    color = colors.accent,
                                )
                                Text(
                                    text = "Bigger links, longer life.",
                                    style = MaterialTheme.typography.displaySmall.copy(fontStyle = FontStyle.Italic),
                                    color = colors.brand,
                                )
                                Text(
                                    text = "Pro pays for the servers behind every free transfer, while giving you more room, longer link life, and priority when busy.",
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = colors.muted,
                                )
                            }

                            // Period selector
                            if (monthlyCents != null || yearlyCents != null) {
                                PeriodSelectorBand(
                                    period = period,
                                    monthlyCents = monthlyCents,
                                    yearlyCents = yearlyCents,
                                    currency = currency,
                                    savingsPct = yearlySavingsPct,
                                    onSelect = { period = it },
                                )
                            }

                            // Primary subscribe CTA
                            SurfaceCard {
                                if (account == null) {
                                    Text(
                                        text = "Sign in to link Pro to your handle",
                                        style = MaterialTheme.typography.titleSmall,
                                        color = colors.ink,
                                    )
                                    Text(
                                        text = "Passkey sign-in takes a second and needs no email address.",
                                        style = MaterialTheme.typography.bodySmall,
                                        color = colors.muted,
                                    )
                                    Button(
                                        onClick = {
                                            if (activity != null) {
                                                repo.signInWithPasskey(activity)
                                            } else {
                                                onOpenAccount()
                                            }
                                        },
                                        enabled = !authBusy,
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .height(52.dp),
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
                                    TextButton(
                                        onClick = onOpenAccount,
                                        modifier = Modifier.align(Alignment.CenterHorizontally),
                                    ) {
                                        Text("New here? Create a free handle", maxLines = 1, softWrap = false)
                                    }
                                } else {
                                    val priceLabel = when (period) {
                                        "yearly" -> yearlyCents?.let { "${Formatters.priceCents(it, currency)} / year" }
                                        else -> monthlyCents?.let { "${Formatters.priceCents(it, currency)} / month" }
                                    }
                                    val canCheckout = billing?.enabled == true && !billing?.clientToken.isNullOrBlank()
                                    Button(
                                        onClick = {
                                            errorMsg = null
                                            checkoutBusy = true
                                            repo.startCheckout(period) { res ->
                                                checkoutBusy = false
                                                res.onSuccess { txnId ->
                                                    if (txnId != null) {
                                                        activeCheckout = ActiveCheckout(
                                                            title = "Subscribe to Buraq Pro",
                                                            subtitle = priceLabel ?: if (period == "yearly") "Yearly plan" else "Monthly plan",
                                                            transactionId = txnId,
                                                            isGift = false,
                                                        )
                                                    } else {
                                                        verifyingPro = true
                                                        repo.pollBillingUntilPro { poll ->
                                                            verifyingPro = false
                                                            if (poll.getOrNull() == true) {
                                                                proJustActivated = true
                                                            }
                                                        }
                                                    }
                                                }.onFailure { err ->
                                                    errorMsg = err.readable("Could not start checkout.")
                                                }
                                            }
                                        },
                                        enabled = !checkoutBusy && !verifyingPro && canCheckout,
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .height(52.dp),
                                        shape = RoundedCornerShape(14.dp),
                                        colors = ButtonDefaults.buttonColors(
                                            containerColor = colors.button,
                                            contentColor = colors.buttonInk,
                                            disabledContainerColor = colors.button.copy(alpha = 0.62f),
                                            disabledContentColor = colors.buttonInk.copy(alpha = 0.85f),
                                        ),
                                    ) {
                                        ButtonLeadingIcon(
                                            loading = checkoutBusy,
                                            icon = Icons.Outlined.Bolt,
                                            tint = colors.buttonInk,
                                            size = 18.dp,
                                        )
                                        Spacer(Modifier.size(8.dp))
                                        Text(
                                            text = if (priceLabel != null) "Subscribe · $priceLabel" else "Subscribe to Pro",
                                            maxLines = 1,
                                            softWrap = false,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    }
                                    Text(
                                        text = if (canCheckout) {
                                            "Cancel anytime in one click. Payments are processed privately by Paddle."
                                        } else {
                                            "Loading checkout availability from the server."
                                        },
                                        style = MaterialTheme.typography.bodySmall,
                                        color = colors.muted,
                                    )
                                }
                            }
                        }

                        // Native Mobile Feature Comparison
                        if (freeTier != null && proTier != null) {
                            PlanComparisonSection(
                                free = freeTier,
                                pro = proTier,
                                guest = guestTier,
                            )
                        }
                    }
                } else {
                    // Gift Pro tab
                    Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 18.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Text(
                                text = "PREPAID PRO PASS",
                                style = MaterialTheme.typography.labelSmall,
                                color = colors.accent,
                            )
                            Text(
                                text = "Gift Pro to a handle.",
                                style = MaterialTheme.typography.displaySmall.copy(fontStyle = FontStyle.Italic),
                                color = colors.brand,
                            )
                            Text(
                                text = "One-time payment, no renewal. Their limits raise right away with your optional note.",
                                style = MaterialTheme.typography.bodyMedium,
                                color = colors.muted,
                            )
                        }

                        if (verifyingGift) {
                            SurfaceCard {
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(14.dp),
                                ) {
                                    SmoothSpinner(size = 24.dp, strokeWidth = 2.4.dp, color = colors.accent)
                                    Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
                                        Text("Delivering Pro pass", style = MaterialTheme.typography.titleMedium, color = colors.ink)
                                        Text("Applying Pro to the recipient handle now.", style = MaterialTheme.typography.bodySmall, color = colors.muted)
                                    }
                                }
                            }
                        }

                        giftDeliveredTo?.let { recipient ->
                            TicketCard(
                                header = {
                                    Row(
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                                    ) {
                                        Icon(Icons.Outlined.CheckCircle, contentDescription = null, tint = colors.accent)
                                        Text("GIFT DELIVERED", style = MaterialTheme.typography.labelSmall, color = colors.accent)
                                    }
                                    Text(
                                        text = "@$recipient now has Buraq Pro.",
                                        style = MaterialTheme.typography.headlineMedium,
                                        color = colors.brand,
                                    )
                                    Text(
                                        text = "They will see your Pro pass the next time they open Buraq.",
                                        style = MaterialTheme.typography.bodyMedium,
                                        color = colors.muted,
                                    )
                                    OutlinedButton(
                                        onClick = {
                                            giftDeliveredTo = null
                                            giftHandle = ""
                                            giftNote = ""
                                            giftCheck = null
                                        },
                                        shape = RoundedCornerShape(12.dp),
                                    ) {
                                        Text("Send another gift", maxLines = 1, softWrap = false)
                                    }
                                },
                            )
                        }

                        if (monthlyCents != null || yearlyCents != null) {
                            PeriodSelectorBand(
                                period = period,
                                monthlyCents = monthlyCents,
                                yearlyCents = yearlyCents,
                                currency = currency,
                                savingsPct = yearlySavingsPct,
                                onSelect = { period = it },
                            )
                        }

                        SurfaceCard {
                            Text("RECIPIENT", style = MaterialTheme.typography.labelSmall, color = colors.subtle)
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                OutlinedTextField(
                                    value = giftHandle,
                                    onValueChange = {
                                        giftHandle = it
                                        giftCheck = null
                                        errorMsg = null
                                    },
                                    label = { Text("Recipient @handle") },
                                    singleLine = true,
                                    keyboardOptions = HandleKeyboard,
                                    modifier = Modifier.weight(1f),
                                    shape = RoundedCornerShape(14.dp),
                                )
                                OutlinedButton(
                                    onClick = {
                                        errorMsg = null
                                        giftChecking = true
                                        repo.checkGiftHandle(giftHandle) { res ->
                                            giftChecking = false
                                            res.onSuccess { info ->
                                                giftCheck = info
                                                if (!info.eligible) {
                                                    errorMsg = info.reason ?: "That handle cannot receive a gift right now."
                                                }
                                            }.onFailure { err ->
                                                errorMsg = err.readable("Could not verify handle.")
                                            }
                                        }
                                    },
                                    enabled = !giftChecking && giftHandle.trim().removePrefix("@").length >= 3,
                                    shape = RoundedCornerShape(14.dp),
                                    modifier = Modifier.height(54.dp),
                                ) {
                                    if (giftChecking) {
                                        SmoothSpinner(size = 16.dp, color = colors.accent)
                                    } else {
                                        Text("Check", maxLines = 1, softWrap = false)
                                    }
                                }
                            }

                            AnimatedVisibility(visible = giftCheck?.eligible == true) {
                                giftCheck?.let { check ->
                                    Surface(
                                        shape = RoundedCornerShape(12.dp),
                                        color = colors.lit,
                                        modifier = Modifier.fillMaxWidth(),
                                    ) {
                                        Row(
                                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                                        ) {
                                            Icon(Icons.Outlined.CheckCircle, contentDescription = null, tint = colors.accent, modifier = Modifier.size(18.dp))
                                            Text(
                                                text = if (check.stacks) {
                                                    "@${check.handle ?: giftHandle.trim().removePrefix("@")} is eligible · extends their Pro pass."
                                                } else {
                                                    "@${check.handle ?: giftHandle.trim().removePrefix("@")} is ready to receive Pro."
                                                },
                                                style = MaterialTheme.typography.bodySmall,
                                                color = colors.ink,
                                            )
                                        }
                                    }
                                }
                            }

                            OutlinedTextField(
                                value = giftNote,
                                onValueChange = { if (it.length <= 140) giftNote = it },
                                label = { Text("Optional note (up to 140 chars)") },
                                maxLines = 3,
                                modifier = Modifier.fillMaxWidth(),
                                shape = RoundedCornerShape(14.dp),
                            )

                            if (account != null) {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Column(modifier = Modifier.weight(1f).padding(end = 12.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                        Text("Show my handle", style = MaterialTheme.typography.titleSmall, color = colors.ink)
                                        Text("Let them see this gift came from @${account!!.username}.", style = MaterialTheme.typography.bodySmall, color = colors.muted)
                                    }
                                    Switch(checked = giftShowSender, onCheckedChange = { giftShowSender = it })
                                }
                            }

                            Button(
                                onClick = {
                                    errorMsg = null
                                    checkoutBusy = true
                                    repo.startGiftCheckout(
                                        handle = giftHandle,
                                        period = period,
                                        note = giftNote,
                                        showSender = account != null && giftShowSender,
                                    ) { res ->
                                        checkoutBusy = false
                                        res.onSuccess { start ->
                                            activeCheckout = ActiveCheckout(
                                                title = "Gift Pro to @${start.recipientHandle}",
                                                subtitle = if (period == "yearly") "1 year prepaid · no renewal" else "1 month prepaid · no renewal",
                                                transactionId = start.transactionId,
                                                isGift = true,
                                                receiptToken = start.receiptToken,
                                                giftRecipient = start.recipientHandle,
                                            )
                                        }.onFailure { err ->
                                            errorMsg = err.readable("Could not start gift checkout.")
                                        }
                                    }
                                },
                                enabled = !checkoutBusy && !verifyingGift && giftHandle.trim().removePrefix("@").length >= 3,
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .height(52.dp),
                                shape = RoundedCornerShape(14.dp),
                                colors = ButtonDefaults.buttonColors(
                                    containerColor = colors.button,
                                    contentColor = colors.buttonInk,
                                    disabledContainerColor = colors.button.copy(alpha = 0.62f),
                                    disabledContentColor = colors.buttonInk.copy(alpha = 0.85f),
                                ),
                            ) {
                                ButtonLeadingIcon(
                                    loading = checkoutBusy,
                                    icon = Icons.Outlined.CardGiftcard,
                                    tint = colors.buttonInk,
                                    size = 18.dp,
                                )
                                Spacer(Modifier.size(8.dp))
                                Text("Continue to payment", maxLines = 1, softWrap = false)
                            }
                        }
                    }
                }
            }

            Spacer(Modifier.height(16.dp))
        }
    }

    val currentCheckout = activeCheckout
    val env = billing?.environment
    val token = billing?.clientToken
    if (currentCheckout != null && !env.isNullOrBlank() && !token.isNullOrBlank()) {
        PaddleCheckoutBottomSheet(
            title = currentCheckout.title,
            subtitle = currentCheckout.subtitle,
            environment = env,
            clientToken = token,
            transactionId = currentCheckout.transactionId,
            darkTheme = colors.isDark,
            onCompleted = {
                activeCheckout = null
                if (currentCheckout.isGift) {
                    verifyingGift = true
                    repo.pollGiftUntilActive(currentCheckout.transactionId, currentCheckout.receiptToken) { res ->
                        verifyingGift = false
                        res.onSuccess { info ->
                            val target = currentCheckout.giftRecipient ?: giftHandle.trim().removePrefix("@")
                            when (info.state) {
                                "active", "delivered", "completed" -> {
                                    giftDeliveredTo = target
                                    repo.showMessage("Pro gift delivered to @$target")
                                }
                                "pending" -> {
                                    giftDeliveredTo = target
                                    repo.showMessage("Pro gift scheduled for @$target after their current Pro period")
                                }
                                "canceled", "cancelled" -> {
                                    errorMsg = "Gift checkout was cancelled. No gift was sent."
                                }
                                else -> {
                                    errorMsg = "Payment is still being confirmed. The gift will activate once payment verification finishes."
                                }
                            }
                        }.onFailure { err ->
                            errorMsg = err.readable("Could not verify gift payment yet. Check again in a moment.")
                        }
                    }
                } else {
                    verifyingPro = true
                    repo.pollBillingUntilPro { res ->
                        verifyingPro = false
                        if (res.getOrNull() == true) {
                            proJustActivated = true
                            repo.showMessage("Welcome to Buraq Pro")
                        } else {
                            repo.showMessage("Payment received. Pro will finish activating shortly.")
                        }
                    }
                }
            },
            onDismiss = {
                activeCheckout = null
                repo.refreshBilling()
            },
        )
    }
}

@Composable
private fun ProActiveTicket(
    username: String,
    proUntil: String?,
    proJustActivated: Boolean,
    proTier: PlanLimitInfo?,
    canManage: Boolean,
    portalBusy: Boolean,
    giftsEnabled: Boolean,
    onManageBilling: () -> Unit,
    onGiftClick: () -> Unit,
) {
    val colors = BuraqThemeTokens.colors
    TicketCard(
        header = {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(Icons.Outlined.CheckCircle, contentDescription = null, tint = colors.accent, modifier = Modifier.size(20.dp))
                Text(
                    text = if (proJustActivated) "PRO PASS ACTIVATED" else "PRO ACTIVE",
                    style = MaterialTheme.typography.labelSmall,
                    color = colors.accent,
                )
            }
            Text(
                text = "@$username",
                style = MaterialTheme.typography.headlineLarge,
                color = colors.brand,
            )
            Text(
                text = if (!proUntil.isNullOrBlank()) {
                    "Thank you for keeping Buraq independent and ad-free. Active through ${proUntil.take(10)}."
                } else {
                    "Thank you for keeping Buraq independent and ad-free. Every Pro limit and priority lane is active on this account."
                },
                style = MaterialTheme.typography.bodyMedium,
                color = colors.muted,
            )
        },
        stub = {
            proTier?.let { p ->
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    PlanMiniStat("Per link", Formatters.bytes(p.maxTransferBytes.toLong()))
                    PlanMiniStat("Expiry", Formatters.ttlMinutes(p.maxTtlMinutes.toInt()))
                    PlanMiniStat("Active space", Formatters.bytes(p.liveBytes.toLong()))
                }
            }
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                if (canManage) {
                    Button(
                        onClick = onManageBilling,
                        enabled = !portalBusy,
                        modifier = Modifier.weight(1f).height(48.dp),
                        shape = RoundedCornerShape(14.dp),
                        colors = ButtonDefaults.buttonColors(
                            containerColor = colors.button,
                            contentColor = colors.buttonInk,
                        ),
                    ) {
                        ButtonLeadingIcon(loading = portalBusy, tint = colors.buttonInk, size = 16.dp)
                        if (portalBusy) Spacer(Modifier.size(6.dp))
                        Text("Manage billing", maxLines = 1, softWrap = false)
                    }
                }
                if (giftsEnabled) {
                    OutlinedButton(
                        onClick = onGiftClick,
                        modifier = Modifier.weight(1f).height(48.dp),
                        shape = RoundedCornerShape(14.dp),
                    ) {
                        Icon(Icons.Outlined.CardGiftcard, contentDescription = null, modifier = Modifier.size(17.dp))
                        Spacer(Modifier.size(6.dp))
                        Text("Gift Pro", maxLines = 1, softWrap = false)
                    }
                }
            }
        },
    )
}

@Composable
private fun PlanMiniStat(label: String, value: String) {
    val colors = BuraqThemeTokens.colors
    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
        Text(label, style = MaterialTheme.typography.bodySmall, color = colors.subtle)
        Text(value, style = MaterialTheme.typography.titleMedium, color = colors.ink)
    }
}

@Composable
private fun PeriodSelectorBand(
    period: String,
    monthlyCents: Long?,
    yearlyCents: Long?,
    currency: String,
    savingsPct: Int?,
    onSelect: (String) -> Unit,
) {
    val colors = BuraqThemeTokens.colors
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 18.dp),
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        if (monthlyCents != null) {
            PeriodCard(
                label = "Monthly",
                price = Formatters.priceCents(monthlyCents, currency),
                cadence = "per month",
                badge = null,
                selected = period == "monthly",
                onClick = { onSelect("monthly") },
                modifier = Modifier.weight(1f),
            )
        }
        if (yearlyCents != null) {
            val perMonth = yearlyCents / 12L
            PeriodCard(
                label = "Yearly",
                price = Formatters.priceCents(yearlyCents, currency),
                cadence = "${Formatters.priceCents(perMonth, currency)}/mo billed yearly",
                badge = savingsPct?.takeIf { it > 0 }?.let { "SAVE $it%" },
                selected = period == "yearly",
                onClick = { onSelect("yearly") },
                modifier = Modifier.weight(1f),
            )
        }
    }
}

@Composable
private fun PeriodCard(
    label: String,
    price: String,
    cadence: String,
    badge: String?,
    selected: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = BuraqThemeTokens.colors
    Surface(
        shape = RoundedCornerShape(16.dp),
        color = if (selected) colors.lit else colors.surface,
        border = BorderStroke(
            width = if (selected) 1.5.dp else 1.dp,
            color = if (selected) colors.accent else colors.line,
        ),
        modifier = modifier.clickable(onClick = onClick),
    ) {
        Column(
            modifier = Modifier.padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = label,
                    style = MaterialTheme.typography.titleSmall,
                    color = if (selected) colors.accent else colors.ink,
                )
                if (badge != null) {
                    Surface(
                        shape = RoundedCornerShape(8.dp),
                        color = colors.accent,
                    ) {
                        Text(
                            text = badge,
                            style = MaterialTheme.typography.labelSmall,
                            color = colors.buttonInk,
                            modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
                        )
                    }
                }
            }
            Text(
                text = price,
                style = MaterialTheme.typography.headlineSmall,
                color = colors.brand,
            )
            Text(
                text = cadence,
                style = MaterialTheme.typography.bodySmall,
                color = colors.muted,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
private fun PlanComparisonSection(
    free: PlanLimitInfo,
    pro: PlanLimitInfo,
    guest: PlanLimitInfo?,
) {
    val colors = BuraqThemeTokens.colors

    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        MobileSectionLabel("Compare plans")
        MobileSection(padded = false) {
            // Header row
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(colors.zone.copy(alpha = 0.6f))
                    .padding(horizontal = 18.dp, vertical = 12.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = "FEATURE",
                    style = MaterialTheme.typography.labelSmall,
                    color = colors.subtle,
                    modifier = Modifier.weight(1.45f),
                )
                Text(
                    text = "FREE",
                    style = MaterialTheme.typography.labelSmall,
                    color = colors.muted,
                    textAlign = TextAlign.End,
                    modifier = Modifier.weight(0.8f),
                )
                Text(
                    text = "PRO",
                    style = MaterialTheme.typography.labelSmall,
                    color = colors.accent,
                    textAlign = TextAlign.End,
                    modifier = Modifier.weight(0.85f),
                )
            }
            HorizontalDivider(color = colors.line)

            ComparisonRow(
                icon = Icons.Outlined.CloudUpload,
                title = "Max transfer size",
                freeVal = Formatters.bytes(free.maxTransferBytes.toLong()),
                proVal = Formatters.bytes(pro.maxTransferBytes.toLong()),
            )
            ComparisonRow(
                icon = Icons.Outlined.Schedule,
                title = "Link lifetime",
                freeVal = Formatters.ttlMinutes(free.maxTtlMinutes.toInt()),
                proVal = Formatters.ttlMinutes(pro.maxTtlMinutes.toInt()),
            )
            ComparisonRow(
                icon = Icons.Outlined.Storage,
                title = "Active sharing space",
                freeVal = Formatters.bytes(free.liveBytes.toLong()),
                proVal = Formatters.bytes(pro.liveBytes.toLong()),
            )
            ComparisonRow(
                icon = Icons.Outlined.Download,
                title = "Downloads per link",
                freeVal = if (free.maxDownloads.toInt() >= Formatters.UNLIMITED_DOWNLOADS) {
                    "No limit"
                } else {
                    String.format(java.util.Locale.US, "%,d", free.maxDownloads.toInt())
                },
                proVal = if (pro.maxDownloads.toInt() >= Formatters.UNLIMITED_DOWNLOADS) {
                    "No limit"
                } else {
                    String.format(java.util.Locale.US, "%,d", pro.maxDownloads.toInt())
                },
            )
            ComparisonRow(
                icon = Icons.Outlined.Inbox,
                title = "Inbox delivery",
                freeVal = "Own devices",
                proVal = "Any @handle",
            )
            ComparisonRow(
                icon = Icons.Outlined.Bolt,
                title = "Busy-time lane",
                freeVal = "Standard",
                proVal = "Priority lane",
            )
            ComparisonRow(
                icon = Icons.Outlined.VerifiedUser,
                title = "Human checks",
                freeVal = "First week",
                proVal = "Never",
                showDivider = false,
            )
        }

        if (guest != null) {
            Text(
                text = "Without an account (Guest): up to ${Formatters.bytes(guest.maxTransferBytes.toLong())} per link, ${Formatters.ttlMinutes(guest.maxTtlMinutes.toInt())} lifetime, ${Formatters.downloadsLabel(guest.maxDownloads.toInt())}. Every plan gets end-to-end encryption and Nearby Wi-Fi transfers.",
                style = MaterialTheme.typography.bodySmall,
                color = colors.muted,
                modifier = Modifier.padding(horizontal = 18.dp, vertical = 2.dp),
            )
        }
    }
}

@Composable
private fun ComparisonRow(
    icon: ImageVector,
    title: String,
    freeVal: String,
    proVal: String,
    showDivider: Boolean = true,
) {
    val colors = BuraqThemeTokens.colors
    Column {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 18.dp, vertical = 13.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(
                modifier = Modifier.weight(1.45f),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Icon(
                    imageVector = icon,
                    contentDescription = null,
                    tint = colors.muted,
                    modifier = Modifier.size(18.dp),
                )
                Text(
                    text = title,
                    style = MaterialTheme.typography.titleSmall,
                    color = colors.ink,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            Text(
                text = freeVal,
                style = MaterialTheme.typography.bodySmall,
                color = colors.muted,
                textAlign = TextAlign.End,
                modifier = Modifier.weight(0.8f),
            )
            Text(
                text = proVal,
                style = MaterialTheme.typography.labelLarge,
                color = colors.accent,
                textAlign = TextAlign.End,
                modifier = Modifier.weight(0.85f),
            )
        }
        if (showDivider) {
            HorizontalDivider(color = colors.line, modifier = Modifier.padding(start = 46.dp))
        }
    }
}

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
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Key
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import fly.buraq.android.core.BuraqRepository
import fly.buraq.android.core.Formatters
import fly.buraq.android.core.readable
import fly.buraq.android.platform.CustomTabsHelper
import fly.buraq.android.platform.PaddleCheckoutBottomSheet
import fly.buraq.android.ui.components.HandleKeyboard
import fly.buraq.android.ui.components.SmoothSpinner
import fly.buraq.android.ui.fold.DeskButton
import fly.buraq.android.ui.fold.DeskChoose
import fly.buraq.android.ui.fold.DeskField
import fly.buraq.android.ui.fold.DeskGroup
import fly.buraq.android.ui.fold.DeskLine
import fly.buraq.android.ui.fold.DeskLink
import fly.buraq.android.ui.fold.DeskPage
import fly.buraq.android.ui.fold.DeskProblem
import fly.buraq.android.ui.fold.DeskRow
import fly.buraq.android.ui.fold.DeskSheet
import fly.buraq.android.ui.fold.DeskSwitch
import fly.buraq.android.ui.fold.DeskWait
import fly.buraq.android.ui.fold.DeskWords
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

    fun subscribe(price: String?) {
        errorMsg = null
        checkoutBusy = true
        repo.startCheckout(period) { res ->
            checkoutBusy = false
            res.onSuccess { txnId ->
                if (txnId != null) {
                    activeCheckout = ActiveCheckout(
                        title = "Subscribe to Buraq Pro",
                        subtitle = price ?: if (period == "yearly") "Yearly plan" else "Monthly plan",
                        transactionId = txnId,
                        isGift = false,
                    )
                } else {
                    verifyingPro = true
                    repo.pollBillingUntilPro { poll ->
                        verifyingPro = false
                        if (poll.getOrNull() == true) proJustActivated = true
                    }
                }
            }.onFailure { err -> errorMsg = err.readable("Could not start checkout.") }
        }
    }

    fun manage() {
        portalBusy = true
        errorMsg = null
        repo.openBillingPortal { res ->
            portalBusy = false
            res.onSuccess { url -> CustomTabsHelper.open(context, url, colors.isDark) }
                .onFailure { errorMsg = it.readable("Could not open billing portal.") }
        }
    }

    fun checkGift() {
        errorMsg = null
        giftChecking = true
        repo.checkGiftHandle(giftHandle) { res ->
            giftChecking = false
            res.onSuccess { info ->
                giftCheck = info
                if (!info.eligible) errorMsg = info.reason ?: "That handle cannot receive a gift right now."
            }.onFailure { err -> errorMsg = err.readable("Could not verify handle.") }
        }
    }

    fun give() {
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
                    subtitle = if (period == "yearly") "1 year, paid once" else "1 month, paid once",
                    transactionId = start.transactionId,
                    isGift = true,
                    receiptToken = start.receiptToken,
                    giftRecipient = start.recipientHandle,
                )
            }.onFailure { err -> errorMsg = err.readable("Could not start gift checkout.") }
        }
    }

    val price: @Composable () -> Unit = {
        if (monthlyCents != null || yearlyCents != null) {
            Price(period, monthlyCents, yearlyCents, currency, yearlySavingsPct) { period = it }
        }
    }

    DeskPage("Pro", onBack = onBack) {
        if (giftsEnabled) {
            DeskChoose(
                options = PlansTab.entries,
                value = mode,
                onChange = {
                    errorMsg = null
                    mode = it
                },
                modifier = Modifier.padding(horizontal = 18.dp),
            ) { it.label }
        }

        errorMsg?.let { Column(Modifier.padding(horizontal = 18.dp)) { DeskProblem(it, null) } }

        AnimatedContent(
            targetState = mode,
            transitionSpec = {
                fadeIn(tween(200, easing = FastOutSlowInEasing)).togetherWith(fadeOut(tween(110, easing = FastOutSlowInEasing)))
            },
            label = "plansMode",
        ) { currentMode ->
            Column(verticalArrangement = Arrangement.spacedBy(34.dp)) {
                if (currentMode == PlansTab.SELF) {
                    if (verifyingPro) DeskWait("Payment received, raising your limits")
                    if (isPro) {
                        DeskSheet {
                            val paper = BuraqThemeTokens.colors
                            Text(
                                text = if (proJustActivated) "Welcome to Pro" else "You have Pro",
                                style = MaterialTheme.typography.displaySmall,
                                color = paper.ink,
                            )
                            val until = account?.proUntil
                            Text(
                                text = "Thank you, @${account!!.username}. You keep Buraq free for everyone else." +
                                    if (until.isNullOrBlank()) "" else " Active until ${until.take(10)}.",
                                style = MaterialTheme.typography.bodyLarge,
                                color = paper.muted,
                                modifier = Modifier.padding(top = 8.dp),
                            )
                            if (billing?.canManage == true) {
                                DeskButton("Manage billing", ::manage, Modifier.fillMaxWidth().padding(top = 22.dp), busy = portalBusy)
                            }
                            if (giftsEnabled) {
                                DeskButton(
                                    text = "Give Pro to someone",
                                    onClick = { mode = PlansTab.GIFT },
                                    modifier = Modifier.fillMaxWidth().padding(top = 10.dp),
                                    quiet = true,
                                )
                            }
                        }
                    } else {
                        DeskSheet {
                            val paper = BuraqThemeTokens.colors
                            Text("Bigger files, longer links", style = MaterialTheme.typography.headlineSmall, color = paper.ink)
                            Text(
                                text = "Pro is also what pays for the servers behind every free transfer.",
                                style = MaterialTheme.typography.bodyLarge,
                                color = paper.muted,
                                modifier = Modifier.padding(top = 6.dp, bottom = 16.dp),
                            )
                            price()
                            if (account == null) {
                                DeskButton(
                                    text = "Sign in with passkey",
                                    onClick = { if (activity != null) repo.signInWithPasskey(activity) else onOpenAccount() },
                                    modifier = Modifier.fillMaxWidth().padding(top = 22.dp),
                                    icon = Icons.Outlined.Key,
                                    busy = authBusy,
                                )
                                Text(
                                    text = "Pro belongs to an account, so it works on all your devices. No email needed.",
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = paper.muted,
                                    modifier = Modifier.padding(top = 12.dp),
                                )
                                DeskLink("Create a free account", onOpenAccount)
                            } else {
                                val label = when (period) {
                                    "yearly" -> yearlyCents?.let { "${Formatters.priceCents(it, currency)} a year" }
                                    else -> monthlyCents?.let { "${Formatters.priceCents(it, currency)} a month" }
                                }
                                val canCheckout = billing?.enabled == true && !billing?.clientToken.isNullOrBlank()
                                DeskButton(
                                    text = "Get Pro",
                                    onClick = { subscribe(label) },
                                    modifier = Modifier.fillMaxWidth().padding(top = 22.dp),
                                    enabled = !verifyingPro && canCheckout,
                                    busy = checkoutBusy,
                                )
                                Text(
                                    text = if (canCheckout) {
                                        "Cancel whenever you like. Paddle takes the payment."
                                    } else {
                                        "Checking whether payments are open."
                                    },
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = paper.muted,
                                    modifier = Modifier.padding(top = 12.dp),
                                )
                            }
                        }
                    }
                    if (freeTier != null && proTier != null) Comparison(freeTier, proTier, guestTier)
                } else {
                    if (verifyingGift) DeskWait("Payment received, delivering your gift")
                    val recipient = giftDeliveredTo
                    if (recipient != null) {
                        DeskSheet {
                            Text("@$recipient has Pro now", style = MaterialTheme.typography.headlineSmall, color = BuraqThemeTokens.colors.ink)
                            Text(
                                text = "They will see your gift the next time they open Buraq.",
                                style = MaterialTheme.typography.bodyLarge,
                                color = BuraqThemeTokens.colors.muted,
                                modifier = Modifier.padding(top = 6.dp, bottom = 20.dp),
                            )
                            DeskButton(
                                text = "Give another",
                                onClick = {
                                    giftDeliveredTo = null
                                    giftHandle = ""
                                    giftNote = ""
                                    giftCheck = null
                                },
                                modifier = Modifier.fillMaxWidth(),
                                quiet = true,
                            )
                        }
                    } else {
                        DeskSheet {
                            val paper = BuraqThemeTokens.colors
                            val ready = giftHandle.trim().removePrefix("@").length >= 3
                            Text("Give someone Pro", style = MaterialTheme.typography.headlineSmall, color = paper.ink)
                            Text(
                                text = "You pay once and it never renews. Their limits go up right away.",
                                style = MaterialTheme.typography.bodyLarge,
                                color = paper.muted,
                                modifier = Modifier.padding(top = 6.dp, bottom = 16.dp),
                            )
                            price()
                            DeskField(
                                value = giftHandle,
                                onValue = {
                                    giftHandle = it
                                    giftCheck = null
                                    errorMsg = null
                                },
                                label = "Their @handle",
                                modifier = Modifier.padding(top = 14.dp),
                                keyboard = HandleKeyboard,
                                onDone = { if (ready && !giftChecking) checkGift() },
                                trailing = {
                                    if (giftChecking) {
                                        SmoothSpinner(size = 18.dp, color = paper.accent)
                                    } else {
                                        DeskLink("Check", ::checkGift, enabled = ready)
                                    }
                                },
                            )
                            AnimatedVisibility(visible = giftCheck?.eligible == true) {
                                val name = giftCheck?.handle ?: giftHandle.trim().removePrefix("@")
                                Text(
                                    text = if (giftCheck?.stacks == true) {
                                        "@$name already has Pro, so this adds to it."
                                    } else {
                                        "@$name can receive it."
                                    },
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = paper.accent,
                                    modifier = Modifier.padding(top = 8.dp),
                                )
                            }
                            DeskField(
                                value = giftNote,
                                onValue = { if (it.length <= 140) giftNote = it },
                                label = "A note, if you like",
                                modifier = Modifier.padding(top = 8.dp),
                                lines = 3,
                            )
                            if (giftNote.length > 100) {
                                Text("${140 - giftNote.length} left", style = MaterialTheme.typography.bodySmall, color = paper.muted)
                            }
                            if (account != null) {
                                DeskRow(
                                    Modifier
                                        .padding(top = 12.dp)
                                        .toggleable(giftShowSender, role = Role.Switch) { giftShowSender = it },
                                ) {
                                    DeskWords("Say it is from me", "They see @${account!!.username}.")
                                    DeskSwitch(giftShowSender)
                                }
                            }
                            DeskButton(
                                text = "Continue to payment",
                                onClick = ::give,
                                modifier = Modifier.fillMaxWidth().padding(top = 22.dp),
                                enabled = !verifyingGift && ready,
                                busy = checkoutBusy,
                            )
                        }
                    }
                }
            }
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

/** What it costs, large, and how often. */
@Composable
private fun Price(period: String, monthlyCents: Long?, yearlyCents: Long?, currency: String, savingsPct: Int?, onSelect: (String) -> Unit) {
    val colors = BuraqThemeTokens.colors
    val offers = listOfNotNull("monthly".takeIf { monthlyCents != null }, "yearly".takeIf { yearlyCents != null })
    AnimatedContent(
        targetState = period,
        transitionSpec = {
            val up = if (targetState == "yearly") 1 else -1
            (slideInVertically(tween(260)) { it * up / 2 } + fadeIn(tween(200)))
                .togetherWith(slideOutVertically(tween(200)) { -it * up / 2 } + fadeOut(tween(120)))
        },
        label = "price",
    ) { shown ->
        val yearly = shown == "yearly" && yearlyCents != null
        val cents = if (yearly) yearlyCents else monthlyCents ?: yearlyCents
        Row(verticalAlignment = Alignment.Bottom, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(cents?.let { Formatters.priceCents(it, currency) }.orEmpty(), style = MaterialTheme.typography.displaySmall, color = colors.ink)
            Text(
                text = if (yearly) "a year" else "a month",
                style = MaterialTheme.typography.titleMedium,
                color = colors.ink,
                modifier = Modifier.padding(bottom = 7.dp),
            )
        }
    }
    if (offers.size > 1) {
        DeskChoose(
            options = offers,
            value = period,
            onChange = onSelect,
            modifier = Modifier.padding(top = 4.dp),
            about = {
                if (it == "yearly") {
                    savingsPct?.takeIf { pct -> pct > 0 }?.let { pct -> "$pct% less" }
                } else {
                    "Stop any month"
                }
            },
        ) { if (it == "yearly") "Yearly" else "Monthly" }
    }
}

/** What each plan allows, side by side. Pro is set larger because it is what is being weighed up. */
@Composable
private fun Comparison(free: PlanLimitInfo, pro: PlanLimitInfo, guest: PlanLimitInfo?) {
    val colors = BuraqThemeTokens.colors
    fun downloads(tier: PlanLimitInfo) =
        if (tier.maxDownloads.toInt() >= Formatters.UNLIMITED_DOWNLOADS) "No limit" else "%,d".format(java.util.Locale.US, tier.maxDownloads.toInt())
    DeskGroup("What changes") {
        for ((name, was, now) in listOf(
            Triple("Largest link", Formatters.bytes(free.maxTransferBytes.toLong()), Formatters.bytes(pro.maxTransferBytes.toLong())),
            Triple("Links stay open", Formatters.ttlMinutes(free.maxTtlMinutes.toInt()), Formatters.ttlMinutes(pro.maxTtlMinutes.toInt())),
            Triple("Open at once", Formatters.bytes(free.liveBytes.toLong()), Formatters.bytes(pro.liveBytes.toLong())),
            Triple("Downloads per link", downloads(free), downloads(pro)),
            Triple("Send to an inbox", "Your own devices", "Any @handle"),
            Triple("When it is busy", "Standard", "You go first"),
            Triple("Human checks", "In your first week", "Never"),
        )) {
            DeskLine(name, "Free: $was") {
                Text(now, style = MaterialTheme.typography.titleLarge, color = colors.ink, textAlign = TextAlign.End)
            }
        }
        if (guest != null) {
            Text(
                text = "With no account: up to ${Formatters.bytes(guest.maxTransferBytes.toLong())} per link, open for " +
                    "${Formatters.ttlMinutes(guest.maxTtlMinutes.toInt())}, ${Formatters.downloadsLabel(guest.maxDownloads.toInt())}. " +
                    "Encryption and Nearby are the same for everyone.",
                style = MaterialTheme.typography.bodyMedium,
                color = colors.muted,
                modifier = Modifier.padding(horizontal = 18.dp, vertical = 14.dp),
            )
        }
    }
}

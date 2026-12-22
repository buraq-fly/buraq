// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.ui.screens

import android.app.Activity
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Devices
import androidx.compose.material.icons.outlined.Download
import androidx.compose.material.icons.outlined.Key
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.drawscope.withTransform
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import fly.buraq.android.core.BuraqRepository
import fly.buraq.android.core.Formatters
import fly.buraq.android.core.GuideCues
import fly.buraq.android.ui.fold.DeskAsk
import fly.buraq.android.ui.fold.DeskButton
import fly.buraq.android.ui.fold.DeskDrawer
import fly.buraq.android.ui.fold.DeskGroup
import fly.buraq.android.ui.fold.DeskLink
import fly.buraq.android.ui.fold.DeskPage
import fly.buraq.android.ui.fold.DeskPick
import fly.buraq.android.ui.fold.DeskProblem
import fly.buraq.android.ui.fold.DeskRow
import fly.buraq.android.ui.fold.DeskSheet
import fly.buraq.android.ui.fold.DeskTitle
import fly.buraq.android.ui.fold.DeskWait
import fly.buraq.android.ui.fold.EmptyPlace
import fly.buraq.android.ui.fold.LocalFoldColors
import fly.buraq.android.ui.fold.drawSeal
import fly.buraq.android.ui.fold.landing
import fly.buraq.android.ui.guide.RegisterGuideCue
import fly.buraq.android.ui.guide.guideTarget
import fly.buraq.android.ui.theme.BuraqThemeTokens
import fly.buraq.android.ui.theme.PaperColors
import kotlinx.coroutines.launch
import uniffi.buraq_mobile.InboxDeviceInfo
import uniffi.buraq_mobile.InboxItemInfo

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun InboxScreen(
    repo: BuraqRepository,
    onOpenReceiveLink: (String) -> Unit,
    onOpenAccount: () -> Unit,
) {
    val colors = BuraqThemeTokens.colors
    val activity = LocalContext.current as? Activity
    val account by repo.account.collectAsState()
    val snapshot by repo.inbox.collectAsState()
    val inboxError by repo.inboxError.collectAsState()
    val devices by repo.inboxDevices.collectAsState()
    val inboxEnrolling by repo.inboxEnrolling.collectAsState()

    var refreshing by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    var selectedItem by remember { mutableStateOf<InboxItemInfo?>(null) }
    var showPrivacySheet by remember { mutableStateOf(false) }
    var blockHandle by remember { mutableStateOf<String?>(null) }
    var removeDevice by remember { mutableStateOf<InboxDeviceInfo?>(null) }

    val lastHandle by repo.prefs.handle.collectAsState()
    LaunchedEffect(account) {
        if (account != null) repo.refreshInbox()
    }

    val snap = snapshot
    val who = account
    when {
        who == null && lastHandle != null -> return DeskPage("Inbox") {
            Invitation("Your inbox did not load", "Buraq cannot be reached right now. Nothing is lost, it waits for you there.") {
                DeskButton("Try again", repo::refreshAccount, Modifier.fillMaxWidth())
            }
        }

        who == null -> return DeskPage("Inbox") {
            Invitation(
                title = "An inbox only you can open",
                about = "Send links to your own devices, or receive them from people who know your @handle. What arrives is sealed to your devices.",
            ) {
                DeskButton("Sign in", onOpenAccount, Modifier.fillMaxWidth(), icon = Icons.Outlined.Key)
            }
        }

        snap == null && inboxError != null -> return DeskPage("Inbox") {
            Invitation("Your inbox did not load", inboxError ?: "Check your connection and try again.") {
                DeskButton("Try again", { repo.refreshInbox() }, Modifier.fillMaxWidth())
            }
        }

        snap != null && !snap.enrolled -> return DeskPage("Inbox") {
            Invitation(
                title = "Turn on your inbox here",
                about = "This phone makes a private key that never leaves it, and you confirm with your passkey. What arrived before today stays sealed to your other devices.",
            ) {
                DeskButton(
                    text = "Turn on with passkey",
                    onClick = {
                        if (activity != null) repo.enrollInboxNative(activity) else repo.enrollInboxBrowserFallback()
                    },
                    modifier = Modifier.fillMaxWidth(),
                    icon = Icons.Outlined.Key,
                    busy = inboxEnrolling,
                )
                DeskLink("Approve in the browser instead", repo::enrollInboxBrowserFallback, enabled = !inboxEnrolling)
            }
        }
    }

    PullToRefreshBox(
        isRefreshing = refreshing,
        onRefresh = {
            scope.launch {
                refreshing = true
                try {
                    repo.refreshInboxNow()
                } finally {
                    refreshing = false
                }
            }
        },
        modifier = Modifier.fillMaxSize(),
    ) {
        val items = snap?.items.orEmpty()
        val requests = items.filter { it.state == "request" }
        val arrivals = items.filter { it.state != "request" }

        RegisterGuideCue(
            if (snap != null && snap.enrolled && !showPrivacySheet && selectedItem == null) {
                GuideCues.inboxPrivacy()
            } else {
                null
            },
        )

        LazyColumn(
            modifier = Modifier.fillMaxSize(),
            contentPadding = PaddingValues(bottom = 28.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            item(key = "title") {
                DeskTitle(
                    title = "Inbox",
                    note = "@${who!!.username}" + when (devices.size) {
                        0 -> ""
                        1 -> " on 1 device"
                        else -> " on ${devices.size} devices"
                    },
                ) {
                    IconButton(onClick = { showPrivacySheet = true }, modifier = Modifier.guideTarget("inbox-privacy")) {
                        Icon(Icons.Outlined.Devices, contentDescription = "Privacy and devices", tint = colors.ink)
                    }
                }
            }

            if (snap != null && inboxError != null) {
                item(key = "problem") {
                    Column(Modifier.padding(horizontal = 18.dp)) {
                        DeskProblem("Could not refresh your inbox", "This is what was here before. Pull down to try again.")
                    }
                }
            }

            if (requests.isNotEmpty()) {
                item(key = "requests") {
                    DeskGroup(
                        title = if (requests.size == 1) "1 new sender" else "${requests.size} new senders",
                        about = "You have not approved them yet.",
                        modifier = Modifier.padding(top = 10.dp),
                    ) {}
                }
                itemsIndexed(requests, key = { _, it -> it.deliveryId }) { i, item ->
                    LetterRow(item, Modifier.animateItem().landing(i)) { selectedItem = item }
                }
            }

            if (snap == null) {
                item(key = "wait") { DeskWait("Looking for letters") }
            } else if (items.isEmpty()) {
                item(key = "empty") {
                    EmptyPlace(Modifier.padding(horizontal = 18.dp, vertical = 10.dp)) {
                        Text("No letters yet", style = MaterialTheme.typography.headlineSmall, color = colors.ink)
                        Text(
                            "Files sent to your devices or to @${who!!.username} land here. Nothing downloads until you open it.",
                            style = MaterialTheme.typography.bodyLarge,
                            color = colors.muted,
                        )
                    }
                }
            } else if (arrivals.isNotEmpty()) {
                if (requests.isNotEmpty()) {
                    item(key = "arrivals") { DeskGroup("Arrived", Modifier.padding(top = 18.dp)) {} }
                }
                itemsIndexed(arrivals, key = { _, it -> it.deliveryId }) { i, item ->
                    LetterRow(item, Modifier.animateItem().landing(i)) {
                        if (!item.read) repo.markInboxRead(item.deliveryId)
                        selectedItem = item
                    }
                }
            }
        }
    }

    selectedItem?.let { item ->
        LetterDrawer(
            item = item,
            onReceive = { link ->
                selectedItem = null
                onOpenReceiveLink(link)
            },
            onAccept = {
                repo.acceptInboxSender(item.deliveryId)
                selectedItem = null
            },
            onDismissItem = {
                repo.dismissInboxItem(item.deliveryId)
                selectedItem = null
            },
            onBlock = {
                blockHandle = item.senderHandle
                selectedItem = null
            },
            onClose = { selectedItem = null },
        )
    }

    if (showPrivacySheet) {
        PrivacyDrawer(
            policy = snap?.policy ?: "requests",
            devices = devices,
            onSetPolicy = repo::setInboxPolicy,
            onRevokeDevice = { removeDevice = it },
            onDismiss = { showPrivacySheet = false },
        )
    }

    blockHandle?.let { handle ->
        DeskAsk(
            title = "Block @$handle?",
            text = "They can no longer deliver to your inbox.",
            confirm = "Block",
            onConfirm = { repo.blockInboxSender(handle) },
            onClose = { blockHandle = null },
        )
    }

    removeDevice?.let { dev ->
        DeskAsk(
            title = if (dev.isThisDevice) "Remove this phone?" else "Remove ${dev.label}?",
            text = "New deliveries can no longer be opened there until it is set up again.",
            confirm = "Remove",
            onConfirm = { repo.revokeInboxDevice(dev.deviceId) },
            onClose = { removeDevice = null },
        )
    }
}

/** One sheet that says what this place is for and how to begin. */
@Composable
private fun Invitation(title: String, about: String, actions: @Composable () -> Unit) = DeskSheet {
    val colors = BuraqThemeTokens.colors
    Text(title, style = MaterialTheme.typography.headlineSmall, color = colors.ink)
    Text(about, style = MaterialTheme.typography.bodyLarge, color = colors.muted, modifier = Modifier.padding(top = 8.dp, bottom = 22.dp))
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) { actions() }
}

private fun sender(item: InboxItemInfo) = when {
    item.isSelf -> "From your own device"
    item.senderHandle.isBlank() -> "Sender not confirmed"
    else -> "From @${item.senderHandle}"
}

private fun contents(item: InboxItemInfo) =
    item.name ?: if (item.locked) "Locked with a passphrase" else "Sealed to another device"

/** Unread, it is a closed envelope with its wax seal. Read, it is the pale sheet that was inside. */
@Composable
private fun LetterRow(item: InboxItemInfo, modifier: Modifier, onClick: () -> Unit) {
    val fold = LocalFoldColors.current
    val sealed = !item.read
    val ink = if (sealed) fold.onBack else PaperColors.ink
    val quiet = ink.copy(alpha = 0.78f)
    Row(
        modifier = modifier
            .padding(horizontal = 18.dp)
            .fillMaxWidth()
            .background(if (sealed) fold.back else fold.front)
            .drawBehind {
                if (!sealed) return@drawBehind
                val u = density
                // The flap comes down from the right, where the seal holds it.
                val tip = Offset(size.width - 42.dp.toPx(), size.height / 2f)
                val thin = 1.2f * u
                drawLine(fold.crease, Offset(size.width, 0f), tip, thin)
                drawLine(fold.crease, Offset(size.width, size.height), tip, thin)
                withTransform({
                    translate(tip.x, tip.y)
                    scale(0.8f * u, 0.8f * u, Offset.Zero)
                }) { drawSeal(fold) }
            }
            .clickable(role = Role.Button, onClick = onClick)
            .semantics { stateDescription = if (sealed) "Not opened" else "Opened" }
            .heightIn(min = 92.dp)
            .padding(start = 18.dp, end = if (sealed) 78.dp else 18.dp, top = 15.dp, bottom = 15.dp),
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Text(
                text = contents(item),
                style = MaterialTheme.typography.titleLarge,
                color = ink,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(sender(item), style = MaterialTheme.typography.bodyLarge, color = ink, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(
                text = listOfNotNull(
                    item.size?.let { Formatters.bytes(it.toLong()) },
                    Formatters.relativeTime(item.createdUnix.toLong()),
                    item.expiresUnix?.let { Formatters.timeLeft(it.toLong()) },
                    if (item.locked && item.name != null) "passphrase" else null,
                ).joinToString(", "),
                style = MaterialTheme.typography.bodyMedium,
                color = quiet,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
private fun LetterDrawer(
    item: InboxItemInfo,
    onReceive: (String) -> Unit,
    onAccept: () -> Unit,
    onDismissItem: () -> Unit,
    onBlock: () -> Unit,
    onClose: () -> Unit,
) = DeskDrawer(title = contents(item), about = sender(item), onDismiss = onClose) {
    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        item.link?.let { link ->
            DeskButton("Open and download", { onReceive(link) }, Modifier.fillMaxWidth(), icon = Icons.Outlined.Download)
        }
        if (item.state == "request") {
            DeskButton(
                text = if (item.senderHandle.isBlank()) "Approve this delivery" else "Approve @${item.senderHandle}",
                onClick = onAccept,
                modifier = Modifier.fillMaxWidth(),
                quiet = true,
            )
        }
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            DeskLink("Dismiss", onDismissItem)
            if (!item.isSelf && item.senderHandle.isNotBlank()) DeskLink("Block @${item.senderHandle}", onBlock, danger = true)
        }
    }
}

private val Policies = listOf(
    Triple("requests", "People I approve, and requests", "New senders wait quietly until you approve them."),
    Triple("approved_only", "Only people I approved", "Anyone else is turned away."),
    Triple("self_only", "Only my own devices", null),
    Triple("anyone", "Anyone with Pro", "No approval needed."),
    Triple("off", "Nobody", "Your inbox is off."),
)

@Composable
private fun PrivacyDrawer(
    policy: String,
    devices: List<InboxDeviceInfo>,
    onSetPolicy: (String) -> Unit,
    onRevokeDevice: (InboxDeviceInfo) -> Unit,
    onDismiss: () -> Unit,
) = DeskDrawer(title = "Who can reach you", onDismiss = onDismiss) {
    val colors = BuraqThemeTokens.colors
    for ((id, name, about) in Policies) DeskPick(name, about, on = policy == id) { onSetPolicy(id) }

    Text(
        text = "Your devices",
        style = MaterialTheme.typography.titleLarge,
        color = colors.ink,
        modifier = Modifier.padding(top = 26.dp, bottom = 6.dp),
    )
    for (dev in devices) {
        DeskRow(Modifier.padding(vertical = 6.dp)) {
            Column(Modifier.weight(1f)) {
                Text(
                    text = dev.label + if (dev.isThisDevice) " (this phone)" else "",
                    style = MaterialTheme.typography.titleMedium,
                    color = colors.ink,
                )
                Text(dev.clientKind.replaceFirstChar(Char::titlecase), style = MaterialTheme.typography.bodyMedium, color = colors.muted)
                Text(
                    text = dev.fingerprint.take(18) + "…",
                    style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
                    color = colors.muted,
                )
            }
            DeskLink("Remove", { onRevokeDevice(dev) }, danger = true)
        }
    }
}

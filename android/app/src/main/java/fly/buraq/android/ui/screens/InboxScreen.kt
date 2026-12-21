// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.ui.screens

import android.app.Activity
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
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Devices
import androidx.compose.material.icons.outlined.Download
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material.icons.outlined.Shield
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import kotlinx.coroutines.launch
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import fly.buraq.android.core.BuraqRepository
import fly.buraq.android.core.Formatters
import fly.buraq.android.core.GuideCues
import fly.buraq.android.ui.components.ButtonLeadingIcon
import fly.buraq.android.ui.components.ProblemBanner
import fly.buraq.android.ui.components.SmoothSpinner
import fly.buraq.android.ui.components.SurfaceCard
import fly.buraq.android.ui.guide.RegisterGuideCue
import fly.buraq.android.ui.guide.guideTarget
import fly.buraq.android.ui.theme.BuraqThemeTokens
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
    val context = LocalContext.current
    val activity = context as? Activity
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

    LaunchedEffect(account) {
        if (account != null) repo.refreshInbox()
    }

    if (account == null) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            Text(
                text = "Arrivals",
                style = MaterialTheme.typography.displaySmall.copy(fontStyle = FontStyle.Italic),
                color = colors.brand,
                modifier = Modifier.padding(horizontal = 18.dp, vertical = 6.dp),
            )
            SurfaceCard {
                Text(
                    text = "Private encrypted inbox",
                    style = MaterialTheme.typography.titleLarge,
                    color = colors.ink,
                )
                Text(
                    text = "Sign in to send links straight to your other devices or receive private deliveries from @handles.",
                    style = MaterialTheme.typography.bodyMedium,
                    color = colors.muted,
                )
                Button(
                    onClick = onOpenAccount,
                    modifier = Modifier.fillMaxWidth().height(50.dp),
                    shape = RoundedCornerShape(14.dp),
                    colors = ButtonDefaults.buttonColors(
                        containerColor = colors.button,
                        contentColor = colors.buttonInk,
                    ),
                ) {
                    Text("Sign in", maxLines = 1, softWrap = false)
                }
            }
        }
        return
    }

    val snap = snapshot
    if (snap == null && inboxError != null) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            Text(
                text = "Arrivals",
                style = MaterialTheme.typography.displaySmall.copy(fontStyle = FontStyle.Italic),
                color = colors.brand,
                modifier = Modifier.padding(horizontal = 18.dp, vertical = 6.dp),
            )
            SurfaceCard {
                Text(
                    text = "Could not load your inbox",
                    style = MaterialTheme.typography.titleLarge,
                    color = colors.ink,
                )
                Text(
                    text = inboxError ?: "Check your connection and try again.",
                    style = MaterialTheme.typography.bodyMedium,
                    color = colors.muted,
                )
                Button(
                    onClick = { repo.refreshInbox() },
                    modifier = Modifier.fillMaxWidth().height(50.dp),
                    shape = RoundedCornerShape(14.dp),
                    colors = ButtonDefaults.buttonColors(
                        containerColor = colors.button,
                        contentColor = colors.buttonInk,
                    ),
                ) {
                    Text("Try again", maxLines = 1, softWrap = false)
                }
            }
        }
        return
    }

    if (snap != null && !snap.enrolled) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            Text(
                text = "Arrivals",
                style = MaterialTheme.typography.displaySmall.copy(fontStyle = FontStyle.Italic),
                color = colors.brand,
                modifier = Modifier.padding(horizontal = 18.dp, vertical = 6.dp),
            )
            SurfaceCard {
                Icon(Icons.Outlined.Shield, contentDescription = null, tint = colors.accent, modifier = Modifier.size(28.dp))
                Text(
                    text = "Enable Inbox on this phone",
                    style = MaterialTheme.typography.titleLarge,
                    color = colors.ink,
                )
                Text(
                    text = "Creates a private key stored only on this phone and confirms with your passkey right inside the app. Earlier deliveries stay sealed to previous devices.",
                    style = MaterialTheme.typography.bodyMedium,
                    color = colors.muted,
                )
                Button(
                    onClick = {
                        if (activity != null) {
                            repo.enrollInboxNative(activity)
                        } else {
                            repo.enrollInboxBrowserFallback()
                        }
                    },
                    enabled = !inboxEnrolling,
                    modifier = Modifier.fillMaxWidth().height(52.dp),
                    shape = RoundedCornerShape(14.dp),
                    colors = ButtonDefaults.buttonColors(
                        containerColor = colors.button,
                        contentColor = colors.buttonInk,
                        disabledContainerColor = colors.button.copy(alpha = 0.62f),
                        disabledContentColor = colors.buttonInk.copy(alpha = 0.85f),
                    ),
                ) {
                    ButtonLeadingIcon(
                        loading = inboxEnrolling,
                        icon = Icons.Outlined.Shield,
                        tint = colors.buttonInk,
                        size = 18.dp,
                    )
                    Spacer(Modifier.size(8.dp))
                    Text("Enable with passkey", maxLines = 1, softWrap = false)
                }
                TextButton(
                    onClick = repo::enrollInboxBrowserFallback,
                    enabled = !inboxEnrolling,
                    modifier = Modifier.align(Alignment.CenterHorizontally),
                ) {
                    Text("Approve in browser instead", maxLines = 1, softWrap = false)
                }
            }
        }
        return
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
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            item {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(start = 18.dp, end = 10.dp, top = 12.dp, bottom = 4.dp),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Column {
                        Text(
                            text = "Arrivals",
                            style = MaterialTheme.typography.displaySmall.copy(fontStyle = FontStyle.Italic),
                            color = colors.brand,
                        )
                        Text(
                            text = "@${account!!.username}" + when (devices.size) {
                                0 -> ""
                                1 -> " · 1 device"
                                else -> " · ${devices.size} devices"
                            },
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.muted,
                        )
                    }
                    IconButton(
                        onClick = { showPrivacySheet = true },
                        modifier = Modifier.guideTarget("inbox-privacy"),
                    ) {
                        Icon(Icons.Outlined.Devices, contentDescription = "Privacy and devices", tint = colors.ink)
                    }
                }
            }

            if (requests.isNotEmpty()) {
                item {
                    Text(
                        text = "REQUESTS (${requests.size})",
                        style = MaterialTheme.typography.labelSmall,
                        color = colors.accent,
                        modifier = Modifier.padding(start = 18.dp, end = 18.dp, top = 6.dp),
                    )
                }
                items(requests, key = { it.deliveryId }) { item ->
                    Column(modifier = Modifier.animateItem()) {
                        InboxRowCard(item = item, onClick = { selectedItem = item })
                    }
                }
            }

            if (snap != null && inboxError != null) {
                item {
                    ProblemBanner(
                        message = "Could not refresh your inbox.",
                        hint = "Showing what was here before. Pull down to try again.",
                    )
                }
            }

            if (snap == null) {
                item {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(24.dp),
                        horizontalArrangement = Arrangement.Center,
                    ) {
                        SmoothSpinner(size = 22.dp, color = colors.accent)
                    }
                }
            } else if (arrivals.isEmpty() && requests.isEmpty()) {
                item {
                    SurfaceCard {
                        Text(
                            text = "No arrivals yet",
                            style = MaterialTheme.typography.titleMedium,
                            color = colors.ink,
                        )
                        Text(
                            text = "Files sent to your devices or to @${account!!.username} appear here. Nothing downloads until you tap it.",
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.muted,
                        )
                    }
                }
            } else if (arrivals.isNotEmpty()) {
                item {
                    Text(
                        text = "INBOX",
                        style = MaterialTheme.typography.labelSmall,
                        color = colors.subtle,
                        modifier = Modifier.padding(start = 18.dp, end = 18.dp, top = 6.dp),
                    )
                }
                items(arrivals, key = { it.deliveryId }) { item ->
                    Column(modifier = Modifier.animateItem()) {
                        InboxRowCard(
                            item = item,
                            onClick = {
                                if (!item.read) repo.markInboxRead(item.deliveryId)
                                selectedItem = item
                            },
                        )
                    }
                }
            }

            item { Spacer(Modifier.height(16.dp)) }
        }
    }

    selectedItem?.let { item ->
        InboxItemSheet(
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
        InboxPrivacySheet(
            policy = snap?.policy ?: "requests",
            devices = devices,
            onSetPolicy = repo::setInboxPolicy,
            onRevokeDevice = { removeDevice = it },
            onDismiss = { showPrivacySheet = false },
        )
    }

    blockHandle?.let { handle ->
        ConfirmDialog(
            title = "Block @$handle?",
            text = "They can no longer deliver to your inbox.",
            confirm = "Block",
            onConfirm = { repo.blockInboxSender(handle) },
            onClose = { blockHandle = null },
        )
    }

    removeDevice?.let { dev ->
        ConfirmDialog(
            title = if (dev.isThisDevice) "Remove this phone?" else "Remove ${dev.label}?",
            text = "New deliveries can no longer be opened there until it is set up again.",
            confirm = "Remove",
            onConfirm = { repo.revokeInboxDevice(dev.deviceId) },
            onClose = { removeDevice = null },
        )
    }
}

@Composable
private fun ConfirmDialog(
    title: String,
    text: String,
    confirm: String,
    onConfirm: () -> Unit,
    onClose: () -> Unit,
) {
    AlertDialog(
        onDismissRequest = onClose,
        title = { Text(title) },
        text = { Text(text) },
        confirmButton = {
            TextButton(
                onClick = {
                    onClose()
                    onConfirm()
                },
            ) {
                Text(confirm, color = BuraqThemeTokens.colors.error, maxLines = 1, softWrap = false)
            }
        },
        dismissButton = {
            TextButton(onClick = onClose) { Text("Cancel", maxLines = 1, softWrap = false) }
        },
    )
}

@Composable
private fun InboxRowCard(item: InboxItemInfo, onClick: () -> Unit) {
    val colors = BuraqThemeTokens.colors
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(if (!item.read) colors.lit.copy(alpha = 0.4f) else colors.surface)
            .clickable(onClick = onClick),
    ) {
        HorizontalDivider(thickness = 1.dp, color = colors.line)
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 18.dp, vertical = 14.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            if (!item.read) {
                Box(
                    modifier = Modifier
                        .size(8.dp)
                        .clip(CircleShape)
                        .background(colors.accent),
                )
            }
            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(
                    text = when {
                        item.isSelf -> "From your device"
                        item.senderHandle.isBlank() -> "Unconfirmed sender"
                        else -> "@${item.senderHandle}"
                    },
                    style = MaterialTheme.typography.labelMedium,
                    color = colors.accent,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                val itemName = item.name
                Text(
                    text = when {
                        itemName != null -> itemName
                        item.locked -> "Passphrase-protected transfer"
                        else -> "Encrypted for another device"
                    },
                    style = MaterialTheme.typography.titleMedium,
                    color = colors.ink,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    item.size?.let {
                        Text(Formatters.bytes(it.toLong()), style = MaterialTheme.typography.bodySmall, color = colors.muted)
                    }
                    Text(Formatters.relativeTime(item.createdUnix.toLong()), style = MaterialTheme.typography.bodySmall, color = colors.subtle)
                    item.expiresUnix?.let {
                        Text("· ${Formatters.timeLeft(it.toLong())}", style = MaterialTheme.typography.bodySmall, color = colors.subtle)
                    }
                }
            }
            if (item.locked) {
                Icon(Icons.Outlined.Lock, contentDescription = "Locked", tint = colors.muted, modifier = Modifier.size(18.dp))
            }
        }
        HorizontalDivider(thickness = 1.dp, color = colors.line)
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun InboxItemSheet(
    item: InboxItemInfo,
    onReceive: (String) -> Unit,
    onAccept: () -> Unit,
    onDismissItem: () -> Unit,
    onBlock: () -> Unit,
    onClose: () -> Unit,
) {
    val colors = BuraqThemeTokens.colors
    ModalBottomSheet(
        onDismissRequest = onClose,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = colors.surface,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .padding(horizontal = 20.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text(
                text = item.name ?: if (item.locked) "Passphrase-protected transfer" else "Unavailable on this phone",
                style = MaterialTheme.typography.titleLarge,
                color = colors.ink,
            )
            Text(
                text = when {
                    item.isSelf -> "Sent from your own device"
                    item.senderHandle.isBlank() -> "Unconfirmed sender"
                    else -> "Sent by @${item.senderHandle}"
                },
                style = MaterialTheme.typography.bodySmall,
                color = colors.muted,
            )

            item.link?.let { link ->
                Button(
                    onClick = { onReceive(link) },
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(50.dp),
                    shape = RoundedCornerShape(14.dp),
                    colors = ButtonDefaults.buttonColors(
                        containerColor = colors.button,
                        contentColor = colors.buttonInk,
                    ),
                ) {
                    Icon(Icons.Outlined.Download, contentDescription = null, modifier = Modifier.size(18.dp))
                    Spacer(Modifier.size(8.dp))
                    Text("Open & download", maxLines = 1, softWrap = false)
                }
            }

            if (item.state == "request") {
                OutlinedButton(
                    onClick = onAccept,
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(14.dp),
                ) {
                    Text(
                        if (item.senderHandle.isBlank()) "Approve delivery" else "Approve @${item.senderHandle}",
                        maxLines = 1,
                        softWrap = false,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                TextButton(onClick = onDismissItem) { Text("Dismiss", maxLines = 1, softWrap = false) }
                if (!item.isSelf && item.senderHandle.isNotBlank()) {
                    TextButton(onClick = onBlock) {
                        Text(
                            "Block @${item.senderHandle}",
                            color = colors.error,
                            maxLines = 1,
                            softWrap = false,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }
            Spacer(Modifier.height(8.dp))
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun InboxPrivacySheet(
    policy: String,
    devices: List<InboxDeviceInfo>,
    onSetPolicy: (String) -> Unit,
    onRevokeDevice: (InboxDeviceInfo) -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = BuraqThemeTokens.colors
    val policies = listOf(
        "requests" to "Requests",
        "approved_only" to "Approved only",
        "self_only" to "My devices only",
        "anyone" to "Anyone with Pro",
        "off" to "Off",
    )

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = colors.surface,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text("Inbox privacy & devices", style = MaterialTheme.typography.titleLarge, color = colors.ink)
            Text("Who can deliver to your inbox", style = MaterialTheme.typography.labelMedium, color = colors.muted)
            policies.chunked(2).forEach { row ->
                Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    row.forEach { (id, label) ->
                        FilterChip(
                            selected = policy == id,
                            onClick = { onSetPolicy(id) },
                            label = { Text(label, maxLines = 1, softWrap = false, overflow = TextOverflow.Ellipsis) },
                            modifier = Modifier.weight(1f),
                        )
                    }
                }
            }

            HorizontalDivider(color = colors.line)
            Text("Registered devices (${devices.size})", style = MaterialTheme.typography.labelMedium, color = colors.muted)

            devices.forEach { dev ->
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Column(modifier = Modifier.weight(1f)) {
                        Text(
                            text = dev.label + if (dev.isThisDevice) " (this phone)" else "",
                            style = MaterialTheme.typography.titleSmall,
                            color = colors.ink,
                        )
                        Text(
                            text = "${dev.clientKind} · ${dev.fingerprint.take(18)}...",
                            style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
                            color = colors.subtle,
                        )
                    }
                    TextButton(onClick = { onRevokeDevice(dev) }) {
                        Text("Remove", color = colors.error)
                    }
                }
            }
            Spacer(Modifier.height(10.dp))
        }
    }
}

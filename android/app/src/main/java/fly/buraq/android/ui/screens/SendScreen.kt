// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.ui.screens

import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.wrapContentHeight
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.DeleteOutline
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material.icons.outlined.Download
import androidx.compose.material.icons.outlined.FolderZip
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material.icons.outlined.LockOpen
import androidx.compose.material.icons.outlined.PersonAdd
import androidx.compose.material.icons.outlined.PhotoLibrary
import androidx.compose.material.icons.outlined.QrCode2
import androidx.compose.material.icons.outlined.Schedule
import androidx.compose.material.icons.outlined.Share
import androidx.compose.material.icons.outlined.WifiTethering
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import fly.buraq.android.core.BuraqRepository
import fly.buraq.android.core.Formatters
import fly.buraq.android.core.GuideCues
import fly.buraq.android.core.SendPhase
import fly.buraq.android.core.SendUiState
import fly.buraq.android.platform.CustomTabsHelper
import fly.buraq.android.ui.components.Lanternwing
import fly.buraq.android.ui.components.ProblemBanner
import fly.buraq.android.ui.components.QrScanPassSheet
import fly.buraq.android.ui.components.SurfaceCard
import fly.buraq.android.ui.components.TicketCard
import fly.buraq.android.ui.components.TransferProgressBar
import fly.buraq.android.ui.guide.RegisterGuideCue
import fly.buraq.android.ui.guide.guideTarget
import fly.buraq.android.ui.theme.BuraqThemeTokens
import uniffi.buraq_mobile.SendChoice

private const val METERED_WARN_BYTES = 100L * 1024L * 1024L

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SendScreen(
    repo: BuraqRepository,
    compactOverlay: Boolean = false,
    onContinueInBackground: (() -> Unit)? = null,
) {
    val colors = BuraqThemeTokens.colors
    val context = LocalContext.current
    val haptic = LocalHapticFeedback.current

    val send by repo.send.collectAsState()
    val account by repo.account.collectAsState()
    val options by repo.transferOptions.collectAsState()
    val plans by repo.plans.collectAsState()
    val warnMetered by repo.prefs.warnMetered.collectAsState()

    val maxTtl = options?.maxTtlMinutes?.toInt() ?: (48 * 60)
    val maxDownloads = options?.maxDownloads?.toInt() ?: 200
    val unlimitedAllowed = options?.unlimitedDownloads == true

    var ttlMinutes by remember { mutableIntStateOf(12 * 60) }
    var downloads by remember { mutableIntStateOf(5) }
    var passphrase by remember { mutableStateOf("") }
    var recipients by remember { mutableStateOf<List<String>>(emptyList()) }
    var autoUnlockInbox by remember { mutableStateOf(false) }

    var showExpirySheet by remember { mutableStateOf(false) }
    var showDownloadsSheet by remember { mutableStateOf(false) }
    var showPassphraseSheet by remember { mutableStateOf(false) }
    var showRecipientsSheet by remember { mutableStateOf(false) }
    var showQrSheet by remember { mutableStateOf(false) }
    var confirmBurn by remember { mutableStateOf(false) }
    var confirmMetered by remember { mutableStateOf(false) }

    // Clamp defaults whenever plan options change.
    LaunchedEffect(maxTtl, maxDownloads) {
        if (ttlMinutes > maxTtl) ttlMinutes = maxTtl
        if (downloads > maxDownloads) downloads = maxDownloads
    }

    // Tactile tick when link is minted.
    LaunchedEffect(send.link) {
        if (send.link != null) {
            haptic.performHapticFeedback(HapticFeedbackType.LongPress)
        }
    }

    val photoPicker = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.PickMultipleVisualMedia(50),
    ) { uris: List<Uri> ->
        if (uris.isNotEmpty()) repo.selectUris(uris, append = send.picked.isNotEmpty())
    }

    val filePicker = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.OpenMultipleDocuments(),
    ) { uris: List<Uri> ->
        if (uris.isNotEmpty()) repo.selectUris(uris, append = send.picked.isNotEmpty())
    }

    fun launchCloudSend() {
        repo.startSend(
            SendChoice(
                ttlMinutes = ttlMinutes.toUInt(),
                maxDownloads = downloads.toUInt(),
                passphrase = passphrase.takeIf { it.isNotBlank() },
                guest = account == null,
                recipients = recipients,
                includePassphrase = autoUnlockInbox && passphrase.isNotBlank(),
                includeNewDevices = false,
                turnstileToken = null,
            ),
        )
    }

    fun triggerSend() {
        val totalBytes = send.selection?.size?.toLong() ?: 0L
        if (warnMetered && totalBytes >= METERED_WARN_BYTES && repo.platformHooks.isMeteredConnection()) {
            confirmMetered = true
        } else {
            launchCloudSend()
        }
    }

    val noSheetOpen = !compactOverlay && !showExpirySheet && !showDownloadsSheet &&
        !showPassphraseSheet && !showRecipientsSheet && !showQrSheet && !confirmBurn && !confirmMetered
    val readyWithSelection = send.selection != null &&
        (send.phase == SendPhase.SELECTED || send.phase == SendPhase.FAILED)
    val maxDelivery = options?.maxDeliveryRecipients?.toInt() ?: 0
    val selfOnlyDelivery = options?.deliverToSelf == true && maxDelivery <= 1 && account?.tier != "pro"

    RegisterGuideCue(
        if (noSheetOpen && send.phase == SendPhase.UPLOADING && !send.link.isNullOrBlank()) {
            GuideCues.liveLink()
        } else {
            null
        },
    )
    RegisterGuideCue(
        if (noSheetOpen && (send.phase == SendPhase.UPLOADING || send.phase == SendPhase.DONE) &&
            !send.nearbyCode.isNullOrBlank()
        ) {
            GuideCues.nearbyCode()
        } else {
            null
        },
    )
    RegisterGuideCue(
        if (noSheetOpen && readyWithSelection && account != null && selfOnlyDelivery) {
            GuideCues.deliverSelf(hasProDirectDelivery = plans?.tiers?.any { it.tier == "pro" } == true)
        } else {
            null
        },
    )
    RegisterGuideCue(
        if (noSheetOpen && readyWithSelection && account?.tier == "pro" && maxDelivery > 1) {
            GuideCues.deliverOthers(maxDelivery)
        } else {
            null
        },
    )
    RegisterGuideCue(
        if (noSheetOpen && readyWithSelection && account?.tier == "pro" && options != null) {
            GuideCues.proControls(
                maxTransferBytes = options!!.maxTransferBytes.toLong(),
                maxTtlMinutes = options!!.maxTtlMinutes.toInt(),
                unlimitedDownloads = options!!.unlimitedDownloads,
            )
        } else {
            null
        },
    )

    val sendStage = when (send.phase) {
        SendPhase.IDLE -> 0
        SendPhase.SELECTED, SendPhase.PREPARING, SendPhase.FAILED -> 1
        SendPhase.UPLOADING, SendPhase.DONE -> 2
    }

    AnimatedContent(
        targetState = sendStage,
        transitionSpec = {
            (slideInVertically(tween(220, easing = FastOutSlowInEasing)) { it / 28 } + fadeIn(tween(200)))
                .togetherWith(fadeOut(tween(140)))
        },
        label = "sendStage",
    ) { _ ->
        Column(
            modifier = Modifier
                .let { if (compactOverlay) it.fillMaxWidth().wrapContentHeight() else it.fillMaxSize() }
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp, vertical = if (compactOverlay) 8.dp else 16.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            when (send.phase) {
                SendPhase.IDLE -> {
                    SendIdleContent(
                        maxTransferBytes = options?.maxTransferBytes?.toLong() ?: (15_000_000_000L),
                        onPickMedia = {
                            photoPicker.launch(
                                PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageAndVideo),
                            )
                        },
                        onPickFiles = { filePicker.launch(arrayOf("*/*")) },
                    )
                }

                SendPhase.SELECTED, SendPhase.PREPARING, SendPhase.FAILED -> {
                    if (send.problem != null) {
                        ProblemBanner(
                            message = send.problem!!.message,
                            hint = send.problem!!.hint,
                        )
                    }
                    val sel = send.selection
                    if (sel != null) {
                        SelectionStageCard(
                            send = send,
                            ttlMinutes = ttlMinutes,
                            downloads = downloads,
                            hasPassphrase = passphrase.isNotBlank(),
                            recipientsCount = recipients.size,
                            canDeliverInbox = account != null && (options?.deliverToSelf == true || (options?.maxDeliveryRecipients ?: 0u) > 0u),
                            maxTransferBytes = options?.maxTransferBytes?.toLong() ?: Long.MAX_VALUE,
                            onAddMedia = {
                                photoPicker.launch(
                                    PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageAndVideo),
                                )
                            },
                            onAddFiles = { filePicker.launch(arrayOf("*/*")) },
                            onRemoveUri = repo::removePickedUri,
                            onClear = repo::resetSend,
                            onEditExpiry = { showExpirySheet = true },
                            onEditDownloads = { showDownloadsSheet = true },
                            onEditPassphrase = { showPassphraseSheet = true },
                            onEditRecipients = { showRecipientsSheet = true },
                            onSendCloud = ::triggerSend,
                            onSendNearby = repo::startNearbyOnlySend,
                        )
                    } else {
                        SendIdleContent(
                            maxTransferBytes = options?.maxTransferBytes?.toLong() ?: (15_000_000_000L),
                            onPickMedia = {
                                photoPicker.launch(
                                    PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageAndVideo),
                                )
                            },
                            onPickFiles = { filePicker.launch(arrayOf("*/*")) },
                        )
                    }
                }

                SendPhase.UPLOADING, SendPhase.DONE -> {
                    ActiveSendTicket(
                        send = send,
                        compactOverlay = compactOverlay,
                        onCopyLink = { link ->
                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            repo.copyToClipboard("Buraq link", link, "Link copied")
                        },
                        onShareLink = { link ->
                            CustomTabsHelper.shareText(context, link, "Share Buraq link")
                        },
                        onShowQr = { showQrSheet = true },
                        onCopyNearbyCode = { code ->
                            repo.copyToClipboard("Nearby code", code, "Nearby code copied")
                        },
                        onBurnOrCancel = {
                            if (send.phase == SendPhase.DONE && send.sent != null) {
                                confirmBurn = true
                            } else {
                                send.jobId?.let(repo::cancelJob)
                            }
                        },
                        onSendAnother = {
                            passphrase = ""
                            recipients = emptyList()
                            repo.resetSend()
                        },
                        onContinueInBackground = onContinueInBackground,
                    )
                }
            }
            Spacer(Modifier.height(12.dp))
        }
    }

    if (showExpirySheet) {
        ExpiryPickerSheet(
            current = ttlMinutes,
            maxMinutes = maxTtl,
            onSelect = {
                ttlMinutes = it
                showExpirySheet = false
            },
            onDismiss = { showExpirySheet = false },
        )
    }

    if (showDownloadsSheet) {
        DownloadsPickerSheet(
            current = downloads,
            maxDownloads = maxDownloads,
            unlimitedAllowed = unlimitedAllowed,
            onSelect = {
                downloads = it
                showDownloadsSheet = false
            },
            onDismiss = { showDownloadsSheet = false },
        )
    }

    if (showPassphraseSheet) {
        PassphraseSheet(
            current = passphrase,
            onSave = {
                passphrase = it
                if (it.isBlank()) autoUnlockInbox = false
                showPassphraseSheet = false
            },
            onDismiss = { showPassphraseSheet = false },
        )
    }

    if (showRecipientsSheet) {
        RecipientsSheet(
            repo = repo,
            current = recipients,
            canSendToOthers = (options?.maxDeliveryRecipients ?: 0u) > 0u,
            hasPassphrase = passphrase.isNotBlank(),
            autoUnlock = autoUnlockInbox,
            onSave = { list, unlock ->
                recipients = list
                autoUnlockInbox = unlock
                showRecipientsSheet = false
            },
            onDismiss = { showRecipientsSheet = false },
        )
    }

    if (showQrSheet) {
        val qrTarget = send.link ?: send.nearbyCode
        val matrix = remember(qrTarget) { qrTarget?.let { repo.generateQr(it) } }
        if (qrTarget != null && matrix != null) {
            QrScanPassSheet(
                title = send.sent?.name ?: send.selection?.name ?: "Transfer",
                subtitle = if (send.nearbyOnly) {
                    "Nearby Wi-Fi code"
                } else {
                    "${Formatters.bytes(send.total)} · ${Formatters.ttlMinutes(ttlMinutes)}"
                },
                value = qrTarget,
                matrix = matrix,
                locked = send.sent?.locked == true,
                onCopy = { repo.copyToClipboard("Buraq link", qrTarget, "Copied") },
                onShare = { CustomTabsHelper.shareText(context, qrTarget) },
                onDismiss = { showQrSheet = false },
            )
        }
    }

    if (confirmBurn) {
        AlertDialog(
            onDismissRequest = { confirmBurn = false },
            title = { Text("Burn this link now?") },
            text = { Text("The link stops working immediately and its encrypted pieces are purged.") },
            confirmButton = {
                TextButton(
                    onClick = {
                        confirmBurn = false
                        send.sent?.id?.let(repo::closeLink)
                        repo.resetSend()
                    },
                ) {
                    Text("Burn now", color = colors.error)
                }
            },
            dismissButton = {
                TextButton(onClick = { confirmBurn = false }) { Text("Keep open") }
            },
        )
    }

    if (confirmMetered) {
        AlertDialog(
            onDismissRequest = { confirmMetered = false },
            title = { Text("Upload on mobile data?") },
            text = {
                Text(
                    "This transfer is ${Formatters.bytes(send.selection?.size?.toLong() ?: 0L)} and you are on a metered connection.",
                )
            },
            confirmButton = {
                Button(
                    onClick = {
                        confirmMetered = false
                        launchCloudSend()
                    },
                ) {
                    Text("Upload anyway")
                }
            },
            dismissButton = {
                TextButton(onClick = { confirmMetered = false }) { Text("Wait for Wi-Fi") }
            },
        )
    }
}

@Composable
private fun SendIdleContent(
    maxTransferBytes: Long,
    onPickMedia: () -> Unit,
    onPickFiles: () -> Unit,
) {
    val colors = BuraqThemeTokens.colors
    Column(
        modifier = Modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(20.dp),
    ) {
        Column(
            modifier = Modifier.padding(top = 12.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Lanternwing(size = 44.dp, animated = false, withGlow = true)
            Text(
                text = buildAnnotatedString {
                    append("Send anything,\n")
                    withStyle(SpanStyle(fontStyle = FontStyle.Italic, color = colors.accent)) {
                        append("leave no trace.")
                    }
                },
                style = MaterialTheme.typography.displaySmall,
                color = colors.brand,
            )
            Text(
                text = "Encrypted on your phone before a single byte leaves. Share a link immediately while the upload finishes in the background.",
                style = MaterialTheme.typography.bodyMedium,
                color = colors.muted,
            )
        }

        SurfaceCard {
            Button(
                onClick = onPickMedia,
                modifier = Modifier
                    .fillMaxWidth()
                    .height(54.dp),
                shape = RoundedCornerShape(16.dp),
                colors = ButtonDefaults.buttonColors(
                    containerColor = colors.button,
                    contentColor = colors.buttonInk,
                ),
            ) {
                Icon(Icons.Outlined.PhotoLibrary, contentDescription = null, modifier = Modifier.size(20.dp))
                Spacer(Modifier.size(10.dp))
                Text("Choose photos & videos", style = MaterialTheme.typography.labelLarge)
            }

            OutlinedButton(
                onClick = onPickFiles,
                modifier = Modifier
                    .fillMaxWidth()
                    .height(52.dp),
                shape = RoundedCornerShape(16.dp),
                border = BorderStroke(1.dp, colors.line),
            ) {
                Icon(
                    Icons.Outlined.Description,
                    contentDescription = null,
                    tint = colors.ink,
                    modifier = Modifier.size(20.dp),
                )
                Spacer(Modifier.size(10.dp))
                Text("Choose files or documents", color = colors.ink, style = MaterialTheme.typography.labelLarge)
            }

            Text(
                text = "Up to ${Formatters.bytes(maxTransferBytes)} per link · Or share directly from any app via Android Share Sheet.",
                style = MaterialTheme.typography.bodySmall,
                color = colors.subtle,
            )
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun SelectionStageCard(
    send: SendUiState,
    ttlMinutes: Int,
    downloads: Int,
    hasPassphrase: Boolean,
    recipientsCount: Int,
    canDeliverInbox: Boolean,
    maxTransferBytes: Long,
    onAddMedia: () -> Unit,
    onAddFiles: () -> Unit,
    onRemoveUri: (Uri) -> Unit,
    onClear: () -> Unit,
    onEditExpiry: () -> Unit,
    onEditDownloads: () -> Unit,
    onEditPassphrase: () -> Unit,
    onEditRecipients: () -> Unit,
    onSendCloud: () -> Unit,
    onSendNearby: () -> Unit,
) {
    val colors = BuraqThemeTokens.colors
    val sel = send.selection ?: return
    val overLimit = sel.size.toLong() > maxTransferBytes
    val busy = send.phase == SendPhase.PREPARING

    TicketCard(
        header = {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                    modifier = Modifier.weight(1f),
                ) {
                    Icon(
                        imageVector = if (sel.packed) Icons.Outlined.FolderZip else Icons.Outlined.Description,
                        contentDescription = null,
                        tint = colors.accent,
                        modifier = Modifier.size(24.dp),
                    )
                    Column {
                        Text(
                            text = sel.name,
                            style = MaterialTheme.typography.titleMedium,
                            color = colors.ink,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Text(
                            text = buildString {
                                append(Formatters.bytes(sel.size.toLong()))
                                if (sel.packed) append(" · ${sel.files} files packed as ZIP")
                            },
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.muted,
                        )
                    }
                }
                IconButton(onClick = onClear, enabled = !busy) {
                    Icon(Icons.Outlined.Close, contentDescription = "Clear selection", tint = colors.muted)
                }
            }

            if (send.picked.size > 1) {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    send.picked.take(5).forEach { item ->
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(
                                text = item.name,
                                style = MaterialTheme.typography.bodySmall,
                                color = colors.ink,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.weight(1f),
                            )
                            Text(
                                text = Formatters.bytes(item.size),
                                style = MaterialTheme.typography.bodySmall,
                                color = colors.subtle,
                                modifier = Modifier.padding(horizontal = 8.dp),
                            )
                            if (!busy) {
                                Icon(
                                    Icons.Outlined.Close,
                                    contentDescription = "Remove",
                                    tint = colors.subtle,
                                    modifier = Modifier
                                        .size(16.dp)
                                        .clickable { onRemoveUri(item.uri) },
                                )
                            }
                        }
                    }
                    if (send.picked.size > 5) {
                        Text(
                            text = "+${send.picked.size - 5} more files",
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.muted,
                        )
                    }
                }
            }

            if (!busy) {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    TextButton(onClick = onAddMedia) {
                        Icon(Icons.Outlined.Add, contentDescription = null, modifier = Modifier.size(16.dp))
                        Spacer(Modifier.size(4.dp))
                        Text("Photos")
                    }
                    TextButton(onClick = onAddFiles) {
                        Icon(Icons.Outlined.Add, contentDescription = null, modifier = Modifier.size(16.dp))
                        Spacer(Modifier.size(4.dp))
                        Text("Files")
                    }
                }
            }
        },
        stub = {
            Text(
                text = "LINK SETTINGS",
                style = MaterialTheme.typography.labelSmall,
                color = colors.subtle,
            )
            FlowRow(
                modifier = Modifier
                    .fillMaxWidth()
                    .guideTarget("ticket-fields"),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                SettingChip(
                    icon = Icons.Outlined.Schedule,
                    label = Formatters.ttlMinutes(ttlMinutes),
                    active = false,
                    onClick = onEditExpiry,
                )
                SettingChip(
                    icon = Icons.Outlined.Download,
                    label = Formatters.downloadsLabel(downloads),
                    active = false,
                    onClick = onEditDownloads,
                )
                SettingChip(
                    icon = if (hasPassphrase) Icons.Outlined.Lock else Icons.Outlined.LockOpen,
                    label = if (hasPassphrase) "Passphrase on" else "Passphrase",
                    active = hasPassphrase,
                    onClick = onEditPassphrase,
                )
                if (canDeliverInbox) {
                    Box(modifier = Modifier.guideTarget("deliver-inbox")) {
                        SettingChip(
                            icon = Icons.Outlined.PersonAdd,
                            label = if (recipientsCount > 0) "$recipientsCount inbox" else "To inbox",
                            active = recipientsCount > 0,
                            onClick = onEditRecipients,
                        )
                    }
                }
            }

            if (overLimit) {
                Text(
                    text = "Exceeds your plan's ${Formatters.bytes(maxTransferBytes)} cloud limit. Send Nearby over Wi-Fi has no size limit.",
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.accent,
                )
            }

            Button(
                onClick = onSendCloud,
                enabled = !busy && !overLimit,
                modifier = Modifier
                    .fillMaxWidth()
                    .height(52.dp),
                shape = RoundedCornerShape(15.dp),
                colors = ButtonDefaults.buttonColors(
                    containerColor = colors.button,
                    contentColor = colors.buttonInk,
                ),
            ) {
                if (busy) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(18.dp),
                        strokeWidth = 2.dp,
                        color = colors.buttonInk,
                    )
                    Spacer(Modifier.size(10.dp))
                    Text(send.activityLabel ?: "Preparing...")
                } else {
                    Text("Create encrypted link", style = MaterialTheme.typography.labelLarge)
                }
            }

            OutlinedButton(
                onClick = onSendNearby,
                enabled = !busy,
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(14.dp),
                border = BorderStroke(1.dp, colors.line),
            ) {
                Icon(Icons.Outlined.WifiTethering, contentDescription = null, modifier = Modifier.size(18.dp))
                Spacer(Modifier.size(8.dp))
                Text("Send Nearby on this Wi-Fi (no server)")
            }
        },
    )
}

@Composable
private fun ActiveSendTicket(
    send: SendUiState,
    compactOverlay: Boolean,
    onCopyLink: (String) -> Unit,
    onShareLink: (String) -> Unit,
    onShowQr: () -> Unit,
    onCopyNearbyCode: (String) -> Unit,
    onBurnOrCancel: () -> Unit,
    onSendAnother: () -> Unit,
    onContinueInBackground: (() -> Unit)?,
) {
    val colors = BuraqThemeTokens.colors
    val done = send.phase == SendPhase.DONE
    val fraction = if (send.total > 0L) send.done.toFloat() / send.total.toFloat() else 0f

    TicketCard(
        header = {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = when {
                            send.nearbyOnly -> "NEARBY TRANSFER"
                            done -> "READY TO DOWNLOAD"
                            else -> "LINK LIVE · UPLOADING"
                        },
                        style = MaterialTheme.typography.labelSmall,
                        color = if (done) colors.success else colors.accent,
                    )
                    Spacer(Modifier.height(4.dp))
                    Text(
                        text = send.sent?.name ?: send.selection?.name ?: "Transfer",
                        style = MaterialTheme.typography.titleLarge,
                        color = colors.ink,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                Lanternwing(size = 34.dp, animated = !done, withGlow = true)
            }

            if (!send.nearbyOnly) {
                TransferProgressBar(progress = if (done) 1f else fraction)
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text(
                        text = if (done) {
                            "${Formatters.bytes(send.total)} uploaded"
                        } else {
                            "${Formatters.bytes(send.done)} of ${Formatters.bytes(send.total)}"
                        },
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.muted,
                    )
                    val expiresUnix = send.sent?.expiresUnix
                    val speed = if (!done && send.bytesPerSec > 0L) {
                        val eta = Formatters.etaSeconds(send.total - send.done, send.bytesPerSec)
                        "${Formatters.bytes(send.bytesPerSec)}/s" + (eta?.let { " · $it" } ?: "")
                    } else if (done && expiresUnix != null) {
                        Formatters.timeLeft(expiresUnix.toLong())
                    } else {
                        send.activityLabel ?: ""
                    }
                    Text(text = speed, style = MaterialTheme.typography.bodySmall, color = colors.subtle)
                }
            }

            send.link?.let { link ->
                Surface(
                    shape = RoundedCornerShape(14.dp),
                    color = colors.soft,
                    modifier = Modifier
                        .fillMaxWidth()
                        .guideTarget("live-share")
                        .clickable { onCopyLink(link) },
                ) {
                    Text(
                        text = link,
                        style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
                        color = colors.ink,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.padding(12.dp),
                    )
                }
            }

            send.nearbyCode?.let { code ->
                Surface(
                    shape = RoundedCornerShape(14.dp),
                    color = colors.lit,
                    border = BorderStroke(1.dp, colors.accent.copy(alpha = 0.25f)),
                    modifier = Modifier
                        .fillMaxWidth()
                        .guideTarget("nearby-code")
                        .clickable { onCopyNearbyCode(code) },
                ) {
                    Column(
                        modifier = Modifier.padding(12.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Icon(
                                Icons.Outlined.WifiTethering,
                                contentDescription = null,
                                tint = colors.accent,
                                modifier = Modifier.size(16.dp),
                            )
                            Text(
                                text = "Nearby code (same Wi-Fi)",
                                style = MaterialTheme.typography.labelMedium,
                                color = colors.accent,
                            )
                        }
                        Text(
                            text = code,
                            style = MaterialTheme.typography.titleMedium.copy(fontFamily = FontFamily.Monospace),
                            color = colors.ink,
                        )
                        if (send.nearbyReceiving > 0 || send.nearbyReceived > 0) {
                            Text(
                                text = "${send.nearbyReceiving} receiving · ${send.nearbyReceived} received",
                                style = MaterialTheme.typography.bodySmall,
                                color = colors.muted,
                            )
                        }
                    }
                }
            }

            if (send.sent?.delivered?.isNotEmpty() == true) {
                Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    send.sent.delivered.forEach { d ->
                        Text(
                            text = "@${d.handle}: ${d.status}",
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.muted,
                        )
                    }
                }
            }

            send.warning?.let { warn ->
                Text(text = warn, style = MaterialTheme.typography.bodySmall, color = colors.accent)
            }
        },
        stub = {
            val primaryTarget = send.link ?: send.nearbyCode
            if (primaryTarget != null) {
                Button(
                    onClick = { onShareLink(primaryTarget) },
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(50.dp),
                    shape = RoundedCornerShape(14.dp),
                    colors = ButtonDefaults.buttonColors(
                        containerColor = colors.button,
                        contentColor = colors.buttonInk,
                    ),
                ) {
                    Icon(Icons.Outlined.Share, contentDescription = null, modifier = Modifier.size(18.dp))
                    Spacer(Modifier.size(8.dp))
                    Text(if (send.nearbyOnly) "Share Nearby code" else "Share link")
                }

                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    OutlinedButton(
                        onClick = { onCopyLink(primaryTarget) },
                        modifier = Modifier.weight(1f),
                        shape = RoundedCornerShape(14.dp),
                    ) {
                        Icon(Icons.Outlined.ContentCopy, contentDescription = null, modifier = Modifier.size(17.dp))
                        Spacer(Modifier.size(6.dp))
                        Text("Copy")
                    }
                    OutlinedButton(
                        onClick = onShowQr,
                        modifier = Modifier.weight(1f),
                        shape = RoundedCornerShape(14.dp),
                    ) {
                        Icon(Icons.Outlined.QrCode2, contentDescription = null, modifier = Modifier.size(17.dp))
                        Spacer(Modifier.size(6.dp))
                        Text("Scan pass")
                    }
                }
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                TextButton(onClick = onBurnOrCancel) {
                    Icon(
                        Icons.Outlined.DeleteOutline,
                        contentDescription = null,
                        tint = colors.error,
                        modifier = Modifier.size(18.dp),
                    )
                    Spacer(Modifier.size(4.dp))
                    Text(
                        text = if (done) "Burn now" else "Cancel",
                        color = colors.error,
                    )
                }
                if (compactOverlay && onContinueInBackground != null) {
                    TextButton(onClick = onContinueInBackground) {
                        Text("Continue in background")
                    }
                } else if (done) {
                    TextButton(onClick = onSendAnother) {
                        Text("Send another")
                    }
                }
            }
        },
    )
}

@Composable
private fun SettingChip(
    icon: androidx.compose.ui.graphics.vector.ImageVector,
    label: String,
    active: Boolean,
    onClick: () -> Unit,
) {
    val colors = BuraqThemeTokens.colors
    Surface(
        onClick = onClick,
        shape = RoundedCornerShape(12.dp),
        color = if (active) colors.lit else colors.surface,
        border = BorderStroke(1.dp, if (active) colors.accent else colors.line),
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Icon(
                icon,
                contentDescription = null,
                tint = if (active) colors.accent else colors.muted,
                modifier = Modifier.size(16.dp),
            )
            Text(
                text = label,
                style = MaterialTheme.typography.labelMedium,
                color = if (active) colors.accent else colors.ink,
            )
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ExpiryPickerSheet(
    current: Int,
    maxMinutes: Int,
    onSelect: (Int) -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = BuraqThemeTokens.colors
    val presets = listOf(15, 60, 6 * 60, 12 * 60, 24 * 60, 48 * 60, 7 * 24 * 60, 30 * 24 * 60, 60 * 24 * 60)
        .filter { it <= maxMinutes }
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = colors.surface,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .padding(horizontal = 20.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Text("Link lifetime", style = MaterialTheme.typography.titleLarge, color = colors.ink)
            Text(
                "Everything is automatically purged once this timer ends.",
                style = MaterialTheme.typography.bodySmall,
                color = colors.muted,
            )
            presets.chunked(3).forEach { row ->
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    row.forEach { mins ->
                        FilterChip(
                            selected = current == mins,
                            onClick = { onSelect(mins) },
                            label = { Text(Formatters.ttlMinutes(mins)) },
                            modifier = Modifier.weight(1f),
                        )
                    }
                }
            }
            Spacer(Modifier.height(12.dp))
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun DownloadsPickerSheet(
    current: Int,
    maxDownloads: Int,
    unlimitedAllowed: Boolean,
    onSelect: (Int) -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = BuraqThemeTokens.colors
    val presets = buildList {
        listOf(1, 3, 5, 10, 25, 100, 200, 1000).filter { it <= maxDownloads }.forEach { add(it) }
        if (unlimitedAllowed) add(Formatters.UNLIMITED_DOWNLOADS)
    }
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = colors.surface,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .padding(horizontal = 20.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Text("Download limit", style = MaterialTheme.typography.titleLarge, color = colors.ink)
            Text(
                "Choose 1 for burn-after-reading.",
                style = MaterialTheme.typography.bodySmall,
                color = colors.muted,
            )
            presets.chunked(3).forEach { row ->
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    row.forEach { count ->
                        FilterChip(
                            selected = current == count,
                            onClick = { onSelect(count) },
                            label = {
                                Text(
                                    if (count >= Formatters.UNLIMITED_DOWNLOADS) "No limit" else count.toString(),
                                )
                            },
                            modifier = Modifier.weight(1f),
                        )
                    }
                }
            }
            Spacer(Modifier.height(12.dp))
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun PassphraseSheet(
    current: String,
    onSave: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = BuraqThemeTokens.colors
    var value by remember { mutableStateOf(current) }
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = colors.surface,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .imePadding()
                .padding(horizontal = 20.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text("Passphrase protection", style = MaterialTheme.typography.titleLarge, color = colors.ink)
            Text(
                "Mixed into the encryption key with Argon2id. Share the passphrase separately from the link.",
                style = MaterialTheme.typography.bodySmall,
                color = colors.muted,
            )
            OutlinedTextField(
                value = value,
                onValueChange = { value = it },
                label = { Text("Passphrase") },
                visualTransformation = PasswordVisualTransformation(),
                singleLine = true,
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(14.dp),
            )
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.End,
            ) {
                if (current.isNotBlank()) {
                    TextButton(onClick = { onSave("") }) { Text("Remove") }
                }
                TextButton(onClick = onDismiss) { Text("Cancel") }
                Button(
                    onClick = { onSave(value) },
                    shape = RoundedCornerShape(12.dp),
                ) {
                    Text("Apply")
                }
            }
            Spacer(Modifier.height(8.dp))
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun RecipientsSheet(
    repo: BuraqRepository,
    current: List<String>,
    canSendToOthers: Boolean,
    hasPassphrase: Boolean,
    autoUnlock: Boolean,
    onSave: (List<String>, Boolean) -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = BuraqThemeTokens.colors
    var list by remember { mutableStateOf(current) }
    var handleInput by remember { mutableStateOf("") }
    var unlock by remember { mutableStateOf(autoUnlock) }

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = colors.surface,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .imePadding()
                .padding(horizontal = 20.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text("Deliver to Buraq Inbox", style = MaterialTheme.typography.titleLarge, color = colors.ink)
            Text(
                "Keys are sealed directly to each recipient's devices with hybrid X25519 + ML-KEM-768.",
                style = MaterialTheme.typography.bodySmall,
                color = colors.muted,
            )

            FilterChip(
                selected = list.contains("self"),
                onClick = {
                    list = if (list.contains("self")) list - "self" else list + "self"
                },
                label = { Text("Send to my own devices") },
            )

            if (canSendToOthers) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    OutlinedTextField(
                        value = handleInput,
                        onValueChange = { handleInput = it },
                        label = { Text("@handle") },
                        singleLine = true,
                        modifier = Modifier.weight(1f),
                        shape = RoundedCornerShape(14.dp),
                    )
                    Button(
                        onClick = {
                            val clean = handleInput.trim().removePrefix("@").lowercase()
                            if (clean.isNotEmpty() && !list.contains(clean)) {
                                list = list + clean
                                handleInput = ""
                            }
                        },
                        shape = RoundedCornerShape(12.dp),
                    ) {
                        Text("Add")
                    }
                }
            }

            if (list.isNotEmpty()) {
                Row(
                    modifier = Modifier.horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    list.forEach { item ->
                        FilterChip(
                            selected = true,
                            onClick = { list = list - item },
                            label = { Text(if (item == "self") "My devices ×" else "@$item ×") },
                        )
                    }
                }
            }

            if (hasPassphrase && list.isNotEmpty()) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Checkbox(checked = unlock, onCheckedChange = { unlock = it })
                    Text(
                        "Unlock automatically for inbox recipients (link still requires passphrase)",
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.ink,
                    )
                }
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.End,
            ) {
                TextButton(onClick = onDismiss) { Text("Cancel") }
                Button(
                    onClick = { onSave(list, unlock) },
                    shape = RoundedCornerShape(12.dp),
                ) {
                    Text("Done")
                }
            }
            Spacer(Modifier.height(8.dp))
        }
    }
}

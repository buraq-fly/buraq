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
import androidx.compose.foundation.layout.PaddingValues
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
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.Send
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.DeleteOutline
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material.icons.outlined.Download
import androidx.compose.material.icons.outlined.FavoriteBorder
import androidx.compose.material.icons.outlined.FolderZip
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material.icons.outlined.LockOpen
import androidx.compose.material.icons.outlined.PersonAdd
import androidx.compose.material.icons.outlined.PhotoLibrary
import androidx.compose.material.icons.outlined.QrCode2
import androidx.compose.material.icons.outlined.Schedule
import androidx.compose.material.icons.outlined.Share
import androidx.compose.material.icons.outlined.Shield
import androidx.compose.material.icons.outlined.WifiTethering
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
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
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import fly.buraq.android.core.BuraqRepository
import fly.buraq.android.core.Formatters
import fly.buraq.android.core.GuideCues
import fly.buraq.android.core.SendPhase
import fly.buraq.android.core.SendUiState
import fly.buraq.android.core.MIN_TTL_MINUTES
import fly.buraq.android.platform.CustomTabsHelper
import fly.buraq.android.ui.components.ButtonLeadingIcon
import fly.buraq.android.ui.components.HandleKeyboard
import fly.buraq.android.ui.components.PassphraseVisibilityToggle
import fly.buraq.android.ui.components.Lanternwing
import fly.buraq.android.ui.components.MobileSection
import fly.buraq.android.ui.components.MobileSectionLabel
import fly.buraq.android.ui.components.MobileSettingRow
import fly.buraq.android.ui.components.ProblemBanner
import fly.buraq.android.ui.components.QrScanPassSheet
import fly.buraq.android.ui.components.SmoothSpinner
import fly.buraq.android.ui.components.SurfaceCard
import fly.buraq.android.ui.components.TicketCard
import fly.buraq.android.ui.components.TransferProgressBar
import fly.buraq.android.ui.guide.RegisterGuideCue
import fly.buraq.android.ui.guide.guideTarget
import fly.buraq.android.ui.theme.BuraqThemeTokens
import uniffi.buraq_mobile.PendingUploadInfo
import uniffi.buraq_mobile.SendChoice

private const val METERED_WARN_BYTES = 100L * 1024L * 1024L

/** Picked files listed before the rest fold away. */
private const val COLLAPSED_FILES = 5

private enum class QrShareMode { LINK, NEARBY }

private enum class ExpiryUnit(val label: String, val multiplierMinutes: Int) {
    MINUTES("Min", 1),
    HOURS("Hours", 60),
    DAYS("Days", 24 * 60),
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SendScreen(
    repo: BuraqRepository,
    compactOverlay: Boolean = false,
    onContinueInBackground: (() -> Unit)? = null,
    onOpenChipIn: (() -> Unit)? = null,
) {
    val colors = BuraqThemeTokens.colors
    val context = LocalContext.current
    val haptic = LocalHapticFeedback.current

    val send by repo.send.collectAsState()
    val pendingUploads by repo.pendingUploads.collectAsState()
    val account by repo.account.collectAsState()
    val accountLoaded by repo.accountLoaded.collectAsState()
    val options by repo.transferOptions.collectAsState()
    val plans by repo.plans.collectAsState()
    val warnMetered by repo.prefs.warnMetered.collectAsState()
    val supportDismissedUntil by repo.prefs.supportDismissedUntil.collectAsState()

    val draft by repo.draft.collectAsState()

    val minTtl = MIN_TTL_MINUTES
    val maxTtl = options?.maxTtlMinutes?.toInt() ?: (48 * 60)
    val maxDownloads = options?.maxDownloads?.toInt() ?: 200
    val unlimitedAllowed = options?.unlimitedDownloads == true

    val ttlMinutes = draft.ttlMinutes
    val downloads = draft.downloads
    val passphrase = draft.passphrase
    val recipients = draft.recipients
    val autoUnlockInbox = draft.autoUnlockInbox

    var showExpirySheet by remember { mutableStateOf(false) }
    var showDownloadsSheet by remember { mutableStateOf(false) }
    var showPassphraseSheet by remember { mutableStateOf(false) }
    var showRecipientsSheet by remember { mutableStateOf(false) }
    // Keyed to send.attemptGen so every new send attempt automatically dismisses any prior QR sheet.
    var qrMode by remember(send.attemptGen) { mutableStateOf<QrShareMode?>(null) }
    var resumeTarget by remember { mutableStateOf<PendingUploadInfo?>(null) }
    var confirmBurn by remember { mutableStateOf(false) }
    var confirmMetered by remember { mutableStateOf(false) }
    var confirmCancel by remember { mutableStateOf(false) }
    var closeTarget by remember { mutableStateOf<PendingUploadInfo?>(null) }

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

    val resumeFilePicker = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.OpenMultipleDocuments(),
    ) { uris: List<Uri> ->
        val target = resumeTarget
        resumeTarget = null
        if (target != null && uris.isNotEmpty()) {
            repo.resumePendingUpload(target, reselectedUris = uris)
        }
    }

    fun launchCloudSend() {
        repo.startSend(
            SendChoice(
                ttlMinutes = ttlMinutes.toUInt(),
                maxDownloads = downloads.toUInt(),
                passphrase = passphrase.takeIf { it.isNotBlank() },
                // Not knowing yet who is signed in is different from being a guest: the saved
                // sign-in, if there is one, decides.
                guest = accountLoaded && account == null,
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
        !showPassphraseSheet && !showRecipientsSheet && qrMode == null && !confirmBurn && !confirmMetered &&
        !confirmCancel && closeTarget == null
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

    val resumeUpload: (PendingUploadInfo) -> Unit = { cp ->
        if (cp.sources.isNotEmpty()) {
            repo.resumePendingUpload(cp)
        } else {
            resumeTarget = cp
            resumeFilePicker.launch(arrayOf("*/*"))
        }
    }
    val incompleteUploads: @Composable () -> Unit = {
        IncompleteUploadsCard(
            uploads = pendingUploads,
            onResume = resumeUpload,
            onReselect = { cp ->
                resumeTarget = cp
                resumeFilePicker.launch(arrayOf("*/*"))
            },
            onClose = { closeTarget = it },
        )
    }

    val sendStage = when (send.phase) {
        SendPhase.IDLE -> 0
        SendPhase.INSPECTING, SendPhase.SELECTED, SendPhase.PREPARING, SendPhase.FAILED -> 1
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
                .padding(vertical = if (compactOverlay) 8.dp else 12.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            when (send.phase) {
                SendPhase.IDLE -> {
                    SendIdleContent(
                        maxTransferBytes = options?.maxTransferBytes?.toLong(),
                        onPickMedia = {
                            photoPicker.launch(
                                PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageAndVideo),
                            )
                        },
                        onPickFiles = { filePicker.launch(arrayOf("*/*")) },
                    )
                    if (!compactOverlay && pendingUploads.isNotEmpty()) incompleteUploads()
                }

                SendPhase.INSPECTING -> {
                    PreparingCard(
                        title = "Inspecting selected files",
                        detail = "Checking file details before sending.",
                        onCancel = repo::resetSend,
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
                    // The link of a failed upload still works for whoever has it: carrying on with
                    // it beats sending everything again under a new one.
                    val interrupted = if (send.phase == SendPhase.FAILED) {
                        send.sent?.id?.let { id -> pendingUploads.firstOrNull { it.id == id } }
                    } else {
                        null
                    }
                    if (interrupted != null) {
                        SurfaceCard {
                            Text(
                                text = "The part that already uploaded is kept. Resume to finish under the same link.",
                                style = MaterialTheme.typography.bodyMedium,
                                color = colors.ink,
                            )
                            Button(
                                onClick = { resumeUpload(interrupted) },
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .height(50.dp),
                                shape = RoundedCornerShape(14.dp),
                                colors = ButtonDefaults.buttonColors(
                                    containerColor = colors.button,
                                    contentColor = colors.buttonInk,
                                ),
                            ) {
                                Text("Resume upload", maxLines = 1, softWrap = false)
                            }
                        }
                    }
                    if (send.phase == SendPhase.PREPARING && sel == null) {
                        // Resuming: the original files are being read again before anything is sent.
                        PreparingCard(
                            title = send.activityLabel ?: "Preparing transfer",
                            detail = "The link stays the same.",
                            onCancel = repo::cancelPreparingSend,
                        )
                    } else if (sel != null) {
                        SelectionStageContent(
                            send = send,
                            ttlMinutes = ttlMinutes,
                            downloads = downloads,
                            hasPassphrase = passphrase.isNotBlank(),
                            recipients = recipients,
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
                            onCancel = repo::cancelPreparingSend,
                        )
                    } else {
                        SendIdleContent(
                            maxTransferBytes = options?.maxTransferBytes?.toLong(),
                            onPickMedia = {
                                photoPicker.launch(
                                    PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageAndVideo),
                                )
                            },
                            onPickFiles = { filePicker.launch(arrayOf("*/*")) },
                        )
                        if (!compactOverlay && pendingUploads.isNotEmpty()) incompleteUploads()
                    }
                }

                SendPhase.UPLOADING, SendPhase.DONE -> {
                    ActiveSendTicket(
                        send = send,
                        compactOverlay = compactOverlay,
                        onCopyLink = { link ->
                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            repo.copyCredentialToClipboard("Buraq link", link, "Link copied")
                        },
                        onShareLink = { link ->
                            CustomTabsHelper.shareText(context, link, "Share Buraq link")
                        },
                        onShowLinkQr = { qrMode = QrShareMode.LINK },
                        onShowNearbyQr = { qrMode = QrShareMode.NEARBY },
                        onCopyNearbyCode = { code ->
                            repo.copyCredentialToClipboard("Nearby code", code, "Nearby code copied")
                        },
                        onRetryNow = repo::retrySendJob,
                        onBurnOrCancel = {
                            when {
                                send.phase == SendPhase.DONE && send.sent != null -> confirmBurn = true
                                // Someone may already have the link: say it will stop working.
                                send.link != null -> confirmCancel = true
                                else -> send.jobId?.let(repo::cancelJob)
                            }
                        },
                        onSendAnother = {
                            repo.clearDraftSecrets()
                            repo.resetSend()
                        },
                        onContinueInBackground = onContinueInBackground,
                    )
                    // Asked once the transfer has worked, not on every screen.
                    if (send.phase == SendPhase.DONE && onOpenChipIn != null && account?.tier != "pro" &&
                        System.currentTimeMillis() > supportDismissedUntil
                    ) {
                        ChipInNudge(
                            onOpen = onOpenChipIn,
                            onDismiss = { repo.prefs.dismissSupportFor30Days() },
                        )
                    }
                }
            }
            Spacer(Modifier.height(12.dp))
        }
    }

    if (showExpirySheet) {
        ExpiryPickerSheet(
            current = ttlMinutes,
            minMinutes = minTtl,
            maxMinutes = maxTtl,
            onSelect = { value ->
                repo.updateDraft { it.copy(ttlMinutes = value) }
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
            onSelect = { value ->
                repo.updateDraft { it.copy(downloads = value) }
                showDownloadsSheet = false
            },
            onDismiss = { showDownloadsSheet = false },
        )
    }

    if (showPassphraseSheet) {
        PassphraseSheet(
            current = passphrase,
            onSave = { value ->
                repo.updateDraft {
                    it.copy(passphrase = value, autoUnlockInbox = it.autoUnlockInbox && value.isNotBlank())
                }
                showPassphraseSheet = false
            },
            onDismiss = { showPassphraseSheet = false },
        )
    }

    if (showRecipientsSheet) {
        RecipientsSheet(
            current = recipients,
            canSendToOthers = (options?.maxDeliveryRecipients ?: 0u) > 0u,
            hasPassphrase = passphrase.isNotBlank(),
            autoUnlock = autoUnlockInbox,
            onSave = { list, unlock ->
                repo.updateDraft { it.copy(recipients = list, autoUnlockInbox = unlock) }
                showRecipientsSheet = false
            },
            onDismiss = { showRecipientsSheet = false },
        )
    }

    qrMode?.let { mode ->
        val isNearbyQr = mode == QrShareMode.NEARBY || send.nearbyOnly
        val qrTarget = if (isNearbyQr) send.nearbyCode else send.link
        val matrix = remember(send.attemptGen, mode, qrTarget) { qrTarget?.let { repo.generateQr(it) } }
        if (qrTarget != null && matrix != null) {
            QrScanPassSheet(
                title = send.sent?.name ?: send.selection?.name ?: "Transfer",
                subtitle = if (isNearbyQr) {
                    "Nearby code · Same Wi-Fi, no internet needed"
                } else {
                    "Private link · Needs internet · ${Formatters.bytes(send.total)}"
                },
                value = qrTarget,
                matrix = matrix,
                locked = !isNearbyQr && send.sent?.locked == true,
                onCopy = {
                    repo.copyCredentialToClipboard(
                        if (isNearbyQr) "Nearby code" else "Buraq link",
                        qrTarget,
                        if (isNearbyQr) "Nearby code copied" else "Link copied",
                    )
                },
                onShare = { CustomTabsHelper.shareText(context, qrTarget) },
                onDismiss = { qrMode = null },
            )
        }
    }

    if (confirmBurn) {
        AlertDialog(
            onDismissRequest = { confirmBurn = false },
            title = { Text("Burn this link now?") },
            text = { Text("The link stops working immediately and its files are deleted from the server.") },
            confirmButton = {
                TextButton(
                    onClick = {
                        confirmBurn = false
                        send.sent?.id?.let(repo::closeLink)
                        repo.resetSend()
                    },
                ) {
                    Text("Burn now", color = colors.error, maxLines = 1, softWrap = false)
                }
            },
            dismissButton = {
                TextButton(onClick = { confirmBurn = false }) {
                    Text("Keep open", maxLines = 1, softWrap = false)
                }
            },
        )
    }

    if (confirmCancel) {
        AlertDialog(
            onDismissRequest = { confirmCancel = false },
            title = { Text("Stop this upload?") },
            text = { Text("The link stops working for anyone you already shared it with, and the uploaded part is deleted.") },
            confirmButton = {
                TextButton(
                    onClick = {
                        confirmCancel = false
                        send.jobId?.let(repo::cancelJob)
                    },
                ) {
                    Text("Stop upload", color = colors.error, maxLines = 1, softWrap = false)
                }
            },
            dismissButton = {
                TextButton(onClick = { confirmCancel = false }) {
                    Text("Keep uploading", maxLines = 1, softWrap = false)
                }
            },
        )
    }

    closeTarget?.let { cp ->
        AlertDialog(
            onDismissRequest = { closeTarget = null },
            title = { Text("Close this upload?") },
            text = { Text("The link to “${cp.name}” stops working and the uploaded part is deleted.") },
            confirmButton = {
                TextButton(
                    onClick = {
                        closeTarget = null
                        repo.abandonPendingUpload(cp.id)
                    },
                ) {
                    Text("Close upload", color = colors.error, maxLines = 1, softWrap = false)
                }
            },
            dismissButton = {
                TextButton(onClick = { closeTarget = null }) {
                    Text("Keep it", maxLines = 1, softWrap = false)
                }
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
                    Text("Upload anyway", maxLines = 1, softWrap = false)
                }
            },
            dismissButton = {
                TextButton(onClick = { confirmMetered = false }) {
                    Text("Wait for Wi-Fi", maxLines = 1, softWrap = false)
                }
            },
        )
    }
}

/** Uploads that stopped part way, each of which can carry on under its own link. */
@Composable
private fun IncompleteUploadsCard(
    uploads: List<PendingUploadInfo>,
    onResume: (PendingUploadInfo) -> Unit,
    onReselect: (PendingUploadInfo) -> Unit,
    onClose: (PendingUploadInfo) -> Unit,
) {
    val colors = BuraqThemeTokens.colors
    SurfaceCard {
        Text(
            text = "Incomplete uploads",
            style = MaterialTheme.typography.titleMedium,
            color = colors.ink,
        )
        Text(
            text = "Continue where an interrupted upload left off using the same link, or close it.",
            style = MaterialTheme.typography.bodySmall,
            color = colors.muted,
        )
        uploads.forEach { cp ->
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(
                    text = "${cp.name} · ${Formatters.bytes(cp.size.toLong())}",
                    style = MaterialTheme.typography.bodyMedium,
                    color = colors.ink,
                )
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    OutlinedButton(
                        onClick = { onResume(cp) },
                        modifier = Modifier.weight(1f),
                        shape = RoundedCornerShape(12.dp),
                    ) {
                        Text("Resume", maxLines = 1, softWrap = false)
                    }
                    OutlinedButton(
                        onClick = { onReselect(cp) },
                        shape = RoundedCornerShape(12.dp),
                    ) {
                        Text("Reselect", maxLines = 1, softWrap = false)
                    }
                    TextButton(onClick = { onClose(cp) }) {
                        Text("Close", color = colors.error, maxLines = 1, softWrap = false)
                    }
                }
            }
        }
    }
}

@Composable
private fun PreparingCard(title: String, detail: String, onCancel: () -> Unit) {
    val colors = BuraqThemeTokens.colors
    SurfaceCard {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            SmoothSpinner(size = 20.dp, color = colors.accent)
            Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(text = title, style = MaterialTheme.typography.titleMedium, color = colors.ink)
                Text(text = detail, style = MaterialTheme.typography.bodySmall, color = colors.muted)
            }
        }
        TextButton(onClick = onCancel) {
            Text("Cancel", maxLines = 1, softWrap = false)
        }
    }
}

@Composable
private fun ChipInNudge(onOpen: () -> Unit, onDismiss: () -> Unit) {
    val colors = BuraqThemeTokens.colors
    Surface(
        onClick = onOpen,
        shape = RoundedCornerShape(14.dp),
        color = colors.soft,
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp),
    ) {
        Row(
            modifier = Modifier.padding(start = 14.dp, top = 4.dp, bottom = 4.dp, end = 2.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Icon(
                Icons.Outlined.FavoriteBorder,
                contentDescription = null,
                tint = colors.accent,
                modifier = Modifier.size(18.dp),
            )
            Text(
                text = "Buraq is independent and ad-free. Chip in to keep it flying.",
                style = MaterialTheme.typography.bodySmall,
                color = colors.ink,
                modifier = Modifier.weight(1f),
            )
            IconButton(onClick = onDismiss) {
                Icon(
                    Icons.Outlined.Close,
                    contentDescription = "Not now",
                    tint = colors.subtle,
                    modifier = Modifier.size(16.dp),
                )
            }
        }
    }
}

@Composable
private fun SendIdleContent(
    maxTransferBytes: Long?,
    onPickMedia: () -> Unit,
    onPickFiles: () -> Unit,
) {
    val colors = BuraqThemeTokens.colors
    Column(
        modifier = Modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(20.dp),
    ) {
        Column(
            modifier = Modifier.padding(horizontal = 18.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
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
                text = "Locked on your phone before a single byte leaves. Share a link immediately while the upload finishes in the background.",
                style = MaterialTheme.typography.bodyMedium,
                color = colors.muted,
            )
        }

        MobileSection {
            Button(
                onClick = onPickMedia,
                modifier = Modifier
                    .fillMaxWidth()
                    .height(54.dp),
                shape = RoundedCornerShape(14.dp),
                colors = ButtonDefaults.buttonColors(
                    containerColor = colors.button,
                    contentColor = colors.buttonInk,
                ),
            ) {
                Icon(Icons.Outlined.PhotoLibrary, contentDescription = null, modifier = Modifier.size(20.dp))
                Spacer(Modifier.size(10.dp))
                Text(
                    text = "Choose photos & videos",
                    style = MaterialTheme.typography.labelLarge,
                    maxLines = 1,
                    softWrap = false,
                    overflow = TextOverflow.Ellipsis,
                )
            }

            OutlinedButton(
                onClick = onPickFiles,
                modifier = Modifier
                    .fillMaxWidth()
                    .height(52.dp),
                shape = RoundedCornerShape(14.dp),
                border = BorderStroke(1.dp, colors.line),
            ) {
                Icon(
                    Icons.Outlined.Description,
                    contentDescription = null,
                    tint = colors.ink,
                    modifier = Modifier.size(20.dp),
                )
                Spacer(Modifier.size(10.dp))
                Text(
                    text = "Choose files or documents",
                    color = colors.ink,
                    style = MaterialTheme.typography.labelLarge,
                    maxLines = 1,
                    softWrap = false,
                    overflow = TextOverflow.Ellipsis,
                )
            }

            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                modifier = Modifier.padding(top = 2.dp),
            ) {
                Icon(
                    Icons.Outlined.Shield,
                    contentDescription = null,
                    tint = colors.subtle,
                    modifier = Modifier.size(15.dp),
                )
                Text(
                    // Only state a size the server has actually given.
                    text = if (maxTransferBytes != null) {
                        "Up to ${Formatters.bytes(maxTransferBytes)} per link · Or share straight from any app."
                    } else {
                        "Or share straight from any app."
                    },
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.subtle,
                )
            }
        }
    }
}

@Composable
private fun SelectionStageContent(
    send: SendUiState,
    ttlMinutes: Int,
    downloads: Int,
    hasPassphrase: Boolean,
    recipients: List<String>,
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
    onCancel: () -> Unit,
) {
    val colors = BuraqThemeTokens.colors
    val sel = send.selection ?: return
    val overLimit = sel.size.toLong() > maxTransferBytes
    val busy = send.phase == SendPhase.PREPARING
    var showAll by remember { mutableStateOf(false) }

    Column(
        modifier = Modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        // 1. Selected payload band (edge-to-edge)
        MobileSection {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                    modifier = Modifier.weight(1f),
                ) {
                    Surface(
                        shape = RoundedCornerShape(12.dp),
                        color = colors.lit,
                        modifier = Modifier.size(44.dp),
                    ) {
                        Box(contentAlignment = Alignment.Center) {
                            Icon(
                                imageVector = if (sel.packed) Icons.Outlined.FolderZip else Icons.Outlined.Description,
                                contentDescription = null,
                                tint = colors.accent,
                                modifier = Modifier.size(22.dp),
                            )
                        }
                    }
                    Column(modifier = Modifier.weight(1f)) {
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
                HorizontalDivider(thickness = 1.dp, color = colors.line)
                Column {
                    (if (showAll) send.picked else send.picked.take(COLLAPSED_FILES)).forEach { item ->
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
                                IconButton(onClick = { onRemoveUri(item.uri) }) {
                                    Icon(
                                        Icons.Outlined.Close,
                                        contentDescription = "Remove ${item.name}",
                                        tint = colors.subtle,
                                        modifier = Modifier.size(16.dp),
                                    )
                                }
                            }
                        }
                    }
                    val hidden = send.picked.size - COLLAPSED_FILES
                    if (hidden > 0) {
                        TextButton(
                            onClick = { showAll = !showAll },
                            contentPadding = PaddingValues(horizontal = 0.dp),
                        ) {
                            Text(
                                text = when {
                                    showAll -> "Show fewer"
                                    hidden == 1 -> "Show 1 more file"
                                    else -> "Show $hidden more files"
                                },
                                maxLines = 1,
                                softWrap = false,
                            )
                        }
                    }
                }
            }

            if (!busy) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    OutlinedButton(
                        onClick = onAddMedia,
                        modifier = Modifier.weight(1f),
                        shape = RoundedCornerShape(12.dp),
                        border = BorderStroke(1.dp, colors.line),
                        contentPadding = PaddingValues(horizontal = 10.dp, vertical = 8.dp),
                    ) {
                        Icon(Icons.Outlined.Add, contentDescription = null, modifier = Modifier.size(16.dp))
                        Spacer(Modifier.size(4.dp))
                        Text("Add photos", maxLines = 1, softWrap = false, overflow = TextOverflow.Ellipsis)
                    }
                    OutlinedButton(
                        onClick = onAddFiles,
                        modifier = Modifier.weight(1f),
                        shape = RoundedCornerShape(12.dp),
                        border = BorderStroke(1.dp, colors.line),
                        contentPadding = PaddingValues(horizontal = 10.dp, vertical = 8.dp),
                    ) {
                        Icon(Icons.Outlined.Add, contentDescription = null, modifier = Modifier.size(16.dp))
                        Spacer(Modifier.size(4.dp))
                        Text("Add files", maxLines = 1, softWrap = false, overflow = TextOverflow.Ellipsis)
                    }
                }
            }
        }

        // 2. Intentional grouped settings rows (edge-to-edge native list)
        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            MobileSectionLabel("Link settings")
            MobileSection(
                padded = false,
                modifier = Modifier.guideTarget("ticket-fields"),
            ) {
                MobileSettingRow(
                    icon = Icons.Outlined.Schedule,
                    title = "Expires after",
                    value = Formatters.ttlMinutes(ttlMinutes),
                    onClick = onEditExpiry,
                    enabled = !busy,
                )
                HorizontalDivider(
                    modifier = Modifier.padding(start = 68.dp),
                    thickness = 1.dp,
                    color = colors.line,
                )
                MobileSettingRow(
                    icon = Icons.Outlined.Download,
                    title = "Download limit",
                    value = Formatters.downloadsLabel(downloads),
                    onClick = onEditDownloads,
                    enabled = !busy,
                )
                HorizontalDivider(
                    modifier = Modifier.padding(start = 68.dp),
                    thickness = 1.dp,
                    color = colors.line,
                )
                MobileSettingRow(
                    icon = if (hasPassphrase) Icons.Outlined.Lock else Icons.Outlined.LockOpen,
                    title = "Passphrase",
                    value = if (hasPassphrase) "Protected" else "None",
                    highlighted = hasPassphrase,
                    onClick = onEditPassphrase,
                    enabled = !busy,
                )
                if (canDeliverInbox) {
                    val inboxLabel = when {
                        recipients.isEmpty() -> "Link only"
                        recipients.size == 1 && recipients.first() == "self" -> "My devices"
                        recipients.size == 1 -> "@${recipients.first()}"
                        else -> "${recipients.size} inboxes"
                    }
                    HorizontalDivider(
                        modifier = Modifier.padding(start = 68.dp),
                        thickness = 1.dp,
                        color = colors.line,
                    )
                    MobileSettingRow(
                        icon = Icons.Outlined.PersonAdd,
                        title = "Deliver to Inbox",
                        value = inboxLabel,
                        highlighted = recipients.isNotEmpty(),
                        onClick = onEditRecipients,
                        enabled = !busy,
                        modifier = Modifier.guideTarget("deliver-inbox"),
                    )
                }
            }
        }

        // 3. Full-width primary & nearby actions
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 18.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            if (overLimit) {
                Text(
                    text = "Exceeds your plan's ${Formatters.bytes(maxTransferBytes)} cloud limit. Send nearby over Wi-Fi has no size limit.",
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.accent,
                )
            }

            val cloudBusy = busy && !send.nearbyOnly
            val nearbyBusy = busy && send.nearbyOnly

            Button(
                onClick = onSendCloud,
                enabled = !busy && !overLimit,
                modifier = Modifier
                    .fillMaxWidth()
                    .height(54.dp),
                shape = RoundedCornerShape(14.dp),
                colors = ButtonDefaults.buttonColors(
                    containerColor = colors.button,
                    contentColor = colors.buttonInk,
                    disabledContainerColor = colors.button.copy(alpha = 0.62f),
                    disabledContentColor = colors.buttonInk.copy(alpha = 0.85f),
                ),
            ) {
                ButtonLeadingIcon(
                    loading = cloudBusy,
                    icon = Icons.AutoMirrored.Outlined.Send,
                    tint = colors.buttonInk,
                    size = 18.dp,
                )
                Spacer(Modifier.size(8.dp))
                Text(
                    text = "Send & get link",
                    style = MaterialTheme.typography.labelLarge,
                    maxLines = 1,
                    softWrap = false,
                    overflow = TextOverflow.Ellipsis,
                )
            }

            OutlinedButton(
                onClick = onSendNearby,
                enabled = !busy,
                modifier = Modifier
                    .fillMaxWidth()
                    .height(50.dp),
                shape = RoundedCornerShape(14.dp),
                border = BorderStroke(1.dp, colors.line),
                contentPadding = PaddingValues(horizontal = 16.dp, vertical = 10.dp),
            ) {
                ButtonLeadingIcon(
                    loading = nearbyBusy,
                    icon = Icons.Outlined.WifiTethering,
                    tint = if (busy) colors.muted else colors.ink,
                    size = 18.dp,
                )
                Spacer(Modifier.size(8.dp))
                Text(
                    text = "Send nearby over Wi-Fi",
                    color = if (busy) colors.muted else colors.ink,
                    style = MaterialTheme.typography.labelLarge,
                    maxLines = 1,
                    softWrap = false,
                    overflow = TextOverflow.Ellipsis,
                )
            }

            if (busy) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = send.activityLabel ?: "Preparing transfer",
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.muted,
                        modifier = Modifier.weight(1f),
                    )
                    TextButton(onClick = onCancel) {
                        Text("Cancel", maxLines = 1, softWrap = false)
                    }
                }
            }
        }
    }
}

@Composable
private fun ActiveSendTicket(
    send: SendUiState,
    compactOverlay: Boolean,
    onCopyLink: (String) -> Unit,
    onShareLink: (String) -> Unit,
    onShowLinkQr: () -> Unit,
    onShowNearbyQr: () -> Unit,
    onCopyNearbyCode: (String) -> Unit,
    onRetryNow: () -> Unit,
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
                            send.nearbyOnly -> "NEARBY TRANSFER · NO INTERNET NEEDED"
                            done -> "READY TO DOWNLOAD · NEEDS INTERNET"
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
                TransferProgressBar(progress = if (done) 1f else fraction, label = "Uploaded")
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text(
                        text = if (done) {
                            "${Formatters.bytes(send.total)} uploaded · locked end to end"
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
                if (!done && send.activityLabel == "Reconnecting") {
                    TextButton(onClick = onRetryNow) {
                        Text("Retry now", maxLines = 1, softWrap = false)
                    }
                }
            }

            if (!send.nearbyOnly) send.link?.let { link ->
                Surface(
                    shape = RoundedCornerShape(12.dp),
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
                    shape = RoundedCornerShape(12.dp),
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
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween,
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
                                    text = "Nearby · Same Wi-Fi, no internet",
                                    style = MaterialTheme.typography.labelMedium,
                                    color = colors.accent,
                                )
                            }
                            if (!send.nearbyOnly) {
                                TextButton(
                                    onClick = onShowNearbyQr,
                                    contentPadding = PaddingValues(horizontal = 8.dp, vertical = 2.dp),
                                ) {
                                    Icon(Icons.Outlined.QrCode2, contentDescription = null, modifier = Modifier.size(15.dp))
                                    Spacer(Modifier.size(4.dp))
                                    Text("Nearby QR", maxLines = 1, softWrap = false)
                                }
                            }
                        }
                        Text(
                            // People read these words out, so a line may only end between two of them.
                            text = code.replace("-", "-\u200B"),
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
            // Select payload strictly by active transport so a failed cloud link never leaks into NearbyOnly.
            val primaryTarget = if (send.nearbyOnly) send.nearbyCode else send.link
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
                    Text(
                        text = if (send.nearbyOnly) "Share Nearby code" else "Share link",
                        maxLines = 1,
                        softWrap = false,
                        overflow = TextOverflow.Ellipsis,
                    )
                }

                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    OutlinedButton(
                        onClick = { onCopyLink(primaryTarget) },
                        modifier = Modifier
                            .weight(1f)
                            .height(46.dp),
                        shape = RoundedCornerShape(14.dp),
                        contentPadding = PaddingValues(horizontal = 12.dp, vertical = 8.dp),
                    ) {
                        Icon(Icons.Outlined.ContentCopy, contentDescription = null, modifier = Modifier.size(17.dp))
                        Spacer(Modifier.size(6.dp))
                        Text("Copy", maxLines = 1, softWrap = false, overflow = TextOverflow.Ellipsis)
                    }
                    OutlinedButton(
                        onClick = if (send.nearbyOnly) onShowNearbyQr else onShowLinkQr,
                        modifier = Modifier
                            .weight(1f)
                            .height(46.dp),
                        shape = RoundedCornerShape(14.dp),
                        contentPadding = PaddingValues(horizontal = 12.dp, vertical = 8.dp),
                    ) {
                        Icon(Icons.Outlined.QrCode2, contentDescription = null, modifier = Modifier.size(17.dp))
                        Spacer(Modifier.size(6.dp))
                        Text(
                            text = if (send.nearbyOnly) "Nearby QR" else "Link QR",
                            maxLines = 1,
                            softWrap = false,
                            overflow = TextOverflow.Ellipsis,
                        )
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
                        maxLines = 1,
                        softWrap = false,
                    )
                }
                if (compactOverlay && onContinueInBackground != null) {
                    TextButton(onClick = onContinueInBackground) {
                        Text("Continue in background", maxLines = 1, softWrap = false)
                    }
                } else if (done) {
                    TextButton(onClick = onSendAnother) {
                        Icon(Icons.Outlined.Add, contentDescription = null, modifier = Modifier.size(18.dp))
                        Spacer(Modifier.size(4.dp))
                        Text("Send another", maxLines = 1, softWrap = false)
                    }
                }
            }
        },
    )
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ExpiryPickerSheet(
    current: Int,
    minMinutes: Int,
    maxMinutes: Int,
    onSelect: (Int) -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = BuraqThemeTokens.colors
    val presets = listOf(15, 60, 6 * 60, 12 * 60, 24 * 60, 48 * 60, 7 * 24 * 60, 30 * 24 * 60, 60 * 24 * 60)
        .filter { it in minMinutes..maxMinutes }
    val units = remember(maxMinutes) {
        if (maxMinutes >= 24 * 60) {
            listOf(ExpiryUnit.MINUTES, ExpiryUnit.HOURS, ExpiryUnit.DAYS)
        } else {
            listOf(ExpiryUnit.MINUTES, ExpiryUnit.HOURS)
        }
    }
    var customUnit by remember {
        mutableStateOf(
            when {
                current >= 24 * 60 && current % (24 * 60) == 0 && maxMinutes >= 24 * 60 -> ExpiryUnit.DAYS
                current >= 60 && current % 60 == 0 -> ExpiryUnit.HOURS
                else -> ExpiryUnit.MINUTES
            },
        )
    }
    var customAmount by remember {
        mutableStateOf(
            when (customUnit) {
                ExpiryUnit.DAYS -> (current / (24 * 60)).toString()
                ExpiryUnit.HOURS -> (current / 60).toString()
                ExpiryUnit.MINUTES -> current.toString()
            },
        )
    }
    val parsedAmount = customAmount.trim().toIntOrNull()
    val customMinutes = parsedAmount?.takeIf { it > 0 }?.let { amount ->
        val prod = amount.toLong() * customUnit.multiplierMinutes.toLong()
        if (prod <= Int.MAX_VALUE) prod.toInt() else Int.MAX_VALUE
    }
    val customValid = customMinutes != null && customMinutes in minMinutes..maxMinutes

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
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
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
                            label = {
                                Text(
                                    text = Formatters.ttlMinutes(mins),
                                    maxLines = 1,
                                    softWrap = false,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            },
                            modifier = Modifier.weight(1f),
                        )
                    }
                    repeat(3 - row.size) {
                        Spacer(Modifier.weight(1f))
                    }
                }
            }

            HorizontalDivider(thickness = 1.dp, color = colors.line)

            Text("Custom lifetime", style = MaterialTheme.typography.titleSmall, color = colors.ink)
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                OutlinedTextField(
                    value = customAmount,
                    onValueChange = { input -> customAmount = input.filter { it.isDigit() }.take(5) },
                    label = { Text("Amount") },
                    singleLine = true,
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                    modifier = Modifier.weight(0.9f),
                    shape = RoundedCornerShape(12.dp),
                )
                SingleChoiceSegmentedButtonRow(modifier = Modifier.weight(1.5f)) {
                    units.forEachIndexed { idx, unit ->
                        SegmentedButton(
                            selected = customUnit == unit,
                            onClick = { customUnit = unit },
                            shape = SegmentedButtonDefaults.itemShape(index = idx, count = units.size),
                            colors = SegmentedButtonDefaults.colors(
                                activeContainerColor = colors.lit,
                                activeContentColor = colors.accent,
                                activeBorderColor = colors.accent,
                                inactiveContainerColor = colors.surface,
                                inactiveContentColor = colors.muted,
                                inactiveBorderColor = colors.line,
                            ),
                        ) {
                            Text(unit.label, maxLines = 1, softWrap = false)
                        }
                    }
                }
            }
            Text(
                text = if (customValid) {
                    "Valid for ${Formatters.ttlMinutes(customMinutes!!)} (${Formatters.ttlMinutes(minMinutes)} to ${Formatters.ttlMinutes(maxMinutes)})."
                } else {
                    "Choose between ${Formatters.ttlMinutes(minMinutes)} and ${Formatters.ttlMinutes(maxMinutes)}."
                },
                style = MaterialTheme.typography.bodySmall,
                color = if (customValid) colors.muted else colors.error,
            )
            Button(
                onClick = { customMinutes?.let(onSelect) },
                enabled = customValid,
                modifier = Modifier
                    .fillMaxWidth()
                    .height(48.dp),
                shape = RoundedCornerShape(12.dp),
                colors = ButtonDefaults.buttonColors(
                    containerColor = colors.button,
                    contentColor = colors.buttonInk,
                ),
            ) {
                Text("Use custom lifetime", maxLines = 1, softWrap = false)
            }
            Spacer(Modifier.height(10.dp))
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
    val maxCustom = if (unlimitedAllowed || maxDownloads >= Formatters.UNLIMITED_DOWNLOADS) {
        Formatters.UNLIMITED_DOWNLOADS - 1
    } else {
        maxDownloads
    }
    val presets = buildList {
        listOf(1, 3, 5, 10, 25, 100, 200, 1000).filter { it <= maxDownloads }.forEach { add(it) }
        if (unlimitedAllowed) add(Formatters.UNLIMITED_DOWNLOADS)
    }
    var customInput by remember {
        mutableStateOf(
            if (current in 1..maxCustom) current.toString() else "10",
        )
    }
    val parsedCustom = customInput.trim().toIntOrNull()
    val customValid = parsedCustom != null && parsedCustom in 1..maxCustom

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
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text("Download limit", style = MaterialTheme.typography.titleLarge, color = colors.ink)
            Text(
                "Choose 1 for burn-after-reading, or set any exact count.",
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
                                    text = if (count >= Formatters.UNLIMITED_DOWNLOADS) "No limit" else count.toString(),
                                    maxLines = 1,
                                    softWrap = false,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            },
                            modifier = Modifier.weight(1f),
                        )
                    }
                    repeat(3 - row.size) {
                        Spacer(Modifier.weight(1f))
                    }
                }
            }

            HorizontalDivider(thickness = 1.dp, color = colors.line)

            Text("Custom limit", style = MaterialTheme.typography.titleSmall, color = colors.ink)
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                OutlinedTextField(
                    value = customInput,
                    onValueChange = { input -> customInput = input.filter { it.isDigit() }.take(5) },
                    label = { Text("Downloads (1-$maxCustom)") },
                    singleLine = true,
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                    modifier = Modifier.weight(1f),
                    shape = RoundedCornerShape(12.dp),
                )
                Button(
                    onClick = { parsedCustom?.let(onSelect) },
                    enabled = customValid,
                    modifier = Modifier.height(52.dp),
                    shape = RoundedCornerShape(12.dp),
                    colors = ButtonDefaults.buttonColors(
                        containerColor = colors.button,
                        contentColor = colors.buttonInk,
                    ),
                ) {
                    Text("Apply", maxLines = 1, softWrap = false)
                }
            }
            Text(
                text = if (customValid) {
                    "Link closes automatically after ${Formatters.downloadsLabel(parsedCustom!!)}."
                } else {
                    "Choose a whole number between 1 and $maxCustom."
                },
                style = MaterialTheme.typography.bodySmall,
                color = if (customValid) colors.muted else colors.error,
            )
            Spacer(Modifier.height(10.dp))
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
    var visible by remember { mutableStateOf(false) }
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
                "Locked into your link key before upload. Share the passphrase separately from the link.",
                style = MaterialTheme.typography.bodySmall,
                color = colors.muted,
            )
            OutlinedTextField(
                value = value,
                onValueChange = { value = it },
                label = { Text("Passphrase") },
                visualTransformation = if (visible) VisualTransformation.None else PasswordVisualTransformation(),
                trailingIcon = { PassphraseVisibilityToggle(visible) { visible = it } },
                singleLine = true,
                keyboardOptions = KeyboardOptions(
                    keyboardType = KeyboardType.Password,
                    autoCorrectEnabled = false,
                    imeAction = ImeAction.Done,
                ),
                keyboardActions = KeyboardActions(onDone = { onSave(value) }),
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(14.dp),
            )
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.End,
            ) {
                if (current.isNotBlank()) {
                    TextButton(onClick = { onSave("") }) {
                        Text("Remove", maxLines = 1, softWrap = false)
                    }
                }
                TextButton(onClick = onDismiss) {
                    Text("Cancel", maxLines = 1, softWrap = false)
                }
                Button(
                    onClick = { onSave(value) },
                    shape = RoundedCornerShape(12.dp),
                ) {
                    Text("Apply", maxLines = 1, softWrap = false)
                }
            }
            Spacer(Modifier.height(8.dp))
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun RecipientsSheet(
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

    fun cleanHandle(raw: String): String = raw.trim().removePrefix("@").lowercase()

    fun addTyped() {
        val clean = cleanHandle(handleInput)
        if (clean.isNotEmpty() && !list.contains(clean)) list = list + clean
        handleInput = ""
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
                .imePadding()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text("Deliver to Buraq Inbox", style = MaterialTheme.typography.titleLarge, color = colors.ink)
            Text(
                "Sealed privately to each recipient's devices before upload.",
                style = MaterialTheme.typography.bodySmall,
                color = colors.muted,
            )

            FilterChip(
                selected = list.contains("self"),
                onClick = {
                    list = if (list.contains("self")) list - "self" else list + "self"
                },
                label = { Text("Send to my own devices", maxLines = 1, softWrap = false) },
            )

            if (canSendToOthers) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    OutlinedTextField(
                        value = handleInput,
                        onValueChange = { handleInput = it.replace(" ", "") },
                        label = { Text("@handle") },
                        singleLine = true,
                        keyboardOptions = HandleKeyboard.copy(imeAction = ImeAction.Next),
                        keyboardActions = KeyboardActions(onNext = { addTyped() }),
                        modifier = Modifier.weight(1f),
                        shape = RoundedCornerShape(14.dp),
                    )
                    Button(
                        onClick = { addTyped() },
                        enabled = cleanHandle(handleInput).isNotEmpty(),
                        shape = RoundedCornerShape(12.dp),
                    ) {
                        Text("Add", maxLines = 1, softWrap = false)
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
                            label = {
                                Text(
                                    text = if (item == "self") "My devices ×" else "@$item ×",
                                    maxLines = 1,
                                    softWrap = false,
                                )
                            },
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
                TextButton(onClick = onDismiss) {
                    Text("Cancel", maxLines = 1, softWrap = false)
                }
                Button(
                    // A handle typed but not yet added is what the person meant to send to.
                    onClick = {
                        addTyped()
                        onSave(list, unlock)
                    },
                    shape = RoundedCornerShape(12.dp),
                ) {
                    Text("Done", maxLines = 1, softWrap = false)
                }
            }
            Spacer(Modifier.height(8.dp))
        }
    }
}

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.ui.screens

import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.core.tween
import androidx.compose.animation.animateContentSize
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.Send
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material.icons.outlined.FavoriteBorder
import androidx.compose.material.icons.outlined.KeyboardArrowDown
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material.icons.outlined.LockOpen
import androidx.compose.material.icons.outlined.PersonAdd
import androidx.compose.material.icons.outlined.PhotoLibrary
import androidx.compose.material.icons.outlined.QrCode2
import androidx.compose.material.icons.outlined.Share
import androidx.compose.material.icons.outlined.WifiTethering
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import fly.buraq.android.core.BuraqRepository
import fly.buraq.android.core.Formatters
import fly.buraq.android.core.GuideCues
import fly.buraq.android.core.MIN_TTL_MINUTES
import fly.buraq.android.core.NetworkReach
import fly.buraq.android.core.SendPhase
import fly.buraq.android.core.SendUiState
import fly.buraq.android.platform.CustomTabsHelper
import fly.buraq.android.ui.components.HandleKeyboard
import fly.buraq.android.ui.components.PassphraseVisibilityToggle
import fly.buraq.android.ui.components.QrScanPassSheet
import fly.buraq.android.ui.fold.Assurances
import fly.buraq.android.ui.fold.CardPaper
import fly.buraq.android.ui.fold.DeskAsk
import fly.buraq.android.ui.fold.DeskButton
import fly.buraq.android.ui.fold.DeskCheck
import fly.buraq.android.ui.fold.DeskChoose
import fly.buraq.android.ui.fold.DeskDrawer
import fly.buraq.android.ui.fold.DeskField
import fly.buraq.android.ui.fold.DeskIcon
import fly.buraq.android.ui.fold.DeskLink
import fly.buraq.android.ui.fold.DeskName
import fly.buraq.android.ui.fold.DeskNote
import fly.buraq.android.ui.fold.DeskProblem
import fly.buraq.android.ui.fold.DeskRow
import fly.buraq.android.ui.fold.DeskSay
import fly.buraq.android.ui.fold.arriving
import fly.buraq.android.ui.fold.DeskTiles
import fly.buraq.android.ui.fold.EnvelopePlace
import fly.buraq.android.ui.fold.FoldStage
import fly.buraq.android.ui.fold.Going
import fly.buraq.android.ui.fold.LinkPaper
import fly.buraq.android.ui.fold.Route
import fly.buraq.android.ui.fold.RouteChoice
import fly.buraq.android.ui.fold.Scene
import fly.buraq.android.ui.fold.SheetPaper
import fly.buraq.android.ui.fold.SixWords
import fly.buraq.android.ui.fold.Term
import fly.buraq.android.ui.fold.piecesOf
import fly.buraq.android.ui.guide.RegisterGuideCue
import fly.buraq.android.ui.guide.guideTarget
import fly.buraq.android.ui.theme.BuraqThemeTokens
import uniffi.buraq_mobile.PendingUploadInfo
import uniffi.buraq_mobile.SendChoice

private const val METERED_WARN_BYTES = 100L * 1024L * 1024L

/** Picked files listed before the rest fold away. */
private const val COLLAPSED_FILES = 3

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
    // While more files are being read, and while the sheet folds up, it still shows what was on it.
    var held by remember { mutableStateOf<SendUiState?>(null) }
    if (send.selection != null) held = send else if (send.phase == SendPhase.IDLE) held = null
    val chosen = if (send.selection != null) send else held

    val overLimit = options != null && (chosen?.selection?.size?.toLong() ?: 0L) > options!!.maxTransferBytes.toLong()
    val network = remember(send.phase) { repo.platformHooks.network() }
    val linkOff = when {
        overLimit -> "Over ${Formatters.bytes(options!!.maxTransferBytes.toLong())}"
        network == NetworkReach.NONE -> "No internet now"
        else -> null
    }
    var picked by rememberSaveable { mutableStateOf(Route.LINK) }
    val route = if (linkOff != null) Route.NEARBY else picked

    val busy = send.phase == SendPhase.INSPECTING || send.phase == SendPhase.PREPARING
    val scene = when (send.phase) {
        SendPhase.IDLE -> Scene.CARD
        SendPhase.INSPECTING, SendPhase.SELECTED, SendPhase.FAILED -> if (chosen != null) Scene.SHEET else Scene.CARD
        SendPhase.PREPARING, SendPhase.UPLOADING -> if (send.nearbyOnly) Scene.SEALED else Scene.AIR
        SendPhase.DONE -> if (send.nearbyOnly) Scene.SEALED else Scene.LINK
    }
    val fraction = when {
        send.phase == SendPhase.DONE -> 1f
        send.total > 0L -> send.done.toFloat() / send.total.toFloat()
        else -> 0f
    }

    val pickMedia = {
        photoPicker.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageAndVideo))
    }
    val pickFiles = { filePicker.launch(arrayOf("*/*")) }
    val copyLink: () -> Unit = {
        send.link?.let {
            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
            repo.copyCredentialToClipboard("Buraq link", it, "Link copied")
        }
    }
    val copyCode: () -> Unit = {
        send.nearbyCode?.let { repo.copyCredentialToClipboard("Nearby code", it, "Nearby code copied") }
    }
    val cardTouch = remember { MutableInteractionSource() }

    FoldStage(
        scene = scene,
        state = chosen ?: send,
        modifier = if (compactOverlay) Modifier else Modifier.fillMaxSize(),
        fill = !compactOverlay,
        pieces = piecesOf(fraction),
        press = cardTouch,
        paper = { shown, state ->
            when (shown) {
                Scene.CARD -> CardPaper(
                    title = if (send.phase == SendPhase.INSPECTING) "Looking through your files" else "Put files in here",
                    about = "Tap to choose, or share to Buraq from any app.",
                    touch = cardTouch,
                    enabled = !busy,
                    onClick = pickFiles,
                    height = if (compactOverlay) 168.dp else 238.dp,
                )

                Scene.SHEET -> SheetPaper {
                    ChosenFiles(
                        send = state,
                        busy = busy,
                        onRemove = repo::removePickedUri,
                        onClear = repo::resetSend,
                        onAddMedia = pickMedia,
                        onAddFiles = pickFiles,
                    )
                    RouteChoice(
                        value = route,
                        onChange = { picked = it },
                        enabled = !busy,
                        linkOff = linkOff,
                        modifier = Modifier.padding(top = 8.dp),
                    )
                    if (route == Route.LINK) {
                        LinkTerms(
                            ttlMinutes = ttlMinutes,
                            downloads = downloads,
                            hasPassphrase = passphrase.isNotBlank(),
                            recipients = recipients,
                            canDeliver = account != null &&
                                (options?.deliverToSelf == true || (options?.maxDeliveryRecipients ?: 0u) > 0u),
                            enabled = !busy,
                            onExpiry = { showExpirySheet = true },
                            onDownloads = { showDownloadsSheet = true },
                            onPassphrase = { showPassphraseSheet = true },
                            onRecipients = { showRecipientsSheet = true },
                        )
                    } else {
                        NearbyTerms()
                    }
                }

                Scene.LINK -> LinkPaper(send.link ?: state.link.orEmpty(), onCopy = copyLink)
                Scene.AIR, Scene.SEALED, Scene.EMPTY -> EnvelopePlace()
            }
        },
        words = {
            when (scene) {
                Scene.CARD -> {
                    if (send.phase != SendPhase.INSPECTING) {
                        // Only state a size the server has actually given.
                        val byLink = options?.maxTransferBytes?.toLong()?.let { "Up to ${Formatters.bytes(it)} by link. " }.orEmpty()
                        DeskSay(byLink + "Any size to someone nearby, even with no internet.")
                    }
                    if (!compactOverlay) {
                        if (pendingUploads.isNotEmpty()) {
                            IncompleteUploads(
                                uploads = pendingUploads,
                                onResume = resumeUpload,
                                onReselect = { cp ->
                                    resumeTarget = cp
                                    resumeFilePicker.launch(arrayOf("*/*"))
                                },
                                onClose = { closeTarget = it },
                            )
                        }
                        Spacer(Modifier.height(2.dp))
                        Assurances()
                        Spacer(Modifier.height(8.dp))
                    }
                }

                Scene.AIR, Scene.LINK -> {
                    val done = scene == Scene.LINK
                    DeskName(send.sent?.name ?: send.selection?.name ?: "Your files")
                    Column(
                        modifier = Modifier.fillMaxWidth().animateContentSize(tween(260)).arriving(scene),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        if (done) {
                            DeskNote(linkSummary(send, passphrase = send.sent?.locked == true))
                        } else {
                            val going = if (send.total > 0L && send.link != null) {
                                listOfNotNull(
                                    "${Formatters.bytes(send.done)} of ${Formatters.bytes(send.total)}",
                                    send.bytesPerSec.takeIf { it > 0L }?.let { "${Formatters.bytes(it)}/s" },
                                    Formatters.etaSeconds(send.total - send.done, send.bytesPerSec),
                                ).joinToString(", ")
                            } else {
                                null
                            }
                            Going(fraction, send.activityLabel ?: "Locking your files", "Upload progress", going)
                            DeskNote(
                                if (send.link != null) {
                                    "The link already works. Share it now, and downloads start while this uploads."
                                } else {
                                    "Your link appears here in a moment."
                                },
                            )
                        }
                    }
                    send.warning?.let { DeskNote(it, warn = true) }
                    send.sent?.delivered?.forEach {
                        val whose = if (it.handle.equals(account?.username, ignoreCase = true)) "your own devices" else "@${it.handle}"
                        DeskNote(if (it.status == "delivered") "Delivered to $whose" else "$whose: ${it.status}")
                    }
                    send.nearbyCode?.let { code ->
                        NearbyBeside(code, send, onCopy = copyCode, onQr = { qrMode = QrShareMode.NEARBY })
                    }
                    // Asked once the transfer has worked, not on every screen.
                    if (done && onOpenChipIn != null && account?.tier != "pro" &&
                        System.currentTimeMillis() > supportDismissedUntil
                    ) {
                        ChipInNudge(onOpen = onOpenChipIn, onDismiss = { repo.prefs.dismissSupportFor30Days() })
                    }
                }

                Scene.SEALED -> {
                    val code = send.nearbyCode
                    DeskSay(
                        when {
                            code == null -> "Finding this network"
                            send.nearbyReceived > 0 && send.nearbyReceiving == 0 ->
                                if (send.nearbyReceived == 1) "Handed over. It stays open for others." else "Handed to ${send.nearbyReceived} devices. It stays open for others."
                            send.nearbyReceiving > 0 -> "Handing it over now"
                            else -> "Read these six words to them"
                        },
                    )
                    Box(Modifier.animateContentSize(tween(260))) {
                        if (code != null) SixWords(code, onCopy = copyCode)
                    }
                    DeskNote(
                        "On the same Wi-Fi or hotspot, they open Receive and enter the words or scan the code. " +
                            "Keep Buraq open until they have it.",
                    )
                }

                Scene.SHEET, Scene.EMPTY -> Unit
            }
        },
        dock = {
            when (scene) {
                Scene.CARD -> {
                    send.problem?.let { DeskProblem(it.message, it.hint) }
                    if (send.phase == SendPhase.INSPECTING) {
                        DeskButton("Cancel", repo::resetSend, Modifier.fillMaxWidth(), quiet = true)
                    } else {
                        DeskRow {
                            DeskButton("Photos and videos", pickMedia, Modifier.weight(1.6f), icon = Icons.Outlined.PhotoLibrary)
                            DeskButton("Files", pickFiles, Modifier.weight(1f), icon = Icons.Outlined.Description, quiet = true, height = 56.dp)
                        }
                    }
                }

                Scene.SHEET -> {
                    send.problem?.let { DeskProblem(it.message, it.hint) }
                    // The link of a failed upload still works for whoever has it: carrying on with
                    // it beats sending everything again under a new one.
                    val interrupted = if (send.phase == SendPhase.FAILED) {
                        send.sent?.id?.let { id -> pendingUploads.firstOrNull { it.id == id } }
                    } else {
                        null
                    }
                    if (interrupted != null) {
                        DeskNote("The part that already uploaded is kept. Resume to finish under the same link.")
                        DeskButton("Resume upload", { resumeUpload(interrupted) }, Modifier.fillMaxWidth())
                    }
                    if (overLimit) {
                        DeskNote("This is over your limit for links. Nearby has no size limit, or remove some files.", warn = true)
                    } else if (network == NetworkReach.UNSURE && route == Route.LINK) {
                        DeskNote("This network may have no internet. Nearby still works on it.", warn = true)
                    }
                    if (route == Route.NEARBY) {
                        DeskButton(
                            text = "Send nearby",
                            onClick = repo::startNearbyOnlySend,
                            modifier = Modifier.fillMaxWidth(),
                            icon = Icons.Outlined.WifiTethering,
                            busy = busy,
                            quiet = interrupted != null,
                        )
                    } else {
                        DeskButton(
                            text = when {
                                interrupted != null -> "Send again as a new link"
                                recipients.isNotEmpty() -> "Fold and deliver"
                                else -> "Fold and send ${Formatters.bytes(chosen?.selection?.size?.toLong() ?: 0L)}"
                            },
                            onClick = ::triggerSend,
                            modifier = Modifier.fillMaxWidth(),
                            busy = busy,
                            quiet = interrupted != null,
                        )
                    }
                    if (send.phase == SendPhase.INSPECTING) DeskLink("Cancel", repo::resetSend)
                }

                Scene.AIR, Scene.LINK, Scene.SEALED -> {
                    val nearby = scene == Scene.SEALED
                    val done = scene == Scene.LINK
                    val target = if (nearby) send.nearbyCode else send.link
                    if (send.activityLabel == "Reconnecting" && !done && !nearby) {
                        DeskButton("Retry now", repo::retrySendJob, Modifier.fillMaxWidth(), quiet = true)
                    }
                    // Here from the start, so nothing moves when the link or the words arrive.
                    DeskRow {
                        val ready = target != null
                        if (nearby) {
                            DeskButton("Show the code", { qrMode = QrShareMode.NEARBY }, Modifier.weight(1f), icon = Icons.Outlined.QrCode2, enabled = ready)
                            DeskIcon(Icons.Outlined.ContentCopy, "Copy the six words", copyCode, enabled = ready)
                            DeskIcon(
                                Icons.Outlined.Share,
                                "Share the six words",
                                { target?.let { CustomTabsHelper.shareText(context, it, "Share Nearby code") } },
                                enabled = ready,
                            )
                        } else {
                            DeskButton(
                                "Share the link",
                                { target?.let { CustomTabsHelper.shareText(context, it, "Share Buraq link") } },
                                Modifier.weight(1f),
                                icon = Icons.Outlined.Share,
                                enabled = ready,
                            )
                            DeskIcon(Icons.Outlined.ContentCopy, "Copy link", copyLink, enabled = ready)
                            DeskIcon(Icons.Outlined.QrCode2, "Show the link as a QR code", { qrMode = QrShareMode.LINK }, enabled = ready)
                        }
                    }
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = if (done || compactOverlay) Arrangement.SpaceBetween else Arrangement.Center,
                    ) {
                        DeskLink(
                            text = when {
                                done -> "Burn now"
                                nearby -> "Stop sharing"
                                else -> "Cancel upload"
                            },
                            onClick = {
                                when {
                                    send.phase == SendPhase.PREPARING -> repo.cancelPreparingSend()
                                    send.phase == SendPhase.DONE && send.sent != null -> confirmBurn = true
                                    // Someone may already have the link: say it will stop working.
                                    send.link != null -> confirmCancel = true
                                    else -> send.jobId?.let(repo::cancelJob)
                                }
                            },
                            danger = true,
                        )
                        if (compactOverlay && onContinueInBackground != null) {
                            DeskLink(if (done) "Done" else "Continue in background", onContinueInBackground)
                        } else if (done) {
                            DeskLink(
                                "Send something else",
                                {
                                    repo.clearDraftSecrets()
                                    repo.resetSend()
                                },
                            )
                        }
                    }
                }

                Scene.EMPTY -> Unit
            }
        },
    )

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
                    "For someone on the same Wi-Fi. No internet needed."
                } else {
                    "${Formatters.bytes(send.total)}, opens anywhere with internet"
                },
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
        DeskAsk(
            title = "Burn this link now?",
            text = "It stops working at once and its files are deleted from the server.",
            confirm = "Burn it",
            keep = "Keep it open",
            onConfirm = {
                send.sent?.id?.let(repo::closeLink)
                repo.resetSend()
            },
            onClose = { confirmBurn = false },
        )
    }

    if (confirmCancel) {
        DeskAsk(
            title = "Stop this upload?",
            text = "The link stops working for anyone you already gave it to, and the uploaded part is deleted.",
            confirm = "Stop it",
            keep = "Keep uploading",
            onConfirm = { send.jobId?.let(repo::cancelJob) },
            onClose = { confirmCancel = false },
        )
    }

    closeTarget?.let { cp ->
        DeskAsk(
            title = "Close this upload?",
            text = "The link to “${cp.name}” stops working and the uploaded part is deleted.",
            confirm = "Close it",
            keep = "Keep it",
            onConfirm = { repo.abandonPendingUpload(cp.id) },
            onClose = { closeTarget = null },
        )
    }

    if (confirmMetered) {
        DeskAsk(
            title = "Use mobile data?",
            text = "This is ${Formatters.bytes(send.selection?.size?.toLong() ?: 0L)}, and you are not on Wi-Fi.",
            confirm = "Upload anyway",
            keep = "Wait for Wi-Fi",
            danger = false,
            onConfirm = ::launchCloudSend,
            onClose = { confirmMetered = false },
        )
    }
}

/** How long the link lives and what it asks for, in one sentence. */
private fun linkSummary(send: SendUiState, passphrase: Boolean): String {
    val sent = send.sent
    val open = sent?.expiresUnix?.let { Formatters.timeLeft(it.toLong()) }?.takeIf { it.isNotBlank() }
    val downloads = sent?.maxDownloads?.let { Formatters.downloadsLabel(it.toInt()).let { l -> if (l == "No limit") "no download limit" else l } }
    return listOfNotNull(
        Formatters.bytes(send.total),
        open,
        downloads,
        if (passphrase) "passphrase needed" else null,
    ).joinToString(", ") + ". Only someone with the link can unfold it."
}

/** What is in the letter, and the ways to put more in or take some out. */
@Composable
private fun ChosenFiles(
    send: SendUiState,
    busy: Boolean,
    onRemove: (Uri) -> Unit,
    onClear: () -> Unit,
    onAddMedia: () -> Unit,
    onAddFiles: () -> Unit,
) {
    val colors = BuraqThemeTokens.colors
    val sel = send.selection ?: return
    var showAll by remember { mutableStateOf(false) }
    Row(verticalAlignment = Alignment.Top) {
        Column(Modifier.weight(1f)) {
            Text(
                text = if (send.picked.size > 1) "${send.picked.size} files" else sel.name,
                style = MaterialTheme.typography.headlineSmall,
                color = colors.ink,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                text = Formatters.bytes(sel.size.toLong()) + if (sel.packed) ", packed as one ZIP" else "",
                style = MaterialTheme.typography.bodyMedium,
                color = colors.muted,
            )
        }
        IconButton(onClick = onClear, enabled = !busy, modifier = Modifier.offset(x = 10.dp, y = (-6).dp)) {
            Icon(Icons.Outlined.Close, contentDescription = "Clear selection", tint = colors.ink)
        }
    }
    if (send.picked.size > 1) {
        Column(Modifier.padding(top = 8.dp)) {
            (if (showAll) send.picked else send.picked.take(COLLAPSED_FILES)).forEach { item ->
                Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.height(36.dp)) {
                    Text(
                        text = item.name,
                        style = MaterialTheme.typography.bodyMedium,
                        color = colors.ink,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )
                    Text(
                        text = Formatters.bytes(item.size),
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.muted,
                        modifier = Modifier.padding(start = 10.dp),
                    )
                    IconButton(onClick = { onRemove(item.uri) }, enabled = !busy, modifier = Modifier.offset(x = 10.dp).size(44.dp)) {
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
    }
    Row(
        horizontalArrangement = Arrangement.spacedBy(20.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        DeskLink("Add photos", onAddMedia, enabled = !busy)
        DeskLink("Add files", onAddFiles, enabled = !busy)
        val hidden = send.picked.size - COLLAPSED_FILES
        if (hidden > 0) DeskLink(if (showAll) "Show fewer" else "Show $hidden more", { showAll = !showAll })
    }
}

@Composable
private fun LinkTerms(
    ttlMinutes: Int,
    downloads: Int,
    hasPassphrase: Boolean,
    recipients: List<String>,
    canDeliver: Boolean,
    enabled: Boolean,
    onExpiry: () -> Unit,
    onDownloads: () -> Unit,
    onPassphrase: () -> Unit,
    onRecipients: () -> Unit,
) {
    Column(Modifier.guideTarget("ticket-fields")) {
        Row(horizontalArrangement = Arrangement.spacedBy(18.dp)) {
            Term("Open for", Formatters.ttlMinutes(ttlMinutes), onExpiry, enabled, Modifier.weight(1f), Icons.Outlined.KeyboardArrowDown)
            Term("Downloads", Formatters.downloadsLabel(downloads), onDownloads, enabled, Modifier.weight(1f), Icons.Outlined.KeyboardArrowDown)
        }
        Row(horizontalArrangement = Arrangement.spacedBy(18.dp)) {
            Term(
                "Passphrase",
                if (hasPassphrase) "Set" else "None",
                onPassphrase,
                enabled,
                Modifier.weight(1f),
                if (hasPassphrase) Icons.Outlined.Lock else Icons.Outlined.LockOpen,
            )
            if (canDeliver) {
                Term(
                    "Deliver to inbox",
                    when {
                        recipients.isEmpty() -> "Link only"
                        recipients.size == 1 && recipients.first() == "self" -> "My devices"
                        recipients.size == 1 -> "@${recipients.first()}"
                        else -> "${recipients.size} inboxes"
                    },
                    onRecipients,
                    enabled,
                    Modifier.weight(1f).guideTarget("deliver-inbox"),
                    Icons.Outlined.PersonAdd,
                )
            }
        }
    }
}

@Composable
private fun NearbyTerms() {
    val colors = BuraqThemeTokens.colors
    Column(Modifier.padding(top = 14.dp, bottom = 4.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(
            "You get six words to read out, or a code to show.",
            style = MaterialTheme.typography.titleSmall,
            color = colors.ink,
        )
        Text(
            "The files go straight to a phone or computer on the same Wi-Fi or hotspot, locked on the way. " +
                "Nothing goes through the internet, there is no size limit, and it works when the internet is cut off.",
            style = MaterialTheme.typography.bodyMedium,
            color = colors.muted,
        )
    }
}

/** While a link uploads, someone in the same room can take the files directly. */
@Composable
private fun NearbyBeside(code: String, send: SendUiState, onCopy: () -> Unit, onQr: () -> Unit) {
    val colors = BuraqThemeTokens.colors
    Column(
        modifier = Modifier.fillMaxWidth().padding(top = 6.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth().padding(horizontal = 18.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(Modifier.weight(1f)) {
                Text("In the same room? Six words do it.", style = MaterialTheme.typography.titleMedium, color = colors.ink)
                Text(
                    text = when {
                        send.nearbyReceiving > 0 || send.nearbyReceived > 0 ->
                            "${send.nearbyReceiving} receiving, ${send.nearbyReceived} received"
                        else -> "Same Wi-Fi, no internet needed"
                    },
                    style = MaterialTheme.typography.bodyMedium,
                    color = colors.muted,
                )
            }
            DeskLink("Show code", onQr)
        }
        SixWords(code, onCopy)
    }
}

/** Uploads that stopped part way, each of which can carry on under its own link. */
@Composable
private fun IncompleteUploads(
    uploads: List<PendingUploadInfo>,
    onResume: (PendingUploadInfo) -> Unit,
    onReselect: (PendingUploadInfo) -> Unit,
    onClose: (PendingUploadInfo) -> Unit,
) {
    val colors = BuraqThemeTokens.colors
    Column(
        modifier = Modifier.fillMaxWidth().padding(horizontal = 18.dp, vertical = 6.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Text(
            text = if (uploads.size == 1) "One upload stopped part way" else "${uploads.size} uploads stopped part way",
            style = MaterialTheme.typography.titleSmall,
            color = colors.ink,
        )
        Text("Carry on under the same link, or close it.", style = MaterialTheme.typography.bodyMedium, color = colors.muted)
        uploads.forEach { cp ->
            HorizontalDivider(thickness = 1.dp, color = colors.line, modifier = Modifier.padding(top = 6.dp))
            Text(
                text = "${cp.name}, ${Formatters.bytes(cp.size.toLong())}",
                style = MaterialTheme.typography.bodyMedium,
                color = colors.ink,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.padding(top = 6.dp),
            )
            Row(horizontalArrangement = Arrangement.spacedBy(20.dp)) {
                DeskLink("Resume", { onResume(cp) })
                DeskLink("Choose the files again", { onReselect(cp) })
                DeskLink("Close", { onClose(cp) }, danger = true)
            }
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

    DeskDrawer("How long should it stay open?", onDismiss, "After that the link and its files are gone.") {
        DeskTiles(presets, current, onSelect) { Formatters.ttlMinutes(it) }
        Text(
            text = "Or set your own",
            style = MaterialTheme.typography.titleLarge,
            color = colors.ink,
            modifier = Modifier.padding(top = 28.dp),
        )
        Row(horizontalArrangement = Arrangement.spacedBy(16.dp), verticalAlignment = Alignment.Bottom) {
            DeskField(
                value = customAmount,
                onValue = { input -> customAmount = input.filter { it.isDigit() }.take(5) },
                label = "Amount",
                modifier = Modifier.weight(0.8f),
                keyboard = KeyboardOptions(keyboardType = KeyboardType.Number, imeAction = ImeAction.Done),
                onDone = { if (customValid) customMinutes?.let(onSelect) },
            )
            DeskChoose(units, customUnit, { customUnit = it }, Modifier.weight(2f)) { it.label }
        }
        Text(
            text = "Anything from ${Formatters.ttlMinutes(minMinutes)} to ${Formatters.ttlMinutes(maxMinutes)}.",
            style = MaterialTheme.typography.bodyMedium,
            color = if (customValid) colors.muted else colors.error,
            modifier = Modifier.padding(top = 10.dp, bottom = 18.dp),
        )
        DeskButton(
            text = if (customValid) "Keep it open ${Formatters.ttlMinutes(customMinutes!!)}" else "Keep it open",
            onClick = { customMinutes?.let(onSelect) },
            modifier = Modifier.fillMaxWidth(),
            enabled = customValid,
        )
    }
}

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

    DeskDrawer("How many downloads?", onDismiss, "Pick 1 and the link burns after it is opened once.") {
        DeskTiles(presets, current, onSelect) { if (it >= Formatters.UNLIMITED_DOWNLOADS) "No limit" else "%,d".format(java.util.Locale.US, it) }
        Text(
            text = "Or set your own",
            style = MaterialTheme.typography.titleLarge,
            color = colors.ink,
            modifier = Modifier.padding(top = 28.dp),
        )
        DeskField(
            value = customInput,
            onValue = { input -> customInput = input.filter { it.isDigit() }.take(5) },
            label = "Downloads",
            keyboard = KeyboardOptions(keyboardType = KeyboardType.Number, imeAction = ImeAction.Done),
            onDone = { if (customValid) parsedCustom?.let(onSelect) },
        )
        Text(
            text = "Any whole number from 1 to ${"%,d".format(java.util.Locale.US, maxCustom)}.",
            style = MaterialTheme.typography.bodyMedium,
            color = if (customValid) colors.muted else colors.error,
            modifier = Modifier.padding(top = 10.dp, bottom = 18.dp),
        )
        DeskButton(
            text = if (customValid) "Allow ${Formatters.downloadsLabel(parsedCustom!!)}" else "Allow",
            onClick = { parsedCustom?.let(onSelect) },
            modifier = Modifier.fillMaxWidth(),
            enabled = customValid,
        )
    }
}

@Composable
private fun PassphraseSheet(
    current: String,
    onSave: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = BuraqThemeTokens.colors
    var value by remember { mutableStateOf(current) }
    var visible by remember { mutableStateOf(false) }
    DeskDrawer("Add a passphrase", onDismiss, "The link will not open without it. Give it to them some other way than the link.") {
        DeskField(
            value = value,
            onValue = { value = it },
            label = "Passphrase",
            secret = !visible,
            keyboard = KeyboardOptions(
                keyboardType = KeyboardType.Password,
                autoCorrectEnabled = false,
                imeAction = ImeAction.Done,
            ),
            onDone = { onSave(value) },
            trailing = { PassphraseVisibilityToggle(visible) { visible = it } },
        )
        DeskButton("Use it", { onSave(value) }, Modifier.fillMaxWidth().padding(top = 22.dp), enabled = value.isNotEmpty() || current.isNotEmpty())
        if (current.isNotBlank()) DeskLink("Remove the passphrase", { onSave("") }, Modifier.padding(top = 8.dp), danger = true)
    }
}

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

    DeskDrawer("Send it to an inbox", onDismiss, "Sealed on this phone, so only their devices can open it.") {
        DeskCheck("My own devices", "Every browser, computer and phone you are signed in on.", list.contains("self")) {
            list = if (it) list + "self" else list - "self"
        }
        if (canSendToOthers) {
            DeskField(
                value = handleInput,
                onValue = { handleInput = it.replace(" ", "") },
                label = "Someone's @handle",
                modifier = Modifier.padding(top = 6.dp),
                keyboard = HandleKeyboard.copy(imeAction = ImeAction.Next),
                onDone = ::addTyped,
                trailing = { DeskLink("Add", ::addTyped, enabled = cleanHandle(handleInput).isNotEmpty()) },
            )
            for (person in list - "self") {
                DeskRow(Modifier.padding(top = 4.dp)) {
                    Text("@$person", style = MaterialTheme.typography.titleMedium, color = colors.ink, modifier = Modifier.weight(1f))
                    DeskLink("Remove", { list = list - person })
                }
            }
        }
        if (hasPassphrase && list.isNotEmpty()) {
            DeskCheck("Open without the passphrase", "Only for these inboxes. The link still asks for it.", unlock) { unlock = it }
        }
        DeskButton(
            text = "Done",
            // A handle typed but not yet added is what the person meant to send to.
            onClick = {
                addTyped()
                onSave(list, unlock)
            },
            modifier = Modifier.fillMaxWidth().padding(top = 20.dp),
        )
    }
}

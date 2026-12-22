// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.ui.screens

import android.content.ClipboardManager
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.OpenInNew
import androidx.compose.material.icons.outlined.CheckCircle
import androidx.compose.material.icons.outlined.ContentPaste
import androidx.compose.material.icons.outlined.Download
import androidx.compose.material.icons.outlined.Flag
import androidx.compose.material.icons.outlined.QrCodeScanner
import androidx.compose.material.icons.outlined.Share
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import fly.buraq.android.core.BuraqRepository
import fly.buraq.android.core.Formatters
import fly.buraq.android.core.ReceivePhase
import fly.buraq.android.core.ReceiveUiState
import fly.buraq.android.core.readable
import fly.buraq.android.platform.CustomTabsHelper
import fly.buraq.android.platform.PendingExport
import fly.buraq.android.ui.components.LinkKeyboard
import fly.buraq.android.ui.components.PassphraseVisibilityToggle
import fly.buraq.android.ui.components.QrScannerSheet
import fly.buraq.android.ui.components.ReportTransferSheet
import fly.buraq.android.ui.fold.DeskButton
import fly.buraq.android.ui.fold.DeskField
import fly.buraq.android.ui.fold.DeskLink
import fly.buraq.android.ui.fold.DeskNote
import fly.buraq.android.ui.fold.DeskProblem
import fly.buraq.android.ui.fold.DeskRow
import fly.buraq.android.ui.fold.DeskSay
import fly.buraq.android.ui.fold.EmptyPlace
import fly.buraq.android.ui.fold.EnvelopePlace
import fly.buraq.android.ui.fold.FoldStage
import fly.buraq.android.ui.fold.Going
import fly.buraq.android.ui.fold.Landing
import fly.buraq.android.ui.fold.Scene
import fly.buraq.android.ui.fold.SheetPaper
import fly.buraq.android.ui.theme.BuraqThemeTokens
import uniffi.buraq_mobile.InputKind

/** Steps during which a download isn't moving, so the step is more useful than the count. */
private val STALLED_LABELS = setOf("Reconnecting", "Waiting for sender")

@Composable
fun ReceiveScreen(repo: BuraqRepository) {
    val context = LocalContext.current
    val state by repo.receive.collectAsState()
    val pendingExports by repo.pendingExports.collectAsState()

    // A new link starts with an empty passphrase field.
    var passphrase by remember(state.found?.id) { mutableStateOf("") }
    var passphraseVisible by remember(state.found?.id) { mutableStateOf(false) }
    var showScanner by remember { mutableStateOf(false) }
    var showReport by remember { mutableStateOf(false) }

    // Whoever typed the passphrase has already broken the seal.
    var opened by rememberSaveable(state.found?.id?.toString(), state.nearbyOffer?.searchId?.toString()) { mutableStateOf(false) }
    val unsealed = opened || state.unlockedWithPassphrase

    var refused by remember { mutableIntStateOf(0) }
    LaunchedEffect(state.problem) { if (state.problem?.passphrase == true) refused++ }

    // Back steps out of a letter to the empty Receive page, as the on-screen ways out do.
    // A running download or MediaStore save is left alone so back returns to Send while it finishes.
    BackHandler(
        enabled = state.phase == ReceivePhase.LOCKED || state.phase == ReceivePhase.READY ||
            state.phase == ReceivePhase.DONE || state.phase == ReceivePhase.NEARBY_OFFER ||
            state.phase == ReceivePhase.LOOKING_UP,
    ) {
        if (state.phase == ReceivePhase.NEARBY_OFFER) repo.declineNearbyOffer() else repo.resetReceive()
    }

    val lookingUp = state.phase == ReceivePhase.LOOKING_UP
    val downloading = state.phase == ReceivePhase.DOWNLOADING
    val saving = state.phase == ReceivePhase.SAVING
    val done = state.phase == ReceivePhase.DONE
    val moving = downloading || saving
    val isCode = remember(state.input) {
        state.input.isNotBlank() &&
            runCatching { repo.classifyInput(state.input) }.getOrDefault(InputKind.UNKNOWN) == InputKind.NEARBY_CODE
    }

    val total = (state.file?.size?.toLong() ?: state.total).coerceAtLeast(1L)
    val fraction = if (done || saving) 1f else state.done.toFloat() / total.toFloat()

    val scene = when (state.phase) {
        ReceivePhase.IDLE, ReceivePhase.FAILED, ReceivePhase.LOOKING_UP -> Scene.EMPTY
        ReceivePhase.LOCKED -> Scene.SEALED
        ReceivePhase.READY, ReceivePhase.NEARBY_OFFER -> if (unsealed) Scene.SHEET else Scene.SEALED
        else -> Scene.SHEET
    }
    val breakSeal = { opened = true }

    FoldStage(
        scene = scene,
        state = state,
        modifier = Modifier.fillMaxSize(),
        refused = refused,
        paper = { shown, letter ->
            when (shown) {
                Scene.EMPTY -> EmptyPlace {
                    WhereFrom(
                        input = letter.input,
                        enabled = !lookingUp,
                        onInput = repo::setReceiveInput,
                        onOpen = { repo.lookupInput(state.input) },
                        onPaste = {
                            val clip = context.getSystemService(ClipboardManager::class.java)?.primaryClip
                            val text = clip?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.coerceToText(context)?.toString().orEmpty()
                            if (text.isNotBlank()) {
                                repo.setReceiveInput(text)
                                repo.lookupInput(text)
                            } else {
                                repo.showMessage("Clipboard is empty")
                            }
                        },
                    )
                }

                Scene.SHEET -> SheetPaper { Letter(letter) }
                else -> EnvelopePlace(onPress = breakSeal.takeIf { state.phase != ReceivePhase.LOCKED })
            }
        },
        words = {
            when {
                scene == Scene.EMPTY && lookingUp -> {
                    DeskSay(if (isCode) "Looking for the sender on this network" else state.activityLabel ?: "Opening the link")
                    if (isCode) DeskNote("Their Buraq needs to be open, on the same Wi-Fi or hotspot as this phone.")
                }

                scene == Scene.EMPTY -> {
                    DeskSay(
                        if (isCode) {
                            "Six words: nothing goes through the internet."
                        } else {
                            "Sender in the same room? Ask for their six words."
                        },
                    )
                    DeskNote(
                        if (isCode) {
                            "Buraq looks for the sender on this Wi-Fi or hotspot."
                        } else {
                            "Nearby works on the same Wi-Fi or hotspot, even with the internet cut off. No account needed either way."
                        },
                    )
                    val waiting = pendingExports.ifEmpty { listOfNotNull(state.pendingExport) }
                    if (waiting.isNotEmpty()) {
                        WaitingToSave(waiting, onRetry = repo::retryPendingExport, onDiscard = repo::discardPendingExport)
                    }
                }

                state.phase == ReceivePhase.LOCKED -> {
                    DeskSay("This one also needs a passphrase")
                    DeskNote("The sender should have told you some other way than the link.")
                }

                scene == Scene.SEALED -> {
                    val nearby = state.phase == ReceivePhase.NEARBY_OFFER
                    DeskSay(if (nearby) "Found it, on this network" else "Something was sent to you")
                    if (!nearby && state.found?.live == true) DeskNote("It is still being uploaded. You can start now and follow along.")
                }

                state.phase == ReceivePhase.NEARBY_OFFER ->
                    DeskNote("Straight from the sender's device. It skips the internet.")

                moving -> {
                    val still = state.done <= 0L || state.activityLabel in STALLED_LABELS
                    Going(
                        fraction = fraction,
                        // Name the step only while nothing is moving; otherwise count.
                        title = when {
                            saving -> "Saving"
                            still -> state.activityLabel ?: "Connecting"
                            state.viaNearby -> "Receiving nearby"
                            else -> "Receiving"
                        },
                        label = "Download progress",
                        detail = when {
                            saving -> state.activityLabel ?: "Copying the checked file into Downloads"
                            still -> null
                            else -> listOfNotNull(
                                "${Formatters.bytes(state.done)} of ${Formatters.bytes(total)}",
                                state.bytesPerSec.takeIf { it > 0L }?.let { "${Formatters.bytes(it)}/s" },
                                Formatters.etaSeconds(total - state.done, state.bytesPerSec),
                            ).joinToString(", ")
                        },
                        done = saving,
                    )
                    DeskNote(
                        when {
                            saving -> "Keep Buraq open for a moment."
                            state.viaNearby -> "Straight from the sender's device. It skips the internet."
                            else -> "It keeps going if you leave Buraq."
                        },
                    )
                }

                done -> {
                    DeskSay("Saved in Downloads, and whole")
                    if (state.viaNearby) DeskNote("It came straight across your network, not through the internet.")
                }

                else -> DeskNote("Every piece is checked as it arrives, then saved to your Downloads folder.")
            }
        },
        dock = {
            state.problem?.takeIf { !lookingUp && !moving && !done }?.let { DeskProblem(it.message, it.hint) }
            if (state.queuedTarget != null) {
                QueuedTransfer(state.phase, onKeep = repo::dismissQueuedReceive, onSwitch = repo::confirmReplaceReceiveWithQueued)
            }
            when {
                lookingUp -> DeskButton(if (isCode) "Stop looking" else "Cancel", repo::resetReceive, Modifier.fillMaxWidth(), quiet = true)

                scene == Scene.EMPTY -> DeskButton(
                    "Scan a code",
                    { showScanner = true },
                    Modifier.fillMaxWidth(),
                    icon = Icons.Outlined.QrCodeScanner,
                )

                state.phase == ReceivePhase.LOCKED -> {
                    val unlock = { if (passphrase.isNotBlank() && !state.unlocking) repo.unlockFoundLink(passphrase) }
                    DeskField(
                        value = passphrase,
                        onValue = { passphrase = it },
                        label = "Passphrase",
                        enabled = !state.unlocking,
                        secret = !passphraseVisible,
                        trailing = { PassphraseVisibilityToggle(passphraseVisible) { passphraseVisible = it } },
                        keyboard = KeyboardOptions(keyboardType = KeyboardType.Password, autoCorrectEnabled = false, imeAction = ImeAction.Done),
                        onDone = unlock,
                    )
                    DeskButton("Break the seal", unlock, Modifier.fillMaxWidth(), enabled = passphrase.isNotBlank(), busy = state.unlocking)
                }

                scene == Scene.SEALED -> DeskButton("Break the seal", breakSeal, Modifier.fillMaxWidth())

                state.phase == ReceivePhase.NEARBY_OFFER || state.phase == ReceivePhase.READY -> DeskButton(
                    text = if (state.problem != null) "Try again" else "Save to Downloads",
                    onClick = if (state.phase == ReceivePhase.READY) repo::startReceiveDownload else repo::acceptNearbyOffer,
                    modifier = Modifier.fillMaxWidth(),
                    icon = Icons.Outlined.Download,
                )

                downloading -> DeskButton(
                    "Cancel download",
                    { state.jobId?.let(repo::cancelJob) },
                    Modifier.fillMaxWidth(),
                    quiet = true,
                )

                done -> {
                    state.published?.let { saved ->
                        DeskRow {
                            DeskButton(
                                "Open",
                                { CustomTabsHelper.openDownloadedFile(context, saved.uri, saved.mimeType) },
                                Modifier.weight(1.4f),
                                icon = Icons.AutoMirrored.Outlined.OpenInNew,
                            )
                            DeskButton(
                                "Share",
                                { CustomTabsHelper.shareDownloadedFile(context, saved.uri, saved.mimeType) },
                                Modifier.weight(1f),
                                icon = Icons.Outlined.Share,
                                quiet = true,
                                height = 56.dp,
                            )
                        }
                    }
                }
            }
            if (scene != Scene.EMPTY && !saving) {
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                    when {
                        downloading -> Unit
                        state.phase == ReceivePhase.NEARBY_OFFER -> DeskLink("Not this one", repo::declineNearbyOffer)
                        done -> DeskLink("Receive something else", repo::resetReceive)
                        else -> DeskLink("Open a different link", repo::resetReceive)
                    }
                    Spacer(Modifier.weight(1f))
                    if (state.found != null) DeskLink("Report", { showReport = true }, icon = Icons.Outlined.Flag)
                }
            }
        },
    )

    if (showScanner) {
        QrScannerSheet(
            accepts = { runCatching { repo.classifyInput(it) }.getOrDefault(InputKind.UNKNOWN) != InputKind.UNKNOWN },
            onScanned = { text ->
                showScanner = false
                repo.setReceiveInput(text)
                repo.lookupInput(text)
            },
            onDismiss = { showScanner = false },
        )
    }

    if (showReport) {
        ReportTransferSheet(
            unlockedWithPassphrase = state.unlockedWithPassphrase,
            onSubmit = { reason, note, includeKey, includePass ->
                showReport = false
                repo.submitReport(reason, note, includeKey, includePass) { res ->
                    repo.showMessage(
                        res.fold({ "Report sent. Thank you." }, { it.readable("Could not send report.") }),
                    )
                }
            },
            onDismiss = { showReport = false },
        )
    }
}

/** Where a letter can come from: a link, or the six words of someone nearby. */
@Composable
private fun WhereFrom(input: String, enabled: Boolean, onInput: (String) -> Unit, onOpen: () -> Unit, onPaste: () -> Unit) {
    val colors = BuraqThemeTokens.colors
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(
            "What did they give you?",
            style = MaterialTheme.typography.headlineSmall,
            color = colors.ink,
        )
        Text("A link, or six words read out loud.", style = MaterialTheme.typography.bodyMedium, color = colors.muted)
    }
    DeskField(
        value = input,
        onValue = onInput,
        label = "Link or six words",
        enabled = enabled,
        keyboard = LinkKeyboard.copy(imeAction = ImeAction.Go),
        onDone = { if (input.isNotBlank()) onOpen() },
    )
    DeskRow {
        DeskButton("Paste", onPaste, Modifier.weight(1f), icon = Icons.Outlined.ContentPaste, quiet = true, enabled = enabled)
        DeskButton("Open", onOpen, Modifier.weight(1f), enabled = enabled && input.isNotBlank(), busy = !enabled, height = 50.dp)
    }
}

/** What the letter says: the file, and its pieces as they land. */
@Composable
private fun Letter(state: ReceiveUiState) {
    val colors = BuraqThemeTokens.colors
    val offer = state.nearbyOffer
    val file = state.file
    val done = state.phase == ReceivePhase.DONE
    val moving = state.phase == ReceivePhase.DOWNLOADING || state.phase == ReceivePhase.SAVING
    val size = file?.size?.toLong() ?: offer?.size ?: state.total
    Row {
        Column(Modifier.weight(1f)) {
            Text(
                text = state.published?.displayName ?: file?.name ?: offer?.name ?: state.pendingExport?.displayName ?: "Your files",
                style = MaterialTheme.typography.headlineSmall,
                color = colors.ink,
                maxLines = 3,
                overflow = TextOverflow.Ellipsis,
            )
            Spacer(Modifier.height(2.dp))
            Text(
                text = buildString {
                    append(Formatters.bytes(size))
                    if (offer != null && file == null && offer.archive) append(", ${offer.files} files in a ZIP")
                    else if (file?.archive == true) append(", several files in a ZIP")
                },
                style = MaterialTheme.typography.bodyLarge,
                color = colors.muted,
            )
        }
        if (done) {
            Icon(Icons.Outlined.CheckCircle, contentDescription = null, tint = colors.success, modifier = Modifier.size(30.dp))
        }
    }
    if (moving || done) {
        val total = size.coerceAtLeast(1L).toFloat()
        Landing(
            fraction = if (state.phase == ReceivePhase.DOWNLOADING) state.done / total else 1f,
            edge = if (state.phase == ReceivePhase.DOWNLOADING && state.senderDone > 0L) state.senderDone / total else null,
            modifier = Modifier.padding(top = 18.dp),
        )
    } else {
        Spacer(Modifier.height(84.dp))
        Text(
            "Locked by the sender, unlocked on this phone. Nobody in between can read it.",
            style = MaterialTheme.typography.bodyMedium,
            color = colors.muted,
        )
    }
}

/** Finished downloads that did not fit into the Downloads folder yet. */
@Composable
private fun WaitingToSave(waiting: List<PendingExport>, onRetry: (PendingExport) -> Unit, onDiscard: (PendingExport) -> Unit) {
    val colors = BuraqThemeTokens.colors
    Column(
        modifier = Modifier.fillMaxWidth().padding(horizontal = 18.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Text("Waiting to be saved", style = MaterialTheme.typography.titleSmall, color = colors.ink)
        Text(
            "These arrived whole and are kept safely on this phone, but could not be copied into Downloads. " +
                "Free some space if needed, then save. It uses no other download.",
            style = MaterialTheme.typography.bodyMedium,
            color = colors.muted,
        )
        waiting.forEach { item ->
            HorizontalDivider(thickness = 1.dp, color = colors.line, modifier = Modifier.padding(top = 6.dp))
            Text(
                "${item.displayName}, ${Formatters.bytes(item.size)}",
                style = MaterialTheme.typography.bodyMedium,
                color = colors.ink,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.padding(top = 6.dp),
            )
            Row(horizontalArrangement = Arrangement.spacedBy(20.dp)) {
                DeskLink("Save it now", { onRetry(item) })
                DeskLink("Discard", { onDiscard(item) }, danger = true)
            }
        }
    }
}

/** A link that arrived while another transfer was on screen waits here until someone decides. */
@Composable
private fun QueuedTransfer(phase: ReceivePhase, onKeep: () -> Unit, onSwitch: () -> Unit) {
    val colors = BuraqThemeTokens.colors
    val downloading = phase == ReceivePhase.DOWNLOADING
    val saving = phase == ReceivePhase.SAVING
    Column(
        modifier = Modifier.fillMaxWidth().background(colors.soft, RoundedCornerShape(12.dp)).padding(horizontal = 16.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(3.dp),
    ) {
        Text("Another letter is waiting", style = MaterialTheme.typography.titleSmall, color = colors.ink)
        Text(
            text = when {
                saving -> "You can open it as soon as this one is in your Downloads folder."
                downloading -> "Switching now cancels this download and may use up its last one."
                else -> "It arrived while your last download was running."
            },
            style = MaterialTheme.typography.bodyMedium,
            color = colors.muted,
        )
        Row(horizontalArrangement = Arrangement.spacedBy(20.dp)) {
            DeskLink(if (downloading) "Switch now" else "Open it", onSwitch, enabled = !saving, danger = downloading)
            DeskLink(if (downloading || saving) "Keep this one" else "Not now", onKeep)
        }
    }
}

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.ui.screens

import android.content.ClipboardManager
import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.OpenInNew
import androidx.compose.material.icons.outlined.CheckCircle
import androidx.compose.material.icons.outlined.ContentPaste
import androidx.compose.material.icons.outlined.Download
import androidx.compose.material.icons.outlined.Flag
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material.icons.outlined.QrCodeScanner
import androidx.compose.material.icons.outlined.Share
import androidx.compose.material.icons.outlined.WifiTethering
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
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
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import fly.buraq.android.core.BuraqRepository
import fly.buraq.android.core.Formatters
import fly.buraq.android.core.readable
import fly.buraq.android.core.ReceivePhase
import fly.buraq.android.platform.CustomTabsHelper
import fly.buraq.android.ui.components.Lanternwing
import fly.buraq.android.ui.components.LinkKeyboard
import fly.buraq.android.ui.components.PassphraseVisibilityToggle
import fly.buraq.android.ui.components.ProblemBanner
import fly.buraq.android.ui.components.QrScannerSheet
import fly.buraq.android.ui.components.SmoothSpinner
import fly.buraq.android.ui.components.ReportTransferSheet
import fly.buraq.android.ui.components.SurfaceCard
import fly.buraq.android.ui.components.TicketCard
import fly.buraq.android.ui.components.TransferProgressBar
import fly.buraq.android.ui.theme.BuraqThemeTokens
import uniffi.buraq_mobile.InputKind

/** Steps during which a download isn't moving, so the step is more useful than the count. */
private val STALLED_LABELS = setOf("Reconnecting", "Waiting for sender")

@Composable
fun ReceiveScreen(repo: BuraqRepository) {
    val colors = BuraqThemeTokens.colors
    val context = LocalContext.current
    val haptic = LocalHapticFeedback.current
    val state by repo.receive.collectAsState()
    val pendingExports by repo.pendingExports.collectAsState()

    // A new link starts with an empty passphrase field.
    var passphrase by remember(state.found?.id) { mutableStateOf("") }
    var passphraseVisible by remember(state.found?.id) { mutableStateOf(false) }
    var showScanner by remember { mutableStateOf(false) }
    var showReport by remember { mutableStateOf(false) }

    LaunchedEffect(state.problem) {
        if (state.problem?.passphrase == true) {
            haptic.performHapticFeedback(HapticFeedbackType.LongPress)
        }
    }

    // Back steps out of a ticket to the empty Receive page, as the on-screen Back and Clear do.
    // A running download or MediaStore save is left alone so back returns to Send while it finishes.
    BackHandler(
        enabled = state.phase == ReceivePhase.LOCKED || state.phase == ReceivePhase.READY ||
            state.phase == ReceivePhase.DONE || state.phase == ReceivePhase.NEARBY_OFFER ||
            state.phase == ReceivePhase.LOOKING_UP,
    ) {
        if (state.phase == ReceivePhase.NEARBY_OFFER) repo.declineNearbyOffer() else repo.resetReceive()
    }

    val receiveStage = when (state.phase) {
        ReceivePhase.IDLE, ReceivePhase.FAILED, ReceivePhase.LOOKING_UP -> 0
        ReceivePhase.LOCKED -> 1
        else -> 2
    }

    AnimatedContent(
        targetState = receiveStage,
        transitionSpec = {
            (slideInVertically(tween(220, easing = FastOutSlowInEasing)) { it / 28 } + fadeIn(tween(200)))
                .togetherWith(fadeOut(tween(140)))
        },
        label = "receiveStage",
    ) { _ ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .verticalScroll(rememberScrollState())
                .padding(vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            if (state.queuedTarget != null) {
                QueuedTransferCard(
                    phase = state.phase,
                    onKeep = repo::dismissQueuedReceive,
                    onSwitch = repo::confirmReplaceReceiveWithQueued,
                )
            }

            when (state.phase) {
            ReceivePhase.IDLE, ReceivePhase.FAILED, ReceivePhase.LOOKING_UP -> {
                val lookingUp = state.phase == ReceivePhase.LOOKING_UP
                Column(
                    modifier = Modifier.padding(horizontal = 18.dp, vertical = 8.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Text(
                        text = buildAnnotatedString {
                            append("Receive ")
                            withStyle(SpanStyle(fontStyle = FontStyle.Italic, color = colors.accent)) {
                                append("a transfer.")
                            }
                        },
                        style = MaterialTheme.typography.displaySmall,
                        color = colors.brand,
                    )
                    Text(
                        text = "Scan a QR code, paste a Buraq link, or enter a 6-word Nearby code.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = colors.muted,
                    )
                }

                if (state.problem != null && !lookingUp) {
                    ProblemBanner(
                        message = state.problem!!.message,
                        hint = state.problem!!.hint,
                    )
                }

                val failedExport = state.pendingExport
                if (state.phase == ReceivePhase.FAILED && failedExport != null) {
                    SurfaceCard {
                        Text(
                            text = "COULD NOT FINISH SAVING TO DOWNLOADS",
                            style = MaterialTheme.typography.labelSmall,
                            color = colors.error,
                        )
                        Text(
                            text = failedExport.displayName,
                            style = MaterialTheme.typography.titleMedium,
                            color = colors.ink,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Text(
                            text = "${Formatters.bytes(failedExport.size)} verified and kept safely on this phone. Free space if needed and retry without using another download.",
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.muted,
                        )
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            Button(
                                onClick = { repo.retryPendingExport(failedExport) },
                                modifier = Modifier.weight(1f),
                                shape = RoundedCornerShape(14.dp),
                                colors = ButtonDefaults.buttonColors(
                                    containerColor = colors.button,
                                    contentColor = colors.buttonInk,
                                ),
                            ) {
                                Text("Retry save", maxLines = 1, softWrap = false)
                            }
                            OutlinedButton(
                                onClick = { repo.discardPendingExport(failedExport) },
                                modifier = Modifier.weight(1f),
                                shape = RoundedCornerShape(14.dp),
                            ) {
                                Text("Discard copy", color = colors.error, maxLines = 1, softWrap = false)
                            }
                        }
                    }
                }

                SurfaceCard {
                    Button(
                        onClick = { showScanner = true },
                        enabled = !lookingUp,
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(52.dp),
                        shape = RoundedCornerShape(14.dp),
                        colors = ButtonDefaults.buttonColors(
                            containerColor = colors.button,
                            contentColor = colors.buttonInk,
                        ),
                    ) {
                        Icon(Icons.Outlined.QrCodeScanner, contentDescription = null, modifier = Modifier.size(20.dp))
                        Spacer(Modifier.size(10.dp))
                        Text("Scan QR code", style = MaterialTheme.typography.labelLarge, maxLines = 1, softWrap = false)
                    }

                    OutlinedTextField(
                        value = state.input,
                        onValueChange = repo::setReceiveInput,
                        label = { Text("Buraq link or 6-word Nearby code") },
                        singleLine = true,
                        enabled = !lookingUp,
                        modifier = Modifier.fillMaxWidth(),
                        shape = RoundedCornerShape(14.dp),
                        keyboardOptions = LinkKeyboard.copy(imeAction = ImeAction.Go),
                        keyboardActions = KeyboardActions(onGo = { if (!lookingUp) repo.lookupInput(state.input) }),
                    )

                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        OutlinedButton(
                            onClick = {
                                val cm = context.getSystemService(ClipboardManager::class.java)
                                val text = cm?.primaryClip?.getItemAt(0)?.coerceToText(context)?.toString().orEmpty()
                                if (text.isNotBlank()) {
                                    repo.setReceiveInput(text)
                                    repo.lookupInput(text)
                                } else {
                                    repo.showMessage("Clipboard is empty")
                                }
                            },
                            enabled = !lookingUp,
                            modifier = Modifier.weight(1f),
                            shape = RoundedCornerShape(14.dp),
                            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
                        ) {
                            Icon(Icons.Outlined.ContentPaste, contentDescription = null, modifier = Modifier.size(17.dp))
                            Spacer(Modifier.size(6.dp))
                            Text("Paste", maxLines = 1, softWrap = false)
                        }

                        Button(
                            onClick = { repo.lookupInput(state.input) },
                            enabled = !lookingUp && state.input.isNotBlank(),
                            modifier = Modifier.weight(1f),
                            shape = RoundedCornerShape(14.dp),
                            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
                            colors = ButtonDefaults.buttonColors(
                                containerColor = colors.button,
                                contentColor = colors.buttonInk,
                                disabledContainerColor = colors.button.copy(alpha = 0.62f),
                                disabledContentColor = colors.buttonInk.copy(alpha = 0.85f),
                            ),
                        ) {
                            if (lookingUp) {
                                SmoothSpinner(size = 16.dp, color = colors.buttonInk)
                                Spacer(Modifier.size(8.dp))
                            }
                            Text("Find", maxLines = 1, softWrap = false)
                        }
                    }

                    if (lookingUp) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(
                                text = state.activityLabel ?: "Checking transfer details",
                                style = MaterialTheme.typography.bodySmall,
                                color = colors.muted,
                            )
                            TextButton(onClick = repo::resetReceive) {
                                Text("Cancel", maxLines = 1, softWrap = false)
                            }
                        }
                    }
                }

                val remainingPending = pendingExports.filter { it.id != failedExport?.id }
                if (!lookingUp && remainingPending.isNotEmpty()) {
                    SurfaceCard {
                        Text(
                            text = "WAITING TO SAVE TO DOWNLOADS",
                            style = MaterialTheme.typography.labelSmall,
                            color = colors.accent,
                        )
                        Text(
                            text = "These verified downloads finished earlier but could not be copied into Downloads yet.",
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.muted,
                        )
                        remainingPending.forEach { pending ->
                            Surface(
                                shape = RoundedCornerShape(12.dp),
                                color = colors.surfaceElevated,
                                border = BorderStroke(1.dp, colors.line),
                                modifier = Modifier.fillMaxWidth(),
                            ) {
                                Column(
                                    modifier = Modifier.padding(12.dp),
                                    verticalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    Text(
                                        text = pending.displayName,
                                        style = MaterialTheme.typography.titleSmall,
                                        color = colors.ink,
                                        maxLines = 2,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    Text(
                                        text = Formatters.bytes(pending.size),
                                        style = MaterialTheme.typography.bodySmall,
                                        color = colors.muted,
                                    )
                                    Row(
                                        modifier = Modifier.fillMaxWidth(),
                                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                                    ) {
                                        Button(
                                            onClick = { repo.retryPendingExport(pending) },
                                            modifier = Modifier.weight(1f),
                                            shape = RoundedCornerShape(12.dp),
                                            colors = ButtonDefaults.buttonColors(
                                                containerColor = colors.button,
                                                contentColor = colors.buttonInk,
                                            ),
                                        ) {
                                            Text("Retry save", maxLines = 1, softWrap = false)
                                        }
                                        TextButton(
                                            onClick = { repo.discardPendingExport(pending) },
                                        ) {
                                            Text("Discard", color = colors.error, maxLines = 1, softWrap = false)
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }

            ReceivePhase.LOCKED -> {
                if (state.problem != null) {
                    ProblemBanner(message = state.problem!!.message, hint = state.problem!!.hint)
                }
                TicketCard(
                    header = {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            Icon(Icons.Outlined.Lock, contentDescription = null, tint = colors.accent)
                            Column {
                                Text("PASSPHRASE PROTECTED", style = MaterialTheme.typography.labelSmall, color = colors.accent)
                                Text(
                                    text = "Unlock this transfer",
                                    style = MaterialTheme.typography.titleLarge,
                                    color = colors.ink,
                                )
                            }
                        }
                        Text(
                            text = "The file name and contents stay sealed until you enter the sender's passphrase.",
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.muted,
                        )
                        OutlinedTextField(
                            value = passphrase,
                            onValueChange = { passphrase = it },
                            label = { Text("Passphrase") },
                            visualTransformation = if (passphraseVisible) VisualTransformation.None else PasswordVisualTransformation(),
                            trailingIcon = { PassphraseVisibilityToggle(passphraseVisible) { passphraseVisible = it } },
                            singleLine = true,
                            enabled = !state.unlocking,
                            modifier = Modifier.fillMaxWidth(),
                            shape = RoundedCornerShape(14.dp),
                            keyboardOptions = KeyboardOptions(
                                keyboardType = KeyboardType.Password,
                                autoCorrectEnabled = false,
                                imeAction = ImeAction.Done,
                            ),
                            keyboardActions = KeyboardActions(
                                onDone = {
                                    if (passphrase.isNotBlank()) repo.unlockFoundLink(passphrase)
                                },
                            ),
                        )
                    },
                    stub = {
                        Button(
                            onClick = { repo.unlockFoundLink(passphrase) },
                            enabled = passphrase.isNotBlank() && !state.unlocking,
                            modifier = Modifier
                                .fillMaxWidth()
                                .height(50.dp),
                            shape = RoundedCornerShape(14.dp),
                            colors = ButtonDefaults.buttonColors(
                                containerColor = colors.button,
                                contentColor = colors.buttonInk,
                                disabledContainerColor = colors.button.copy(alpha = 0.62f),
                                disabledContentColor = colors.buttonInk.copy(alpha = 0.85f),
                            ),
                        ) {
                            if (state.unlocking) {
                                SmoothSpinner(size = 16.dp, color = colors.buttonInk)
                                Spacer(Modifier.size(8.dp))
                                Text("Unlocking", maxLines = 1, softWrap = false)
                            } else {
                                Text("Unlock", maxLines = 1, softWrap = false)
                            }
                        }
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            TextButton(onClick = repo::resetReceive) { Text("Back", maxLines = 1, softWrap = false) }
                            TextButton(onClick = { showReport = true }) {
                                Icon(Icons.Outlined.Flag, contentDescription = null, modifier = Modifier.size(16.dp))
                                Spacer(Modifier.size(4.dp))
                                Text("Report", maxLines = 1, softWrap = false)
                            }
                        }
                    },
                )
            }

            ReceivePhase.NEARBY_OFFER -> {
                val offer = state.nearbyOffer
                if (offer != null) {
                    TicketCard(
                        header = {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Icon(Icons.Outlined.WifiTethering, contentDescription = null, tint = colors.accent)
                                Text("NEARBY ON WI-FI", style = MaterialTheme.typography.labelSmall, color = colors.accent)
                            }
                            Text(
                                text = offer.name,
                                style = MaterialTheme.typography.titleLarge,
                                color = colors.ink,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                            )
                            Text(
                                text = buildString {
                                    append(Formatters.bytes(offer.size))
                                    if (offer.archive) append(" · ${offer.files} files (ZIP)")
                                },
                                style = MaterialTheme.typography.bodySmall,
                                color = colors.muted,
                            )
                        },
                        stub = {
                            Button(
                                onClick = repo::acceptNearbyOffer,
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
                                Text("Accept & save to Downloads", maxLines = 1, softWrap = false)
                            }
                            TextButton(
                                onClick = repo::declineNearbyOffer,
                                modifier = Modifier.align(Alignment.CenterHorizontally),
                            ) {
                                Text("Decline", maxLines = 1, softWrap = false)
                            }
                        },
                    )
                }
            }

            ReceivePhase.READY, ReceivePhase.DOWNLOADING, ReceivePhase.SAVING, ReceivePhase.DONE -> {
                if (state.phase == ReceivePhase.READY && state.problem != null) {
                    ProblemBanner(message = state.problem!!.message, hint = state.problem!!.hint)
                }
                val file = state.file
                val downloading = state.phase == ReceivePhase.DOWNLOADING
                val saving = state.phase == ReceivePhase.SAVING
                val done = state.phase == ReceivePhase.DONE

                val total = (file?.size?.toLong() ?: state.total).coerceAtLeast(1L)
                val progress = if (done || saving) 1f else (state.done.toFloat() / total.toFloat())
                val senderEdge = if (downloading && state.senderDone > 0L) {
                    (state.senderDone.toFloat() / total.toFloat()).coerceIn(0f, 1f)
                } else {
                    null
                }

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
                                        done -> "SAVED IN DOWNLOADS"
                                        saving -> "SAVING TO DOWNLOADS"
                                        downloading && state.viaNearby -> "RECEIVING NEARBY"
                                        state.found?.live == true -> "LIVE STREAMING TRANSFER"
                                        downloading -> "DOWNLOADING"
                                        else -> "READY TO DOWNLOAD"
                                    },
                                    style = MaterialTheme.typography.labelSmall,
                                    color = if (done) colors.success else colors.accent,
                                )
                                Spacer(Modifier.height(4.dp))
                                Text(
                                    text = state.published?.displayName ?: file?.name ?: state.pendingExport?.displayName ?: "Transfer",
                                    style = MaterialTheme.typography.titleLarge,
                                    color = colors.ink,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                Text(
                                    text = buildString {
                                        append(Formatters.bytes(file?.size?.toLong() ?: state.total))
                                        if (file?.archive == true) append(" · ZIP archive")
                                    },
                                    style = MaterialTheme.typography.bodySmall,
                                    color = colors.muted,
                                )
                            }
                            if (done) {
                                Icon(
                                    Icons.Outlined.CheckCircle,
                                    contentDescription = null,
                                    tint = colors.success,
                                    modifier = Modifier.size(32.dp),
                                )
                            } else if (downloading || saving) {
                                Lanternwing(size = 34.dp, animated = true, withGlow = true)
                            }
                        }

                        if (downloading || saving || done) {
                            TransferProgressBar(
                                progress = progress,
                                senderEdge = senderEdge,
                                label = if (saving || done) "Saved" else "Downloaded",
                            )
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.SpaceBetween,
                            ) {
                                Text(
                                    text = when {
                                        done -> "Verified intact on this device"
                                        saving -> state.activityLabel ?: "Copying verified file into Downloads..."
                                        // Name the step only while nothing is moving; otherwise count.
                                        state.done <= 0L || state.activityLabel in STALLED_LABELS ->
                                            state.activityLabel ?: "Connecting"
                                        else -> "${Formatters.bytes(state.done)} of ${Formatters.bytes(total)}"
                                    },
                                    style = MaterialTheme.typography.bodySmall,
                                    color = colors.muted,
                                )
                                if (downloading && state.bytesPerSec > 0L) {
                                    val eta = Formatters.etaSeconds(total - state.done, state.bytesPerSec)
                                    Text(
                                        text = "${Formatters.bytes(state.bytesPerSec)}/s" + (eta?.let { " · $it" } ?: ""),
                                        style = MaterialTheme.typography.bodySmall,
                                        color = colors.subtle,
                                    )
                                }
                            }
                        }
                    },
                    stub = {
                        when (state.phase) {
                            ReceivePhase.READY -> {
                                Button(
                                    onClick = repo::startReceiveDownload,
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .height(52.dp),
                                    shape = RoundedCornerShape(14.dp),
                                    colors = ButtonDefaults.buttonColors(
                                        containerColor = colors.button,
                                        contentColor = colors.buttonInk,
                                    ),
                                ) {
                                    Icon(Icons.Outlined.Download, contentDescription = null, modifier = Modifier.size(18.dp))
                                    Spacer(Modifier.size(8.dp))
                                    Text(
                                        text = if (state.problem != null) "Try again" else "Save to Downloads",
                                        maxLines = 1,
                                        softWrap = false,
                                    )
                                }
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                ) {
                                    TextButton(onClick = repo::resetReceive) { Text("Clear", maxLines = 1, softWrap = false) }
                                    if (state.found != null) {
                                        TextButton(onClick = { showReport = true }) {
                                            Icon(Icons.Outlined.Flag, contentDescription = null, modifier = Modifier.size(16.dp))
                                            Spacer(Modifier.size(4.dp))
                                            Text("Report", maxLines = 1, softWrap = false)
                                        }
                                    }
                                }
                            }

                            ReceivePhase.DOWNLOADING -> {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    TextButton(
                                        onClick = { state.jobId?.let(repo::cancelJob) },
                                    ) {
                                        Text("Cancel download", color = colors.error, maxLines = 1, softWrap = false)
                                    }
                                    if (state.found != null) {
                                        TextButton(onClick = { showReport = true }) { Text("Report", maxLines = 1, softWrap = false) }
                                    }
                                }
                            }

                            ReceivePhase.SAVING -> {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    SmoothSpinner(size = 16.dp, color = colors.accent)
                                    Text(
                                        text = "Finishing save to Downloads. Keep Buraq open for a moment.",
                                        style = MaterialTheme.typography.bodySmall,
                                        color = colors.muted,
                                    )
                                }
                            }

                            ReceivePhase.DONE -> {
                                val pub = state.published
                                if (pub != null) {
                                    Row(
                                        modifier = Modifier.fillMaxWidth(),
                                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                                    ) {
                                        Button(
                                            onClick = {
                                                CustomTabsHelper.openDownloadedFile(context, pub.uri, pub.mimeType)
                                            },
                                            modifier = Modifier.weight(1f),
                                            shape = RoundedCornerShape(14.dp),
                                            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
                                            colors = ButtonDefaults.buttonColors(
                                                containerColor = colors.button,
                                                contentColor = colors.buttonInk,
                                            ),
                                        ) {
                                            Icon(Icons.AutoMirrored.Outlined.OpenInNew, contentDescription = null, modifier = Modifier.size(17.dp))
                                            Spacer(Modifier.size(6.dp))
                                            Text("Open", maxLines = 1, softWrap = false)
                                        }
                                        OutlinedButton(
                                            onClick = {
                                                CustomTabsHelper.shareDownloadedFile(context, pub.uri, pub.mimeType)
                                            },
                                            modifier = Modifier.weight(1f),
                                            shape = RoundedCornerShape(14.dp),
                                            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
                                        ) {
                                            Icon(Icons.Outlined.Share, contentDescription = null, modifier = Modifier.size(17.dp))
                                            Spacer(Modifier.size(6.dp))
                                            Text("Share", maxLines = 1, softWrap = false)
                                        }
                                    }
                                }
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                ) {
                                    TextButton(onClick = repo::resetReceive) { Text("Receive another", maxLines = 1, softWrap = false) }
                                    if (state.found != null) {
                                        TextButton(onClick = { showReport = true }) { Text("Report", maxLines = 1, softWrap = false) }
                                    }
                                }
                            }

                            else -> Unit
                        }
                    },
                )
            }
        }
        }
    }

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

/** A link that arrived while another transfer was on screen waits here until someone decides. */
@Composable
private fun QueuedTransferCard(phase: ReceivePhase, onKeep: () -> Unit, onSwitch: () -> Unit) {
    val colors = BuraqThemeTokens.colors
    val downloading = phase == ReceivePhase.DOWNLOADING
    val saving = phase == ReceivePhase.SAVING
    SurfaceCard {
        Text(
            text = "ANOTHER TRANSFER IS WAITING",
            style = MaterialTheme.typography.labelSmall,
            color = colors.accent,
        )
        Text(
            text = when {
                saving -> "You can open it as soon as this download is in your Downloads folder."
                downloading -> "Switching now cancels the active download and may use up its last download."
                else -> "It arrived while your last download was running."
            },
            style = MaterialTheme.typography.bodySmall,
            color = colors.muted,
        )
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            OutlinedButton(
                onClick = onKeep,
                modifier = Modifier.weight(1f),
                shape = RoundedCornerShape(14.dp),
            ) {
                Text(if (downloading || saving) "Keep current" else "Not now", maxLines = 1, softWrap = false)
            }
            Button(
                onClick = onSwitch,
                enabled = !saving,
                modifier = Modifier.weight(1f),
                shape = RoundedCornerShape(14.dp),
                colors = ButtonDefaults.buttonColors(
                    containerColor = if (downloading) colors.error else colors.button,
                    contentColor = colors.buttonInk,
                ),
            ) {
                Text(if (downloading) "Switch now" else "Open it", maxLines = 1, softWrap = false)
            }
        }
    }
}

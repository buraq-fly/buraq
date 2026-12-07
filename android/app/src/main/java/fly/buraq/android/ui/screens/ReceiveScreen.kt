// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.ui.screens

import android.content.ClipboardManager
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
import androidx.compose.material3.CircularProgressIndicator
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
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import fly.buraq.android.core.BuraqRepository
import fly.buraq.android.core.Formatters
import fly.buraq.android.core.ReceivePhase
import fly.buraq.android.platform.CustomTabsHelper
import fly.buraq.android.ui.components.Lanternwing
import fly.buraq.android.ui.components.ProblemBanner
import fly.buraq.android.ui.components.QrScannerSheet
import fly.buraq.android.ui.components.ReportTransferSheet
import fly.buraq.android.ui.components.SurfaceCard
import fly.buraq.android.ui.components.TicketCard
import fly.buraq.android.ui.components.TransferProgressBar
import fly.buraq.android.ui.theme.BuraqThemeTokens

@Composable
fun ReceiveScreen(repo: BuraqRepository) {
    val colors = BuraqThemeTokens.colors
    val context = LocalContext.current
    val haptic = LocalHapticFeedback.current
    val state by repo.receive.collectAsState()

    var passphrase by remember { mutableStateOf("") }
    var showScanner by remember { mutableStateOf(false) }
    var showReport by remember { mutableStateOf(false) }

    LaunchedEffect(state.problem) {
        if (state.problem?.passphrase == true) {
            haptic.performHapticFeedback(HapticFeedbackType.LongPress)
        }
    }

    val receiveStage = when (state.phase) {
        ReceivePhase.IDLE, ReceivePhase.FAILED -> 0
        ReceivePhase.LOOKING_UP -> 1
        ReceivePhase.LOCKED -> 2
        else -> 3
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
                .padding(horizontal = 20.dp, vertical = 16.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            when (state.phase) {
            ReceivePhase.IDLE, ReceivePhase.FAILED -> {
                Column(
                    modifier = Modifier.padding(top = 12.dp),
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
                        text = "Scan a Scan Pass QR, paste a Buraq link, or enter a 6-word Nearby code.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = colors.muted,
                    )
                }

                if (state.problem != null) {
                    ProblemBanner(
                        message = state.problem!!.message,
                        hint = state.problem!!.hint,
                    )
                }

                SurfaceCard {
                    Button(
                        onClick = { showScanner = true },
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(52.dp),
                        shape = RoundedCornerShape(15.dp),
                        colors = ButtonDefaults.buttonColors(
                            containerColor = colors.button,
                            contentColor = colors.buttonInk,
                        ),
                    ) {
                        Icon(Icons.Outlined.QrCodeScanner, contentDescription = null, modifier = Modifier.size(20.dp))
                        Spacer(Modifier.size(10.dp))
                        Text("Scan QR code", style = MaterialTheme.typography.labelLarge)
                    }

                    OutlinedTextField(
                        value = state.input,
                        onValueChange = repo::setReceiveInput,
                        label = { Text("Buraq link or 6-word Nearby code") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                        shape = RoundedCornerShape(14.dp),
                        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Go),
                        keyboardActions = KeyboardActions(onGo = { repo.lookupInput(state.input) }),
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
                            modifier = Modifier.weight(1f),
                            shape = RoundedCornerShape(14.dp),
                        ) {
                            Icon(Icons.Outlined.ContentPaste, contentDescription = null, modifier = Modifier.size(17.dp))
                            Spacer(Modifier.size(6.dp))
                            Text("Paste")
                        }

                        Button(
                            onClick = { repo.lookupInput(state.input) },
                            enabled = state.input.isNotBlank(),
                            modifier = Modifier.weight(1f),
                            shape = RoundedCornerShape(14.dp),
                            colors = ButtonDefaults.buttonColors(
                                containerColor = colors.button,
                                contentColor = colors.buttonInk,
                            ),
                        ) {
                            Text("Find")
                        }
                    }
                }
            }

            ReceivePhase.LOOKING_UP -> {
                SurfaceCard {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(14.dp),
                    ) {
                        Lanternwing(size = 40.dp, animated = true, withGlow = true)
                        Column {
                            Text(
                                text = state.activityLabel ?: "Looking up transfer...",
                                style = MaterialTheme.typography.titleMedium,
                                color = colors.ink,
                            )
                            Text(
                                text = "Checking metadata and verifying key commitment.",
                                style = MaterialTheme.typography.bodySmall,
                                color = colors.muted,
                            )
                        }
                    }
                    TextButton(onClick = repo::resetReceive) { Text("Cancel") }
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
                            visualTransformation = PasswordVisualTransformation(),
                            singleLine = true,
                            modifier = Modifier.fillMaxWidth(),
                            shape = RoundedCornerShape(14.dp),
                            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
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
                            enabled = passphrase.isNotBlank(),
                            modifier = Modifier
                                .fillMaxWidth()
                                .height(50.dp),
                            shape = RoundedCornerShape(14.dp),
                            colors = ButtonDefaults.buttonColors(
                                containerColor = colors.button,
                                contentColor = colors.buttonInk,
                            ),
                        ) {
                            Text("Unlock")
                        }
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            TextButton(onClick = repo::resetReceive) { Text("Back") }
                            TextButton(onClick = { showReport = true }) {
                                Icon(Icons.Outlined.Flag, contentDescription = null, modifier = Modifier.size(16.dp))
                                Spacer(Modifier.size(4.dp))
                                Text("Report")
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
                                Text("Accept & save to Downloads")
                            }
                            TextButton(
                                onClick = repo::declineNearbyOffer,
                                modifier = Modifier.align(Alignment.CenterHorizontally),
                            ) {
                                Text("Decline")
                            }
                        },
                    )
                }
            }

            ReceivePhase.READY, ReceivePhase.DOWNLOADING, ReceivePhase.DONE -> {
                val file = state.file
                val downloading = state.phase == ReceivePhase.DOWNLOADING
                val done = state.phase == ReceivePhase.DONE
                val total = (file?.size?.toLong() ?: state.total).coerceAtLeast(1L)
                val progress = if (done) 1f else (state.done.toFloat() / total.toFloat())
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
                                        state.viaNearby -> "RECEIVING NEARBY"
                                        state.found?.live == true -> "LIVE STREAMING TRANSFER"
                                        else -> "READY TO DOWNLOAD"
                                    },
                                    style = MaterialTheme.typography.labelSmall,
                                    color = if (done) colors.success else colors.accent,
                                )
                                Spacer(Modifier.height(4.dp))
                                Text(
                                    text = state.published?.displayName ?: file?.name ?: "Transfer",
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
                            } else if (downloading) {
                                Lanternwing(size = 34.dp, animated = true, withGlow = true)
                            }
                        }

                        if (downloading || done) {
                            TransferProgressBar(
                                progress = progress,
                                senderEdge = senderEdge,
                            )
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.SpaceBetween,
                            ) {
                                Text(
                                    text = if (done) {
                                        "Verified with XChaCha20-Poly1305"
                                    } else {
                                        state.activityLabel ?: "${Formatters.bytes(state.done)} of ${Formatters.bytes(total)}"
                                    },
                                    style = MaterialTheme.typography.bodySmall,
                                    color = colors.muted,
                                )
                                if (downloading && state.bytesPerSec > 0L) {
                                    Text(
                                        text = "${Formatters.bytes(state.bytesPerSec)}/s",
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
                                    Text("Download to Downloads")
                                }
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                ) {
                                    TextButton(onClick = repo::resetReceive) { Text("Clear") }
                                    if (state.found != null) {
                                        TextButton(onClick = { showReport = true }) {
                                            Icon(Icons.Outlined.Flag, contentDescription = null, modifier = Modifier.size(16.dp))
                                            Spacer(Modifier.size(4.dp))
                                            Text("Report")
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
                                        Text("Cancel download", color = colors.error)
                                    }
                                    if (state.found != null) {
                                        TextButton(onClick = { showReport = true }) { Text("Report") }
                                    }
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
                                            colors = ButtonDefaults.buttonColors(
                                                containerColor = colors.button,
                                                contentColor = colors.buttonInk,
                                            ),
                                        ) {
                                            Icon(Icons.AutoMirrored.Outlined.OpenInNew, contentDescription = null, modifier = Modifier.size(17.dp))
                                            Spacer(Modifier.size(6.dp))
                                            Text("Open")
                                        }
                                        OutlinedButton(
                                            onClick = {
                                                CustomTabsHelper.shareDownloadedFile(context, pub.uri, pub.mimeType)
                                            },
                                            modifier = Modifier.weight(1f),
                                            shape = RoundedCornerShape(14.dp),
                                        ) {
                                            Icon(Icons.Outlined.Share, contentDescription = null, modifier = Modifier.size(17.dp))
                                            Spacer(Modifier.size(6.dp))
                                            Text("Share")
                                        }
                                    }
                                }
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                ) {
                                    TextButton(onClick = repo::resetReceive) { Text("Receive another") }
                                    if (state.found != null) {
                                        TextButton(onClick = { showReport = true }) { Text("Report") }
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
                        if (res.isSuccess) "Report sent. Thank you." else (res.exceptionOrNull()?.message ?: "Could not send report."),
                    )
                }
            },
            onDismiss = { showReport = false },
        )
    }
}

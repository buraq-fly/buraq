// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.ui.screens

import android.content.Intent
import android.net.Uri
import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.ExpandMore
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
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
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import fly.buraq.android.core.BuraqRepository
import fly.buraq.android.ui.components.QrMatrixCanvas
import fly.buraq.android.ui.fold.DeskButton
import fly.buraq.android.ui.fold.DeskGo
import fly.buraq.android.ui.fold.DeskGroup
import fly.buraq.android.ui.fold.DeskLine
import fly.buraq.android.ui.fold.DeskPage
import fly.buraq.android.ui.fold.DeskRow
import fly.buraq.android.ui.fold.DeskSheet
import fly.buraq.android.ui.theme.BuraqThemeTokens
import kotlinx.coroutines.delay

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ChipInScreen(
    repo: BuraqRepository,
    onBack: () -> Unit,
    onOpenPlans: () -> Unit,
) {
    val colors = BuraqThemeTokens.colors
    val context = LocalContext.current
    val haptic = LocalHapticFeedback.current
    val support by repo.support.collectAsState()

    LaunchedEffect(Unit) {
        if (support == null) {
            repo.refreshSupport()
        }
    }

    val monero = support?.monero?.takeIf { it.isNotBlank() }
    val bitcoin = support?.bitcoin?.takeIf { it.isNotBlank() }

    fun wallet(name: String, scheme: String, address: String) {
        val opened = runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse("$scheme:$address"))) }.isSuccess
        if (!opened) repo.copyToClipboard("Buraq $name address", address, "No $name wallet here, so the address was copied")
    }
    fun copy(name: String, address: String) {
        haptic.performHapticFeedback(HapticFeedbackType.Confirm)
        repo.copyToClipboard("Buraq $name address", address, "Copied. Check the first and last 6 characters")
    }

    DeskPage("Chip in", onBack = onBack) {
        Text(
            text = "Glad Buraq is here? A one-time tip pays for servers and storage. No account, no email, no tracking.",
            style = MaterialTheme.typography.titleLarge,
            color = colors.ink,
            modifier = Modifier.padding(horizontal = 18.dp),
        )

        if (monero == null && bitcoin == null) {
            DeskSheet {
                Text("Tips open at launch", style = MaterialTheme.typography.headlineSmall, color = BuraqThemeTokens.colors.ink)
                Text(
                    text = "The Monero and Bitcoin addresses will appear here. Until then, Pro is what pays for the servers.",
                    style = MaterialTheme.typography.bodyLarge,
                    color = BuraqThemeTokens.colors.muted,
                    modifier = Modifier.padding(top = 8.dp, bottom = 22.dp),
                )
                DeskButton("See what Pro adds", onOpenPlans, Modifier.fillMaxWidth())
            }
        } else {
            monero?.let { address ->
                WalletSheet(
                    name = "Monero",
                    about = "The private one. Nobody can see who sent it or how much.",
                    address = address,
                    qrMatrix = remember(address) { repo.generateQr("monero:$address") },
                    delay = 60,
                    onCopy = { copy("Monero", address) },
                    onOpenWallet = { wallet("Monero", "monero", address) },
                )
            }
            bitcoin?.let { address ->
                WalletSheet(
                    name = "Bitcoin",
                    about = "Anyone can look up Bitcoin payments, so this one is public.",
                    address = address,
                    qrMatrix = remember(address) { repo.generateQr("bitcoin:$address") },
                    delay = 180,
                    onCopy = { copy("Bitcoin", address) },
                    onOpenWallet = { wallet("Bitcoin", "bitcoin", address) },
                )
            }
        }

        DeskGroup("Good to know") {
            Answer(
                "Do I get Pro for a tip?",
                "No. Tips are gifts and stay unconnected to any account. For bigger links that stay open longer, there is Pro.",
            )
            Answer(
                "Will you know who I am?",
                "No. We do not collect emails or connect wallet addresses to accounts, and Monero hides the sender and the amount by itself.",
            )
            Answer(
                "How do I check the address?",
                "Compare its first 6 and last 6 characters after you paste it. The same addresses are published in Buraq's public code.",
            )
            if (monero != null || bitcoin != null) DeskGo("See what Pro adds", "Larger files, and links that stay open longer.", onClick = onOpenPlans)
        }
    }
}

@Composable
private fun WalletSheet(
    name: String,
    about: String,
    address: String,
    qrMatrix: uniffi.buraq_mobile.QrMatrixInfo?,
    delay: Int,
    onCopy: () -> Unit,
    onOpenWallet: () -> Unit,
) = DeskSheet(delay = delay) {
    val colors = BuraqThemeTokens.colors
    Text(name, style = MaterialTheme.typography.headlineSmall, color = colors.ink)
    Text(about, style = MaterialTheme.typography.bodyLarge, color = colors.muted, modifier = Modifier.padding(top = 4.dp))
    if (qrMatrix != null) {
        QrMatrixCanvas(
            matrix = qrMatrix,
            darkColor = colors.ink,
            lightColor = colors.page,
            modifier = Modifier.padding(vertical = 20.dp).size(196.dp).align(Alignment.CenterHorizontally),
        )
    }
    // The ends are what people compare, so they stand out.
    Text(
        text = remember(address, colors) {
            buildAnnotatedString {
                if (address.length <= 14) return@buildAnnotatedString append(address)
                val end = SpanStyle(color = colors.accent, fontWeight = FontWeight.Bold)
                withStyle(end) { append(address.take(6)) }
                append(address.substring(6, address.length - 6))
                withStyle(end) { append(address.takeLast(6)) }
            }
        },
        style = MaterialTheme.typography.bodyMedium.copy(fontFamily = FontFamily.Monospace),
        color = colors.ink,
        modifier = Modifier.fillMaxWidth().clickable(onClickLabel = "Copy address", onClick = onCopy).padding(vertical = 6.dp),
    )
    DeskRow(Modifier.padding(top = 14.dp)) {
        DeskButton("Copy", onCopy, Modifier.weight(1f), icon = Icons.Outlined.ContentCopy, height = 50.dp)
        DeskButton("Open wallet", onOpenWallet, Modifier.weight(1f), quiet = true)
    }
}

@Composable
private fun Answer(question: String, answer: String) {
    var open by remember { mutableStateOf(false) }
    val turn by animateFloatAsState(if (open) 180f else 0f, tween(260), label = "turn")
    Column(Modifier.animateContentSize(tween(260))) {
        DeskLine(
            title = question,
            about = if (open) answer else null,
            modifier = Modifier.clickable(onClickLabel = if (open) "Hide the answer" else "Show the answer") { open = !open },
        ) {
            Icon(
                imageVector = Icons.Outlined.ExpandMore,
                contentDescription = null,
                tint = BuraqThemeTokens.colors.muted,
                modifier = Modifier.graphicsLayer { rotationZ = turn },
            )
        }
    }
}

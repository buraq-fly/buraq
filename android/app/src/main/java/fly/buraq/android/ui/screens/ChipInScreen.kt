// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.ui.screens

import android.content.Intent
import android.net.Uri
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.automirrored.outlined.OpenInNew
import androidx.compose.material.icons.outlined.Bolt
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.ExpandLess
import androidx.compose.material.icons.outlined.ExpandMore
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import kotlinx.coroutines.delay
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import fly.buraq.android.core.BuraqRepository
import fly.buraq.android.ui.components.Lanternwing
import fly.buraq.android.ui.components.MobileSection
import fly.buraq.android.ui.components.MobileSectionLabel
import fly.buraq.android.ui.components.QrMatrixCanvas
import fly.buraq.android.ui.components.SurfaceCard
import fly.buraq.android.ui.theme.BuraqThemeTokens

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

    Column(modifier = Modifier.fillMaxSize()) {
        TopAppBar(
            title = { Text("Chip in") },
            navigationIcon = {
                IconButton(onClick = onBack) {
                    Icon(Icons.AutoMirrored.Outlined.ArrowBack, contentDescription = "Back")
                }
            },
            colors = TopAppBarDefaults.topAppBarColors(
                containerColor = colors.page,
                titleContentColor = colors.ink,
                navigationIconContentColor = colors.ink,
            ),
        )

        Column(
            modifier = Modifier
                .fillMaxSize()
                .verticalScroll(rememberScrollState())
                .navigationBarsPadding()
                .padding(vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            // Hero
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 18.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    // A few beats on arrival, then it rests like every other mark at rest.
                    var flying by remember { mutableStateOf(true) }
                    LaunchedEffect(Unit) {
                        delay(3000L)
                        flying = false
                    }
                    Lanternwing(size = 38.dp, animated = flying, withGlow = true)
                    Column {
                        Text(
                            text = "INDEPENDENT · AD-FREE",
                            style = MaterialTheme.typography.labelSmall,
                            color = colors.accent,
                        )
                        Text(
                            text = "Keep the light on.",
                            style = MaterialTheme.typography.displaySmall.copy(fontStyle = FontStyle.Italic),
                            color = colors.brand,
                        )
                    }
                }
                Text(
                    text = "Don't need Pro, but glad Buraq is here? A one-time tip goes straight toward storage and servers for every free transfer. No account, no email, no tracking.",
                    style = MaterialTheme.typography.bodyMedium,
                    color = colors.muted,
                )
            }

            if (monero == null && bitcoin == null) {
                SurfaceCard {
                    Text(
                        text = "Tip addresses open at launch",
                        style = MaterialTheme.typography.titleLarge,
                        color = colors.ink,
                    )
                    Text(
                        text = "Monero (XMR) and Bitcoin (BTC) tip wallets are generated offline and published at launch. In the meantime, Buraq Pro directly funds the servers.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = colors.muted,
                    )
                    Button(
                        onClick = onOpenPlans,
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(50.dp),
                        shape = RoundedCornerShape(14.dp),
                        colors = ButtonDefaults.buttonColors(
                            containerColor = colors.button,
                            contentColor = colors.buttonInk,
                        ),
                    ) {
                        Icon(Icons.Outlined.Bolt, contentDescription = null, modifier = Modifier.size(18.dp))
                        Spacer(Modifier.size(8.dp))
                        Text("See what Pro adds", maxLines = 1, softWrap = false)
                    }
                }
            } else {
                monero?.let { addr ->
                    WalletTipCard(
                        badge = "PRIVATE · RECOMMENDED",
                        name = "Monero (XMR)",
                        description = "Amounts and senders stay private by default.",
                        address = addr,
                        qrMatrix = remember(addr) { repo.generateQr("monero:$addr") },
                        onCopy = {
                            haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                            repo.copyToClipboard(
                                label = "Buraq Monero address",
                                text = addr,
                                toastMessage = "XMR address copied · check first & last 6 chars",
                            )
                        },
                        onOpenWallet = {
                            val opened = runCatching {
                                context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse("monero:$addr")))
                            }.isSuccess
                            if (!opened) {
                                repo.copyToClipboard("Buraq Monero address", addr, "No Monero wallet installed · address copied")
                            }
                        },
                    )
                }

                bitcoin?.let { addr ->
                    WalletTipCard(
                        badge = "PUBLIC LEDGER",
                        name = "Bitcoin (BTC)",
                        description = "Standard on-chain Bitcoin address.",
                        address = addr,
                        qrMatrix = remember(addr) { repo.generateQr("bitcoin:$addr") },
                        onCopy = {
                            haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                            repo.copyToClipboard(
                                label = "Buraq Bitcoin address",
                                text = addr,
                                toastMessage = "BTC address copied · check first & last 6 chars",
                            )
                        },
                        onOpenWallet = {
                            val opened = runCatching {
                                context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse("bitcoin:$addr")))
                            }.isSuccess
                            if (!opened) {
                                repo.copyToClipboard("Buraq Bitcoin address", addr, "No Bitcoin wallet installed · address copied")
                            }
                        },
                    )
                }

                SurfaceCard {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Column(modifier = Modifier.weight(1f).padding(end = 12.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            Text("Want bigger links too?", style = MaterialTheme.typography.titleSmall, color = colors.ink)
                            Text("Pro unlocks larger files, longer lifetimes, and priority speed.", style = MaterialTheme.typography.bodySmall, color = colors.muted)
                        }
                        OutlinedButton(onClick = onOpenPlans, shape = RoundedCornerShape(12.dp)) {
                            Text("View Pro", maxLines = 1, softWrap = false)
                        }
                    }
                }
            }

            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                MobileSectionLabel("Common questions")
                MobileSection(padded = false) {
                    FaqRow(
                        question = "Do I get Pro for tipping?",
                        answer = "No. Tips are one-time gifts that stay completely unlinked from any account. If you want bigger links and longer expiry, subscribe to Pro inside the app.",
                    )
                    HorizontalDivider(color = colors.line)
                    FaqRow(
                        question = "Will you know who I am?",
                        answer = "Never. Monero hides sender and amount automatically, and Buraq does not collect emails or attach wallet addresses to user accounts.",
                    )
                    HorizontalDivider(color = colors.line)
                    FaqRow(
                        question = "How do I verify the address?",
                        answer = "Always compare the first 6 and last 6 characters after pasting into your wallet app. The same addresses are published in Buraq's public client repository.",
                    )
                }
            }

            Spacer(Modifier.height(16.dp))
        }
    }
}

@Composable
private fun WalletTipCard(
    badge: String,
    name: String,
    description: String,
    address: String,
    qrMatrix: uniffi.buraq_mobile.QrMatrixInfo?,
    onCopy: () -> Unit,
    onOpenWallet: () -> Unit,
) {
    val colors = BuraqThemeTokens.colors
    SurfaceCard {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(badge, style = MaterialTheme.typography.labelSmall, color = colors.accent)
                Text(name, style = MaterialTheme.typography.titleLarge, color = colors.ink)
            }
        }
        Text(description, style = MaterialTheme.typography.bodySmall, color = colors.muted)

        if (qrMatrix != null) {
            Box(
                modifier = Modifier.fillMaxWidth(),
                contentAlignment = Alignment.Center,
            ) {
                Surface(
                    shape = RoundedCornerShape(18.dp),
                    color = Color(0xFFFFFDF9),
                    border = BorderStroke(1.dp, colors.line),
                ) {
                    Box(
                        modifier = Modifier
                            .padding(14.dp)
                            .size(176.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        QrMatrixCanvas(
                            matrix = qrMatrix,
                            darkColor = Color(0xFF302335),
                            lightColor = Color(0xFFFFFDF9),
                            modifier = Modifier
                                .fillMaxWidth()
                                .aspectRatio(1f),
                        )
                    }
                }
            }
        }

        Surface(
            shape = RoundedCornerShape(12.dp),
            color = colors.soft,
            border = BorderStroke(1.dp, colors.line),
            modifier = Modifier
                .fillMaxWidth()
                .clickable(onClick = onCopy),
        ) {
            val formatted = remember(address, colors.accent, colors.ink) {
                buildAnnotatedString {
                    if (address.length > 14) {
                        withStyle(SpanStyle(color = colors.accent, fontWeight = FontWeight.Bold)) {
                            append(address.take(6))
                        }
                        withStyle(SpanStyle(color = colors.ink)) {
                            append(address.substring(6, address.length - 6))
                        }
                        withStyle(SpanStyle(color = colors.accent, fontWeight = FontWeight.Bold)) {
                            append(address.takeLast(6))
                        }
                    } else {
                        append(address)
                    }
                }
            }
            Text(
                text = formatted,
                style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
                modifier = Modifier.padding(12.dp),
            )
        }

        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Button(
                onClick = onCopy,
                modifier = Modifier
                    .weight(1f)
                    .height(46.dp),
                shape = RoundedCornerShape(14.dp),
                contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
                colors = ButtonDefaults.buttonColors(
                    containerColor = colors.button,
                    contentColor = colors.buttonInk,
                ),
            ) {
                Icon(Icons.Outlined.ContentCopy, contentDescription = null, modifier = Modifier.size(17.dp))
                Spacer(Modifier.size(6.dp))
                Text("Copy address", maxLines = 1, softWrap = false)
            }
            OutlinedButton(
                onClick = onOpenWallet,
                modifier = Modifier
                    .weight(1f)
                    .height(46.dp),
                shape = RoundedCornerShape(14.dp),
                contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
            ) {
                Icon(Icons.AutoMirrored.Outlined.OpenInNew, contentDescription = null, modifier = Modifier.size(17.dp))
                Spacer(Modifier.size(6.dp))
                Text("Open wallet", maxLines = 1, softWrap = false)
            }
        }
    }
}

@Composable
private fun FaqRow(question: String, answer: String) {
    val colors = BuraqThemeTokens.colors
    var expanded by remember { mutableStateOf(false) }
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clickable { expanded = !expanded }
            .padding(horizontal = 18.dp, vertical = 14.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                text = question,
                style = MaterialTheme.typography.titleSmall,
                color = colors.ink,
                modifier = Modifier.weight(1f).padding(end = 8.dp),
            )
            Icon(
                imageVector = if (expanded) Icons.Outlined.ExpandLess else Icons.Outlined.ExpandMore,
                contentDescription = null,
                tint = colors.subtle,
                modifier = Modifier.size(20.dp),
            )
        }
        AnimatedVisibility(
            visible = expanded,
            enter = expandVertically() + fadeIn(),
            exit = shrinkVertically() + fadeOut(),
        ) {
            Text(
                text = answer,
                style = MaterialTheme.typography.bodySmall,
                color = colors.muted,
            )
        }
    }
}

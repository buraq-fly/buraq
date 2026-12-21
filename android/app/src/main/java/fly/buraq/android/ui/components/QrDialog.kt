// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.ui.components

import android.app.Activity
import android.content.Context
import android.content.ContextWrapper
import android.view.WindowManager
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.Share
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import fly.buraq.android.ui.theme.BuraqThemeTokens
import uniffi.buraq_mobile.QrMatrixInfo

/**
 * Focused QR Scan Pass sheet using the Rust qrcodegen matrix.
 * Temporarily boosts screen brightness while open so another phone scans cleanly even outdoors.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun QrScanPassSheet(
    title: String,
    subtitle: String,
    value: String,
    matrix: QrMatrixInfo,
    locked: Boolean,
    onCopy: () -> Unit,
    onShare: () -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = BuraqThemeTokens.colors
    val context = LocalContext.current
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)

    DisposableEffect(Unit) {
        val window = context.findActivity()?.window
        val previousBrightness = window?.attributes?.screenBrightness
        if (window != null) {
            val lp = window.attributes
            lp.screenBrightness = 0.92f
            window.attributes = lp
        }
        onDispose {
            if (window != null && previousBrightness != null) {
                val lp = window.attributes
                lp.screenBrightness = previousBrightness
                window.attributes = lp
            }
        }
    }

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = sheetState,
        containerColor = colors.surface,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .padding(horizontal = 24.dp, vertical = 8.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            Text(
                text = "Scan pass",
                style = MaterialTheme.typography.headlineMedium.copy(fontStyle = FontStyle.Italic),
                color = colors.brand,
            )
            Text(
                text = title,
                style = MaterialTheme.typography.titleMedium,
                color = colors.ink,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                text = if (locked) "$subtitle · Passphrase required" else subtitle,
                style = MaterialTheme.typography.bodySmall,
                color = colors.muted,
            )

            Surface(
                shape = RoundedCornerShape(20.dp),
                color = Color(0xFFFFFDF9),
                border = BorderStroke(1.dp, colors.line),
                shadowElevation = 2.dp,
            ) {
                Box(
                    modifier = Modifier
                        .padding(18.dp)
                        .size(224.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    QrMatrixCanvas(
                        matrix = matrix,
                        darkColor = Color(0xFF302335),
                        lightColor = Color(0xFFFFFDF9),
                        modifier = Modifier
                            .fillMaxWidth()
                            .aspectRatio(1f),
                    )
                }
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                OutlinedButton(
                    onClick = onCopy,
                    modifier = Modifier.weight(1f),
                    shape = RoundedCornerShape(14.dp),
                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
                ) {
                    Icon(Icons.Outlined.ContentCopy, contentDescription = null, modifier = Modifier.size(18.dp))
                    Spacer(Modifier.size(8.dp))
                    Text("Copy", maxLines = 1, softWrap = false)
                }
                Button(
                    onClick = onShare,
                    modifier = Modifier.weight(1f),
                    shape = RoundedCornerShape(14.dp),
                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
                    colors = ButtonDefaults.buttonColors(
                        containerColor = colors.button,
                        contentColor = colors.buttonInk,
                    ),
                ) {
                    Icon(Icons.Outlined.Share, contentDescription = null, modifier = Modifier.size(18.dp))
                    Spacer(Modifier.size(8.dp))
                    Text("Share", maxLines = 1, softWrap = false)
                }
            }
            Spacer(Modifier.height(8.dp))
        }
    }
}

@Composable
fun QrMatrixCanvas(
    matrix: QrMatrixInfo,
    darkColor: Color,
    lightColor: Color,
    modifier: Modifier = Modifier,
) {
    Canvas(modifier = modifier.background(lightColor)) {
        val n = matrix.size.toInt()
        if (n <= 0) return@Canvas
        val cell = size.minDimension / n.toFloat()
        val data = matrix.modules
        for (y in 0 until n) {
            val rowOffset = y * n
            for (x in 0 until n) {
                val idx = rowOffset + x
                if (idx < data.size && data[idx].toInt() != 0) {
                    drawRect(
                        color = darkColor,
                        topLeft = Offset(x * cell, y * cell),
                        size = Size(cell + 0.5f, cell + 0.5f),
                    )
                }
            }
        }
    }
}

internal tailrec fun Context.findActivity(): Activity? = when (this) {
    is Activity -> this
    is ContextWrapper -> baseContext.findActivity()
    else -> null
}

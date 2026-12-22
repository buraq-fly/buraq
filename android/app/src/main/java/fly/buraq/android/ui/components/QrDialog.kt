// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.ui.components

import android.app.Activity
import android.content.Context
import android.content.ContextWrapper
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.Share
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import fly.buraq.android.ui.fold.DeskButton
import fly.buraq.android.ui.fold.DeskDrawer
import fly.buraq.android.ui.fold.DeskRow
import fly.buraq.android.ui.theme.BuraqThemeTokens
import fly.buraq.android.ui.theme.PaperTheme
import uniffi.buraq_mobile.QrMatrixInfo

/**
 * A link or Nearby code to point another camera at.
 * Temporarily boosts screen brightness while open so another phone scans cleanly even outdoors.
 */
@Composable
fun QrScanPassSheet(
    title: String,
    subtitle: String,
    matrix: QrMatrixInfo,
    locked: Boolean,
    onCopy: () -> Unit,
    onShare: () -> Unit,
    onDismiss: () -> Unit,
) {
    val context = LocalContext.current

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

    DeskDrawer(title = title, about = if (locked) "$subtitle. Asks for the passphrase." else subtitle, onDismiss = onDismiss) {
        // Dark on pale in both themes, with room around it, or some cameras will not see it.
        PaperTheme {
            val paper = BuraqThemeTokens.colors
            Box(
                modifier = Modifier.fillMaxWidth().background(paper.page).padding(vertical = 26.dp),
                contentAlignment = Alignment.Center,
            ) {
                QrMatrixCanvas(matrix, darkColor = paper.ink, lightColor = paper.page, modifier = Modifier.size(244.dp))
            }
        }
        DeskRow(Modifier.padding(top = 18.dp)) {
            DeskButton("Copy", onCopy, Modifier.weight(1f), icon = Icons.Outlined.ContentCopy, quiet = true)
            DeskButton("Share", onShare, Modifier.weight(1f), icon = Icons.Outlined.Share, height = 50.dp)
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

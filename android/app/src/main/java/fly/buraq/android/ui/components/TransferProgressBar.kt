// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.ui.components

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.semantics.ProgressBarRangeInfo
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.progressBarRangeInfo
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import fly.buraq.android.ui.theme.BuraqThemeTokens

/**
 * Buraq progress track supporting both standard upload progress and live receiver SenderEdge
 * (a warm hatched/muted band ahead of the receiver's fill showing how far the sender has uploaded).
 */
@Composable
fun TransferProgressBar(
    progress: Float,
    modifier: Modifier = Modifier,
    senderEdge: Float? = null,
    label: String = "Progress",
) {
    val colors = BuraqThemeTokens.colors
    val animatedFill by animateFloatAsState(
        targetValue = progress.coerceIn(0f, 1f),
        animationSpec = tween(durationMillis = 180),
        label = "progressFill",
    )
    val animatedEdge by animateFloatAsState(
        targetValue = (senderEdge ?: 0f).coerceIn(0f, 1f),
        animationSpec = tween(durationMillis = 220),
        label = "senderEdge",
    )

    Canvas(
        modifier = modifier
            .fillMaxWidth()
            .height(8.dp)
            .semantics {
                contentDescription = label
                progressBarRangeInfo = ProgressBarRangeInfo(progress.coerceIn(0f, 1f), 0f..1f)
            },
    ) {
        val radius = CornerRadius(size.height / 2f, size.height / 2f)
        drawRoundRect(
            color = colors.soft,
            size = size,
            cornerRadius = radius,
        )
        if (senderEdge != null && animatedEdge > animatedFill) {
            val edgeWidth = size.width * animatedEdge
            drawRoundRect(
                color = colors.litStrong,
                size = Size(edgeWidth, size.height),
                cornerRadius = radius,
            )
            // Subtle diagonal hatch showing buffered sender pieces ahead of the receiver.
            val step = 10.dp.toPx()
            var x = size.width * animatedFill
            while (x < edgeWidth) {
                drawLine(
                    color = colors.accent.copy(alpha = 0.25f),
                    start = Offset(x, size.height),
                    end = Offset((x + size.height).coerceAtMost(edgeWidth), 0f),
                    strokeWidth = 1.5.dp.toPx(),
                    cap = StrokeCap.Round,
                )
                x += step
            }
        }
        val fillWidth = (size.width * animatedFill).coerceAtLeast(if (animatedFill > 0f) size.height else 0f)
        if (fillWidth > 0f) {
            drawRoundRect(
                color = colors.accent,
                size = Size(fillWidth.coerceAtMost(size.width), size.height),
                cornerRadius = radius,
            )
        }
    }
}

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.ui.components

import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.spring
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.unit.dp
import fly.buraq.android.ui.theme.BuraqThemeTokens

/**
 * Tactile boarding-pass ticket card with a subtle perforated tear line separating the summary
 * header from the live progress and action stub.
 */
@Composable
fun TicketCard(
    modifier: Modifier = Modifier,
    header: @Composable ColumnScope.() -> Unit,
    stub: (@Composable ColumnScope.() -> Unit)? = null,
) {
    val colors = BuraqThemeTokens.colors
    Surface(
        modifier = modifier
            .fillMaxWidth()
            .animateContentSize(spring(stiffness = Spring.StiffnessMediumLow)),
        shape = RoundedCornerShape(22.dp),
        color = colors.surface,
        border = BorderStroke(1.dp, colors.line),
        shadowElevation = if (colors.isDark) 0.dp else 2.dp,
    ) {
        Column(modifier = Modifier.fillMaxWidth()) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(20.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
                content = header,
            )
            if (stub != null) {
                TicketPerforation()
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(colors.zone.copy(alpha = 0.55f))
                        .padding(horizontal = 20.dp, vertical = 16.dp),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                    content = stub,
                )
            }
        }
    }
}

@Composable
fun TicketPerforation(modifier: Modifier = Modifier) {
    val colors = BuraqThemeTokens.colors
    Box(
        modifier = modifier
            .fillMaxWidth()
            .height(16.dp),
    ) {
        Canvas(modifier = Modifier.fillMaxWidth().height(16.dp)) {
            val midY = size.height / 2f
            val notchR = 8.dp.toPx()
            // Dashed tear line
            drawLine(
                color = colors.line,
                start = Offset(notchR + 6.dp.toPx(), midY),
                end = Offset(size.width - notchR - 6.dp.toPx(), midY),
                strokeWidth = 1.dp.toPx(),
                pathEffect = PathEffect.dashPathEffect(floatArrayOf(10f, 8f), 0f),
            )
            // Left and right ticket cutouts matching page background
            drawCircle(color = colors.page, radius = notchR, center = Offset(0f, midY))
            drawCircle(color = colors.page, radius = notchR, center = Offset(size.width, midY))
        }
    }
}

@Composable
fun SurfaceCard(
    modifier: Modifier = Modifier,
    content: @Composable ColumnScope.() -> Unit,
) {
    val colors = BuraqThemeTokens.colors
    Surface(
        modifier = modifier
            .fillMaxWidth()
            .animateContentSize(spring(stiffness = Spring.StiffnessMediumLow)),
        shape = RoundedCornerShape(20.dp),
        color = colors.surface,
        border = BorderStroke(1.dp, colors.line),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(18.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
            content = content,
        )
    }
}

@Composable
fun ProblemBanner(
    message: String,
    hint: String? = null,
    modifier: Modifier = Modifier,
) {
    val colors = BuraqThemeTokens.colors
    Surface(
        modifier = modifier.fillMaxWidth(),
        shape = RoundedCornerShape(14.dp),
        color = colors.errorBg,
        border = BorderStroke(1.dp, colors.error.copy(alpha = 0.28f)),
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 14.dp, vertical = 12.dp),
        ) {
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                androidx.compose.material3.Text(
                    text = message,
                    style = androidx.compose.material3.MaterialTheme.typography.titleSmall,
                    color = colors.error,
                )
                if (!hint.isNullOrBlank()) {
                    androidx.compose.material3.Text(
                        text = hint,
                        style = androidx.compose.material3.MaterialTheme.typography.bodySmall,
                        color = colors.error.copy(alpha = 0.85f),
                    )
                }
            }
        }
    }
}

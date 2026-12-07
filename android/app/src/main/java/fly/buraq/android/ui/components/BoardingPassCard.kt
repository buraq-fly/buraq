// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.ui.components

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.KeyboardArrowRight
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.rotate
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import fly.buraq.android.ui.theme.BuraqThemeTokens

/**
 * Full-width native Android surface band separated by crisp top and bottom hairlines.
 * Gives mobile views edge-to-edge breathing room instead of cramped narrow web boxes.
 */
@Composable
fun MobileSection(
    modifier: Modifier = Modifier,
    padded: Boolean = true,
    content: @Composable ColumnScope.() -> Unit,
) {
    val colors = BuraqThemeTokens.colors
    Column(
        modifier = modifier
            .fillMaxWidth()
            .background(colors.surface)
            .animateContentSize(spring(stiffness = Spring.StiffnessMediumLow)),
    ) {
        HorizontalDivider(thickness = 1.dp, color = colors.line)
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .then(
                    if (padded) {
                        Modifier.padding(horizontal = 18.dp, vertical = 16.dp)
                    } else {
                        Modifier
                    },
                ),
            verticalArrangement = if (padded) Arrangement.spacedBy(12.dp) else Arrangement.Top,
            content = content,
        )
        HorizontalDivider(thickness = 1.dp, color = colors.line)
    }
}

/** Section overline placed directly above a [MobileSection] on the page canvas. */
@Composable
fun MobileSectionLabel(
    text: String,
    modifier: Modifier = Modifier,
) {
    val colors = BuraqThemeTokens.colors
    Text(
        text = text.uppercase(),
        style = MaterialTheme.typography.labelSmall,
        color = colors.subtle,
        modifier = modifier.padding(horizontal = 18.dp),
    )
}

/**
 * Intentional native Android setting row: tinted icon badge, clear label, right-aligned value,
 * and disclosure chevron with full-width ripple target.
 */
@Composable
fun MobileSettingRow(
    icon: ImageVector,
    title: String,
    value: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    subtitle: String? = null,
    highlighted: Boolean = false,
    enabled: Boolean = true,
) {
    val colors = BuraqThemeTokens.colors
    Row(
        modifier = modifier
            .fillMaxWidth()
            .clickable(enabled = enabled, onClick = onClick)
            .padding(horizontal = 18.dp, vertical = 14.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Surface(
            shape = RoundedCornerShape(10.dp),
            color = if (highlighted) colors.lit else colors.soft,
            modifier = Modifier.size(36.dp),
        ) {
            Box(contentAlignment = Alignment.Center) {
                Icon(
                    imageVector = icon,
                    contentDescription = null,
                    tint = if (highlighted) colors.accent else colors.muted,
                    modifier = Modifier.size(19.dp),
                )
            }
        }
        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Text(
                text = title,
                style = MaterialTheme.typography.titleSmall,
                color = colors.ink,
                maxLines = 1,
                softWrap = false,
                overflow = TextOverflow.Ellipsis,
            )
            if (!subtitle.isNullOrBlank()) {
                Text(
                    text = subtitle,
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.muted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Text(
                text = value,
                style = MaterialTheme.typography.labelLarge,
                color = if (highlighted) colors.accent else colors.muted,
                maxLines = 1,
                softWrap = false,
                overflow = TextOverflow.Ellipsis,
            )
            Icon(
                imageVector = Icons.AutoMirrored.Outlined.KeyboardArrowRight,
                contentDescription = null,
                tint = colors.subtle,
                modifier = Modifier.size(20.dp),
            )
        }
    }
}

/**
 * Full-width boarding-pass ticket band used when an active or completed transfer pass is issued.
 * Keeps Buraq's signature perforated tear line without cramping mobile screens into narrow boxes.
 */
@Composable
fun TicketCard(
    modifier: Modifier = Modifier,
    header: @Composable ColumnScope.() -> Unit,
    stub: (@Composable ColumnScope.() -> Unit)? = null,
) {
    val colors = BuraqThemeTokens.colors
    Column(
        modifier = modifier
            .fillMaxWidth()
            .background(colors.surface)
            .animateContentSize(spring(stiffness = Spring.StiffnessMediumLow)),
    ) {
        HorizontalDivider(thickness = 1.dp, color = colors.line)
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 18.dp, vertical = 18.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
            content = header,
        )
        if (stub != null) {
            TicketPerforation()
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(colors.zone.copy(alpha = 0.52f))
                    .padding(horizontal = 18.dp, vertical = 16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
                content = stub,
            )
        }
        HorizontalDivider(thickness = 1.dp, color = colors.line)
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
            val notchR = 7.dp.toPx()
            drawLine(
                color = colors.line,
                start = Offset(notchR + 6.dp.toPx(), midY),
                end = Offset(size.width - notchR - 6.dp.toPx(), midY),
                strokeWidth = 1.dp.toPx(),
                pathEffect = PathEffect.dashPathEffect(floatArrayOf(10f, 8f), 0f),
            )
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
    MobileSection(modifier = modifier, padded = true, content = content)
}

@Composable
fun ProblemBanner(
    message: String,
    hint: String? = null,
    modifier: Modifier = Modifier,
) {
    val colors = BuraqThemeTokens.colors
    Surface(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp),
        shape = RoundedCornerShape(14.dp),
        color = colors.errorBg,
        border = BorderStroke(1.dp, colors.error.copy(alpha = 0.28f)),
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 14.dp, vertical = 12.dp),
        ) {
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(
                    text = message,
                    style = MaterialTheme.typography.titleSmall,
                    color = colors.error,
                )
                if (!hint.isNullOrBlank()) {
                    Text(
                        text = hint,
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.error.copy(alpha = 0.85f),
                    )
                }
            }
        }
    }
}

/**
 * Modern smooth 60fps ring spinner drawn with a faint track and crisp rounded sweep arc.
 * Designed to sit cleanly inside buttons beside static labels while actions run.
 */
@Composable
fun SmoothSpinner(
    modifier: Modifier = Modifier,
    size: Dp = 18.dp,
    strokeWidth: Dp = 2.2.dp,
    color: Color = LocalContentColor.current,
) {
    val transition = rememberInfiniteTransition(label = "buraq-spinner")
    val angle by transition.animateFloat(
        initialValue = 0f,
        targetValue = 360f,
        animationSpec = infiniteRepeatable(
            animation = tween(durationMillis = 820, easing = LinearEasing),
            repeatMode = RepeatMode.Restart,
        ),
        label = "spinner-angle",
    )
    Canvas(modifier = modifier.size(size)) {
        val strokePx = strokeWidth.toPx()
        val inset = strokePx / 2f
        val arcSize = Size(this.size.width - strokePx, this.size.height - strokePx)
        drawArc(
            color = color.copy(alpha = 0.22f),
            startAngle = 0f,
            sweepAngle = 360f,
            useCenter = false,
            topLeft = Offset(inset, inset),
            size = arcSize,
            style = Stroke(width = strokePx, cap = StrokeCap.Round),
        )
        rotate(degrees = angle) {
            drawArc(
                color = color,
                startAngle = -90f,
                sweepAngle = 108f,
                useCenter = false,
                topLeft = Offset(inset, inset),
                size = arcSize,
                style = Stroke(width = strokePx, cap = StrokeCap.Round),
            )
        }
    }
}

/**
 * Smoothly morphs a button's leading icon into a [SmoothSpinner] when [loading] is true,
 * keeping the button text static and crisp instead of replacing it with trailing ellipses.
 */
@Composable
fun ButtonLeadingIcon(
    loading: Boolean,
    icon: ImageVector? = null,
    tint: Color = LocalContentColor.current,
    size: Dp = 18.dp,
) {
    AnimatedContent(
        targetState = loading,
        transitionSpec = {
            (fadeIn(tween(150)) + scaleIn(tween(150), initialScale = 0.78f))
                .togetherWith(fadeOut(tween(120)) + scaleOut(tween(120), targetScale = 0.78f))
        },
        label = "btn-leading",
    ) { isLoading ->
        if (isLoading) {
            SmoothSpinner(size = size, color = tint)
        } else if (icon != null) {
            Icon(
                imageVector = icon,
                contentDescription = null,
                tint = tint,
                modifier = Modifier.size(size),
            )
        }
    }
}


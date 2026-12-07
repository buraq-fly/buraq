// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.ui.components

import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.drawscope.withTransform
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import fly.buraq.android.ui.theme.BuraqThemeTokens

/**
 * Native 120fps vector Lanternwing mark drawn with the exact cubic paths from Lanternwing.svg.
 * When `animated = true`, wings gently beat around their real pivots and the lantern breathes.
 */
@Composable
fun Lanternwing(
    modifier: Modifier = Modifier,
    size: Dp = 36.dp,
    animated: Boolean = false,
    withGlow: Boolean = true,
) {
    val colors = BuraqThemeTokens.colors
    val transition = rememberInfiniteTransition(label = "lanternwing")
    val wingAngle by transition.animateFloat(
        initialValue = if (animated) -10f else 0f,
        targetValue = if (animated) 12f else 0f,
        animationSpec = infiniteRepeatable(
            animation = tween(durationMillis = 720, easing = FastOutSlowInEasing),
            repeatMode = RepeatMode.Reverse,
        ),
        label = "wing",
    )
    val glowPulse by transition.animateFloat(
        initialValue = if (animated) 0.78f else 0.92f,
        targetValue = 1.0f,
        animationSpec = infiniteRepeatable(
            animation = tween(durationMillis = 1200, easing = FastOutSlowInEasing),
            repeatMode = RepeatMode.Reverse,
        ),
        label = "glow",
    )

    val paths = remember { LanternwingPaths() }
    val bodyColor = colors.brand
    val capTop = colors.lanternCapsuleTop
    val capBottom = colors.lanternCapsuleBottom
    val glowColor = colors.lanternGlow

    Canvas(modifier = modifier.size(size)) {
        val s = this.size.minDimension / 160f
        withTransform({ scale(s, s, Offset.Zero) }) {
            if (withGlow) {
                drawCircle(
                    brush = Brush.radialGradient(
                        colors = listOf(glowColor.copy(alpha = glowColor.alpha * glowPulse), Color.Transparent),
                        center = Offset(80f, 122f),
                        radius = 46f * glowPulse,
                    ),
                    radius = 46f * glowPulse,
                    center = Offset(80f, 122f),
                )
            }

            withTransform({ rotate(degrees = wingAngle, pivot = Offset(73f, 82f)) }) {
                drawPath(paths.leftWing, color = bodyColor)
            }
            withTransform({ rotate(degrees = -wingAngle, pivot = Offset(87f, 82f)) }) {
                drawPath(paths.rightWing, color = bodyColor)
            }
            drawPath(paths.head, color = bodyColor)
            withTransform({ rotate(degrees = wingAngle * 0.45f, pivot = Offset(72f, 89f)) }) {
                drawPath(paths.leftCover, color = bodyColor)
            }
            withTransform({ rotate(degrees = -wingAngle * 0.45f, pivot = Offset(88f, 89f)) }) {
                drawPath(paths.rightCover, color = bodyColor)
            }
            drawPath(
                path = paths.capsule,
                brush = Brush.verticalGradient(
                    colors = listOf(capTop, capBottom),
                    startY = 88f,
                    endY = 147f,
                ),
            )
        }
    }
}

private class LanternwingPaths {
    val leftWing = Path().apply {
        moveTo(73f, 82f)
        cubicTo(59f, 79f, 32f, 69f, 23f, 48f)
        cubicTo(17f, 35f, 20f, 24f, 24f, 15f)
        cubicTo(45f, 27f, 67f, 46f, 73f, 82f)
        close()
    }
    val rightWing = Path().apply {
        moveTo(87f, 82f)
        cubicTo(101f, 79f, 128f, 69f, 137f, 48f)
        cubicTo(143f, 35f, 140f, 24f, 136f, 15f)
        cubicTo(115f, 27f, 93f, 46f, 87f, 82f)
        close()
    }
    val head = Path().apply {
        moveTo(80f, 44f)
        cubicTo(89f, 44f, 91f, 54f, 87f, 61f)
        lineTo(80f, 73f)
        lineTo(73f, 61f)
        cubicTo(69f, 54f, 71f, 44f, 80f, 44f)
        close()
    }
    val leftCover = Path().apply {
        moveTo(72f, 89f)
        cubicTo(68f, 103f, 56.333f, 114.333f, 37f, 123f)
        cubicTo(35f, 108f, 48f, 85f, 64f, 83f)
        close()
    }
    val rightCover = Path().apply {
        moveTo(88f, 89f)
        cubicTo(92f, 103f, 103.667f, 114.333f, 123f, 123f)
        cubicTo(125f, 108f, 112f, 85f, 96f, 83f)
        close()
    }
    val capsule = Path().apply {
        moveTo(80f, 88f)
        cubicTo(83f, 101f, 94f, 109f, 94f, 121f)
        cubicTo(94f, 132f, 86f, 140f, 80f, 147f)
        cubicTo(74f, 140f, 66f, 132f, 66f, 121f)
        cubicTo(66f, 109f, 77f, 101f, 80f, 88f)
        close()
    }
}

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.ui.components

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.spring
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.withFrameMillis
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.withTransform
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import fly.buraq.android.ui.theme.BuraqColors
import fly.buraq.android.ui.theme.BuraqThemeTokens
import kotlinx.coroutines.isActive

/**
 * One frame of the Lanternwing. Units are the mark's own 160-unit drawing box.
 *
 * [wing] is the main wing angle in degrees: positive is a downstroke (tips drop), negative raises
 * the wings. [cover] is the same for the short lower wings, which trail the main stroke.
 * [lift] moves the body up (negative) or down. [glow] scales the lantern's light from 0 to 1 and
 * [lamp] scales the lantern itself, so it can swell when it lights.
 */
@Immutable
data class WingPose(
    val wing: Float = 0f,
    val cover: Float = 0f,
    val lift: Float = 0f,
    val glow: Float = 1f,
    val lamp: Float = 1f,
) {
    companion object {
        val Rest = WingPose()
    }
}

internal fun lerp(a: Float, b: Float, t: Float): Float = a + (b - a) * t

internal fun lerp(a: WingPose, b: WingPose, t: Float): WingPose = WingPose(
    wing = lerp(a.wing, b.wing, t),
    cover = lerp(a.cover, b.cover, t),
    lift = lerp(a.lift, b.lift, t),
    glow = lerp(a.glow, b.glow, t),
    lamp = lerp(a.lamp, b.lamp, t),
)

/**
 * The Lanternwing mark. A static mark draws once and never schedules frames.
 *
 * With [animated] it flies while the flag is set: two quick beats and a glide, repeated, like a
 * bird holding its place. When the flag clears it settles back to rest on a spring and stops.
 */
@Composable
fun Lanternwing(
    modifier: Modifier = Modifier,
    size: Dp = 36.dp,
    animated: Boolean = false,
    withGlow: Boolean = true,
) {
    val pose = remember { mutableStateOf(WingPose.Rest) }
    LaunchedEffect(animated) {
        val from = pose.value
        if (animated) {
            // Ease in from wherever the mark is over 220 ms, so starting to fly never snaps.
            val start = withFrameMillis { it }
            while (isActive) {
                val t = withFrameMillis { it } - start
                pose.value = lerp(from, hoverPose(t), (t / 220f).coerceIn(0f, 1f))
            }
        } else if (from != WingPose.Rest) {
            // Glide back to rest, then stop scheduling frames.
            val settle = Animatable(0f)
            settle.animateTo(1f, spring(dampingRatio = 0.62f, stiffness = 220f)) {
                pose.value = lerp(from, WingPose.Rest, value)
            }
            pose.value = WingPose.Rest
        }
    }
    // The pose is read only while drawing, so each frame redraws the canvas without recomposing.
    LanternwingCanvas(modifier, size, { pose.value }, withGlow)
}

/** Draws the mark in the pose [pose] returns, read at draw time. */
@Composable
fun LanternwingCanvas(
    modifier: Modifier = Modifier,
    size: Dp,
    pose: () -> WingPose,
    withGlow: Boolean = true,
) {
    val colors = BuraqThemeTokens.colors
    Canvas(modifier = modifier.size(size)) {
        drawLanternwing(colors, pose(), withGlow, scale = this.size.minDimension / 160f)
    }
}

const val HOVER_CYCLE_MS = 1500L

/**
 * Two beats and a glide, about 1.5 s per cycle, sampled at [t] milliseconds and continuous at
 * the cycle seam. Downstrokes are quick and the recovery slower; the body rises on each
 * downstroke and sinks a little through the glide.
 */
fun hoverPose(t: Long): WingPose {
    val c = (t % HOVER_CYCLE_MS).toFloat()
    val wing = when {
        c < 130f -> lerp(-14f, 17f, easeIn(c / 130f))
        c < 390f -> lerp(17f, -12f, easeOut((c - 130f) / 260f))
        c < 520f -> lerp(-12f, 16f, easeIn((c - 390f) / 130f))
        c < 820f -> lerp(16f, 2f, easeOut((c - 520f) / 300f))
        else -> lerp(2f, -14f, easeInOut((c - 820f) / 680f))
    }
    // The lower wings follow about 70 ms behind with half the swing.
    val lagged = ((t - 70L).coerceAtLeast(0L) % HOVER_CYCLE_MS).toFloat()
    val coverSource = when {
        lagged < 130f -> lerp(-14f, 17f, easeIn(lagged / 130f))
        lagged < 390f -> lerp(17f, -12f, easeOut((lagged - 130f) / 260f))
        lagged < 520f -> lerp(-12f, 16f, easeIn((lagged - 390f) / 130f))
        lagged < 820f -> lerp(16f, 2f, easeOut((lagged - 520f) / 300f))
        else -> lerp(2f, -14f, easeInOut((lagged - 820f) / 680f))
    }
    val lift = when {
        c < 200f -> lerp(0f, -5f, easeOut(c / 200f))
        c < 460f -> lerp(-5f, -3f, easeInOut((c - 200f) / 260f))
        c < 640f -> lerp(-3f, -8f, easeOut((c - 460f) / 180f))
        else -> lerp(-8f, 0f, easeInOut((c - 640f) / 860f))
    }
    val glow = 0.9f + 0.1f * kotlin.math.cos((c / HOVER_CYCLE_MS) * 2f * Math.PI.toFloat())
    return WingPose(wing = wing, cover = coverSource * 0.5f, lift = lift, glow = glow, lamp = 1f)
}

internal fun easeIn(t: Float): Float {
    val x = t.coerceIn(0f, 1f)
    return x * x * x
}

internal fun easeOut(t: Float): Float {
    val x = 1f - t.coerceIn(0f, 1f)
    return 1f - x * x * x
}

internal fun easeInOut(t: Float): Float {
    val x = t.coerceIn(0f, 1f)
    return x * x * (3f - 2f * x)
}

private val markPaths by lazy { LanternwingPaths() }

/**
 * Draws the mark in the current draw scope with its 160-unit box at the origin, scaled by
 * [scale]. Shared by the in-app mark and the launch flight so both are the same drawing.
 */
fun DrawScope.drawLanternwing(colors: BuraqColors, pose: WingPose, withGlow: Boolean, scale: Float) {
    val paths = markPaths
    withTransform({ scale(scale, scale, Offset.Zero) }) {
        withTransform({ translate(0f, pose.lift) }) {
            if (withGlow && pose.glow > 0.001f) {
                val g = pose.glow
                val radius = 50f * (0.55f + 0.45f * g)
                drawCircle(
                    brush = Brush.radialGradient(
                        colors = listOf(
                            colors.lanternGlow.copy(alpha = colors.lanternGlow.alpha * g),
                            colors.lanternGlow.copy(alpha = colors.lanternGlow.alpha * 0.28f * g),
                            Color.Transparent,
                        ),
                        center = Offset(80f, 121f),
                        radius = radius,
                    ),
                    radius = radius,
                    center = Offset(80f, 121f),
                )
            }
            val body = colors.brand
            // The main wings foreshorten as they sweep down, which reads as depth.
            val squash = 1f - 0.12f * (pose.wing.coerceAtLeast(0f) / 18f).coerceAtMost(1f)
            withTransform({
                rotate(degrees = -pose.wing, pivot = Offset(73f, 82f))
                scale(squash, 1f, pivot = Offset(73f, 82f))
            }) {
                drawPath(paths.leftWing, color = body)
            }
            withTransform({
                rotate(degrees = pose.wing, pivot = Offset(87f, 82f))
                scale(squash, 1f, pivot = Offset(87f, 82f))
            }) {
                drawPath(paths.rightWing, color = body)
            }
            drawPath(paths.head, color = body)
            withTransform({ rotate(degrees = -pose.cover, pivot = Offset(72f, 89f)) }) {
                drawPath(paths.leftCover, color = body)
            }
            withTransform({ rotate(degrees = pose.cover, pivot = Offset(88f, 89f)) }) {
                drawPath(paths.rightCover, color = body)
            }
            withTransform({ scale(pose.lamp, pose.lamp, pivot = Offset(80f, 118f)) }) {
                drawPath(
                    path = paths.capsule,
                    brush = Brush.verticalGradient(
                        colors = listOf(colors.lanternCapsuleTop, colors.lanternCapsuleBottom),
                        startY = 88f,
                        endY = 147f,
                    ),
                )
            }
        }
    }
}

/** The exact cubic paths of Lanternwing.svg in its 160-unit box. */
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

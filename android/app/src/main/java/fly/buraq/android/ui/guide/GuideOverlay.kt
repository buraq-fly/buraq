// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.ui.guide

import androidx.activity.compose.BackHandler
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.composed
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.CompositingStrategy
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.boundsInRoot
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import fly.buraq.android.core.GuideCueSpec
import fly.buraq.android.core.GuideCues
import fly.buraq.android.core.GuideState
import fly.buraq.android.core.GuideStepId
import fly.buraq.android.ui.theme.BuraqThemeTokens
import kotlinx.coroutines.delay
import kotlin.math.roundToInt

/**
 * Coordinates anchored spotlight targets and active coaching-cue candidates across Compose screens.
 */
@Stable
class GuideController {
    internal val targets = mutableStateMapOf<String, Rect>()
    internal val candidates = mutableStateMapOf<GuideStepId, GuideCueSpec>()

    fun registerTarget(id: String, rect: Rect) {
        if (rect.width > 0f && rect.height > 0f) {
            targets[id] = rect
        }
    }

    fun unregisterTarget(id: String) {
        targets.remove(id)
    }

    fun putCue(spec: GuideCueSpec) {
        candidates[spec.id] = spec
    }

    fun removeCue(id: GuideStepId) {
        candidates.remove(id)
    }
}

val LocalGuideController = staticCompositionLocalOf<GuideController?> { null }

/** Marks a composable as an anchor target for a contextual FTUE spotlight coaching tooltip. */
fun Modifier.guideTarget(id: String): Modifier = composed {
    val controller = LocalGuideController.current
    if (controller != null) {
        DisposableEffect(controller, id) {
            onDispose { controller.unregisterTarget(id) }
        }
        this.onGloballyPositioned { coords ->
            controller.registerTarget(id, coords.boundsInRoot())
        }
    } else {
        this
    }
}

/** Registers a contextual coaching cue while [spec] is non-null, automatically removing it on dispose. */
@Composable
fun RegisterGuideCue(spec: GuideCueSpec?) {
    val controller = LocalGuideController.current ?: return
    val id = spec?.id
    val priority = spec?.priority
    LaunchedEffect(controller, id, priority) {
        if (spec != null) {
            controller.putCue(spec)
        }
    }
    DisposableEffect(controller, id) {
        onDispose {
            if (id != null) controller.removeCue(id)
        }
    }
}

/**
 * Full-screen spotlight coaching overlay: dimmed veil with a rounded clear cutout over the target,
 * warm amber halo ring, and a collision-aware floating tooltip card with directional pointer beak.
 */
@Composable
fun GuideSpotlightOverlay(
    controller: GuideController,
    state: GuideState,
    onComplete: (GuideStepId) -> Unit,
    onSilence: () -> Unit,
) {
    val winner = GuideCues.pickWinner(
        candidates = controller.candidates.values,
        state = state,
        availableTargets = controller.targets.keys,
    )
    var readyId by remember { mutableStateOf<GuideStepId?>(null) }

    LaunchedEffect(winner?.id, winner?.delayMs) {
        readyId = null
        if (winner != null) {
            delay(winner.delayMs)
            readyId = winner.id
        }
    }

    val active = if (winner != null && readyId == winner.id) winner else null
    val targetRect = active?.let { controller.targets[it.targetId] } ?: return

    BackHandler(enabled = true) {
        onComplete(active.id)
    }

    val colors = BuraqThemeTokens.colors
    val density = LocalDensity.current
    var cardHeightPx by remember(active.id) { mutableIntStateOf(0) }
    var cardWidthPx by remember(active.id) { mutableIntStateOf(0) }

    var entered by remember(active.id) { mutableStateOf(false) }
    LaunchedEffect(active.id) { entered = true }

    val reveal by animateFloatAsState(
        targetValue = if (entered) 1f else 0f,
        animationSpec = tween(durationMillis = 240, easing = FastOutSlowInEasing),
        label = "guide-reveal",
    )
    val pulse by rememberInfiniteTransition(label = "guide-halo").animateFloat(
        initialValue = 0.20f,
        targetValue = 0.50f,
        animationSpec = infiniteRepeatable(
            animation = tween(durationMillis = 1500, easing = FastOutSlowInEasing),
            repeatMode = RepeatMode.Reverse,
        ),
        label = "guide-halo-alpha",
    )

    BoxWithConstraints(
        modifier = Modifier
            .fillMaxSize()
            .graphicsLayer { alpha = reveal },
    ) {
        val rootWidthPx = constraints.maxWidth.toFloat()
        val rootHeightPx = constraints.maxHeight.toFloat()
        val padPx = with(density) { active.padDp.dp.toPx() }
        val edgePx = with(density) { 12.dp.toPx() }
        val gapPx = with(density) { 14.dp.toPx() }
        val beakSizePx = with(density) { 10.dp.toPx() }
        val radiusPx = with(density) { 16.dp.toPx() }

        val cutout = Rect(
            left = (targetRect.left - padPx).coerceIn(edgePx, (rootWidthPx - edgePx).coerceAtLeast(edgePx)),
            top = (targetRect.top - padPx).coerceIn(edgePx, (rootHeightPx - edgePx).coerceAtLeast(edgePx)),
            right = (targetRect.right + padPx).coerceIn(edgePx, (rootWidthPx - edgePx).coerceAtLeast(edgePx)),
            bottom = (targetRect.bottom + padPx).coerceIn(edgePx, (rootHeightPx - edgePx).coerceAtLeast(edgePx)),
        )

        val spaceAbove = cutout.top - edgePx
        val spaceBelow = rootHeightPx - cutout.bottom - edgePx
        val placeAbove = spaceAbove > spaceBelow && (cardHeightPx == 0 || spaceAbove >= cardHeightPx + gapPx)

        val effectiveCardW = if (cardWidthPx > 0) cardWidthPx.toFloat() else (rootWidthPx - edgePx * 2f).coerceAtMost(with(density) { 340.dp.toPx() })
        val effectiveCardH = if (cardHeightPx > 0) cardHeightPx.toFloat() else with(density) { 210.dp.toPx() }

        val cardLeft = (cutout.center.x - effectiveCardW / 2f)
            .coerceIn(edgePx, (rootWidthPx - edgePx - effectiveCardW).coerceAtLeast(edgePx))
        val cardTop = if (placeAbove) {
            (cutout.top - gapPx - effectiveCardH).coerceAtLeast(edgePx)
        } else {
            (cutout.bottom + gapPx).coerceAtMost((rootHeightPx - edgePx - effectiveCardH).coerceAtLeast(edgePx))
        }
        val beakCenterX = (cutout.center.x - cardLeft).coerceIn(
            with(density) { 24.dp.toPx() },
            (effectiveCardW - with(density) { 24.dp.toPx() }).coerceAtLeast(with(density) { 24.dp.toPx() }),
        )

        val veilColor = if (colors.isDark) Color(0xBD0D0A10) else Color(0xA61E1420)
        val ringColor = colors.accent
        val glidePx = with(density) { 10.dp.toPx() } * (1f - reveal) * (if (placeAbove) 1f else -1f)
        val cardScale = 0.96f + 0.04f * reveal

        // Dimmed scrim with rounded clear spotlight cutout and gently pulsing amber halo.
        Canvas(
            modifier = Modifier
                .fillMaxSize()
                .graphicsLayer { compositingStrategy = CompositingStrategy.Offscreen }
                .clickable(
                    interactionSource = remember { MutableInteractionSource() },
                    indication = null,
                    onClick = { onComplete(active.id) },
                ),
        ) {
            drawRect(color = veilColor)
            drawRoundRect(
                color = Color.Transparent,
                topLeft = Offset(cutout.left, cutout.top),
                size = Size(cutout.width, cutout.height),
                cornerRadius = CornerRadius(radiusPx, radiusPx),
                blendMode = BlendMode.Clear,
            )
            drawRoundRect(
                color = ringColor.copy(alpha = pulse),
                topLeft = Offset(cutout.left - 4f, cutout.top - 4f),
                size = Size(cutout.width + 8f, cutout.height + 8f),
                cornerRadius = CornerRadius(radiusPx + 4f, radiusPx + 4f),
                style = Stroke(width = 7f),
            )
            drawRoundRect(
                color = ringColor,
                topLeft = Offset(cutout.left, cutout.top),
                size = Size(cutout.width, cutout.height),
                cornerRadius = CornerRadius(radiusPx, radiusPx),
                style = Stroke(width = 2.5f),
            )
        }

        // Pointer beak connecting card edge toward spotlight center.
        Canvas(
            modifier = Modifier
                .fillMaxSize()
                .graphicsLayer { translationY = glidePx },
        ) {
            val tipX = cardLeft + beakCenterX
            val path = Path().apply {
                if (placeAbove) {
                    val baseY = cardTop + effectiveCardH - 1f
                    moveTo(tipX - beakSizePx, baseY)
                    lineTo(tipX + beakSizePx, baseY)
                    lineTo(tipX, baseY + beakSizePx)
                    close()
                } else {
                    val baseY = cardTop + 1f
                    moveTo(tipX - beakSizePx, baseY)
                    lineTo(tipX + beakSizePx, baseY)
                    lineTo(tipX, baseY - beakSizePx)
                    close()
                }
            }
            drawPath(path = path, color = colors.surface)
        }

        // Floating coaching tooltip card.
        Surface(
            modifier = Modifier
                .offset { IntOffset(cardLeft.roundToInt(), cardTop.roundToInt()) }
                .graphicsLayer {
                    translationY = glidePx
                    scaleX = cardScale
                    scaleY = cardScale
                }
                .widthIn(max = 340.dp)
                .fillMaxWidth(0.92f)
                .onGloballyPositioned { coords ->
                    cardWidthPx = coords.size.width
                    cardHeightPx = coords.size.height
                }
                .clickable(
                    interactionSource = remember { MutableInteractionSource() },
                    indication = null,
                    onClick = {},
                ),
            shape = RoundedCornerShape(22.dp),
            color = colors.surface,
            border = BorderStroke(1.dp, colors.line),
            shadowElevation = 14.dp,
        ) {
            Column(
                modifier = Modifier.padding(start = 18.dp, end = 14.dp, top = 14.dp, bottom = 14.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(7.dp),
                    ) {
                        Box(
                            modifier = Modifier
                                .size(7.dp)
                                .background(colors.accent, CircleShape),
                        )
                        Text(
                            text = active.eyebrow.uppercase(),
                            style = MaterialTheme.typography.labelSmall,
                            color = colors.accent,
                        )
                    }
                    IconButton(
                        onClick = { onComplete(active.id) },
                        modifier = Modifier.size(30.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Outlined.Close,
                            contentDescription = "Dismiss tip",
                            tint = colors.muted,
                            modifier = Modifier.size(16.dp),
                        )
                    }
                }

                Text(
                    text = buildAnnotatedString {
                        append(active.titlePrefix)
                        withStyle(SpanStyle(fontStyle = FontStyle.Italic, color = colors.accent)) {
                            append(active.titleEmphasis)
                        }
                        if (active.titleSuffix.isNotEmpty()) {
                            append(active.titleSuffix)
                        }
                    },
                    style = MaterialTheme.typography.headlineSmall,
                    color = colors.brand,
                )

                Text(
                    text = active.body,
                    style = MaterialTheme.typography.bodyMedium,
                    color = colors.muted,
                )

                Spacer(Modifier.height(2.dp))

                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    TextButton(onClick = onSilence) {
                        Text(
                            text = "Hide tips",
                            style = MaterialTheme.typography.labelMedium,
                            color = colors.subtle,
                        )
                    }
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                        if (active.actionLabel != null && active.onAction != null) {
                            TextButton(onClick = { onComplete(active.id) }) {
                                Text(active.dismissLabel, color = colors.muted)
                            }
                            Button(
                                onClick = {
                                    onComplete(active.id)
                                    active.onAction.invoke()
                                },
                                shape = RoundedCornerShape(12.dp),
                                colors = ButtonDefaults.buttonColors(
                                    containerColor = colors.button,
                                    contentColor = colors.buttonInk,
                                ),
                            ) {
                                Text(active.actionLabel)
                            }
                        } else {
                            Button(
                                onClick = { onComplete(active.id) },
                                shape = RoundedCornerShape(12.dp),
                                colors = ButtonDefaults.buttonColors(
                                    containerColor = colors.button,
                                    contentColor = colors.buttonInk,
                                ),
                            ) {
                                Text(active.dismissLabel)
                            }
                        }
                    }
                }
            }
        }
    }
}

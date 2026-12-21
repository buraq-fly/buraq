// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.ui.guide

import androidx.activity.compose.BackHandler
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.spring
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
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowForward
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
import fly.buraq.android.ui.theme.Baskervville
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import fly.buraq.android.core.GuideCueSpec
import fly.buraq.android.core.GuideCues
import fly.buraq.android.core.GuideState
import fly.buraq.android.core.GuideStepId
import fly.buraq.android.ui.theme.BuraqThemeTokens
import kotlinx.coroutines.delay
import kotlin.math.roundToInt

// Distinct high-contrast luminous-white coaching palette so FTUE immediately stands apart from
// both dark charcoal and warm parchment app surfaces.
private val BeaconSurface = Color(0xFFFCFBF9)
private val BeaconInk = Color(0xFF16131C)
private val BeaconBody = Color(0xFF4C4756)
private val BeaconMuted = Color(0xFF726C7D)
private val BeaconAccent = Color(0xFFC86D14)
private val BeaconAccentBg = Color(0xFFFEF3E2)
private val BeaconBorder = Color(0x2216131C)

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

/** Marks a composable as an anchor target for a contextual FTUE spotlight coaching beacon. */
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
 * Compact, high-contrast luminous-white coaching beacon anchored to the spotlighted element with
 * spring-driven entry in place, staggered text reveal, and a pulsing white/amber spotlight ring.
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
    var contentEntered by remember(active.id) { mutableStateOf(false) }
    LaunchedEffect(active.id) {
        entered = true
        delay(65L)
        contentEntered = true
    }

    val veilAlpha by animateFloatAsState(
        targetValue = if (entered) 1f else 0f,
        animationSpec = tween(durationMillis = 200, easing = FastOutSlowInEasing),
        label = "guide-veil",
    )
    val cardSpring by animateFloatAsState(
        targetValue = if (entered) 1f else 0f,
        animationSpec = spring(
            dampingRatio = 0.72f,
            stiffness = Spring.StiffnessMediumLow,
        ),
        label = "guide-card-spring",
    )
    val bodyReveal by animateFloatAsState(
        targetValue = if (contentEntered) 1f else 0f,
        animationSpec = tween(durationMillis = 200, easing = FastOutSlowInEasing),
        label = "guide-body-reveal",
    )
    // Three slow breaths draw the eye to the target, then the halo holds still.
    val pulseAnim = remember(active.id) { Animatable(0f) }
    LaunchedEffect(active.id) {
        repeat(3) {
            pulseAnim.animateTo(1f, tween(durationMillis = 1600, easing = FastOutSlowInEasing))
            pulseAnim.animateTo(0f, tween(durationMillis = 1600, easing = FastOutSlowInEasing))
        }
    }
    val pulse = pulseAnim.value

    BoxWithConstraints(
        modifier = Modifier.fillMaxSize(),
    ) {
        val rootWidthPx = constraints.maxWidth.toFloat()
        val rootHeightPx = constraints.maxHeight.toFloat()
        val padPx = with(density) { active.padDp.dp.toPx() }
        val edgePx = with(density) { 12.dp.toPx() }
        val gapPx = with(density) { 12.dp.toPx() }
        val beakSizePx = with(density) { 8.dp.toPx() }
        val radiusPx = with(density) { 14.dp.toPx() }

        val cutout = Rect(
            left = (targetRect.left - padPx).coerceIn(edgePx, (rootWidthPx - edgePx).coerceAtLeast(edgePx)),
            top = (targetRect.top - padPx).coerceIn(edgePx, (rootHeightPx - edgePx).coerceAtLeast(edgePx)),
            right = (targetRect.right + padPx).coerceIn(edgePx, (rootWidthPx - edgePx).coerceAtLeast(edgePx)),
            bottom = (targetRect.bottom + padPx).coerceIn(edgePx, (rootHeightPx - edgePx).coerceAtLeast(edgePx)),
        )

        val spaceAbove = cutout.top - edgePx
        val spaceBelow = rootHeightPx - cutout.bottom - edgePx
        val placeAbove = spaceAbove > spaceBelow && (cardHeightPx == 0 || spaceAbove >= cardHeightPx + gapPx)

        val maxCardW = with(density) { 296.dp.toPx() }.coerceAtMost(rootWidthPx - edgePx * 2f)
        val effectiveCardW = if (cardWidthPx > 0) cardWidthPx.toFloat() else maxCardW
        val effectiveCardH = if (cardHeightPx > 0) cardHeightPx.toFloat() else with(density) { 152.dp.toPx() }

        val cardLeft = (cutout.center.x - effectiveCardW / 2f)
            .coerceIn(edgePx, (rootWidthPx - edgePx - effectiveCardW).coerceAtLeast(edgePx))
        val cardTop = if (placeAbove) {
            (cutout.top - gapPx - effectiveCardH).coerceAtLeast(edgePx)
        } else {
            (cutout.bottom + gapPx).coerceAtMost((rootHeightPx - edgePx - effectiveCardH).coerceAtLeast(edgePx))
        }
        val beakCenterX = (cutout.center.x - cardLeft).coerceIn(
            with(density) { 22.dp.toPx() },
            (effectiveCardW - with(density) { 22.dp.toPx() }).coerceAtLeast(with(density) { 22.dp.toPx() }),
        )

        val veilColor = if (colors.isDark) Color(0xCC09070E) else Color(0xB3120D1A)
        val glidePx = with(density) { 14.dp.toPx() } * (1f - cardSpring) * (if (placeAbove) 1f else -1f)
        val cardScale = 0.90f + 0.10f * cardSpring
        val cardAlpha = cardSpring.coerceIn(0f, 1f)

        // Dimmed scrim with clear spotlight cutout and luminous pulsing ring.
        Canvas(
            modifier = Modifier
                .fillMaxSize()
                .graphicsLayer {
                    alpha = veilAlpha
                    compositingStrategy = CompositingStrategy.Offscreen
                }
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
            val haloSpread = 4f + 6f * pulse
            drawRoundRect(
                color = Color(0xFFE09438).copy(alpha = 0.38f - 0.18f * pulse),
                topLeft = Offset(cutout.left - haloSpread, cutout.top - haloSpread),
                size = Size(cutout.width + haloSpread * 2f, cutout.height + haloSpread * 2f),
                cornerRadius = CornerRadius(radiusPx + haloSpread, radiusPx + haloSpread),
                style = Stroke(width = 4f),
            )
            drawRoundRect(
                color = Color.White.copy(alpha = 0.92f),
                topLeft = Offset(cutout.left, cutout.top),
                size = Size(cutout.width, cutout.height),
                cornerRadius = CornerRadius(radiusPx, radiusPx),
                style = Stroke(width = 2.5f),
            )
        }

        // Crisp luminous pointer beak attached to card edge.
        Canvas(
            modifier = Modifier
                .fillMaxSize()
                .graphicsLayer {
                    alpha = cardAlpha
                    translationY = glidePx
                },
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
            drawPath(path = path, color = BeaconSurface)
        }

        // Compact, luminous-white coaching card that immediately registers as interactive help.
        Surface(
            modifier = Modifier
                .offset { IntOffset(cardLeft.roundToInt(), cardTop.roundToInt()) }
                .graphicsLayer {
                    alpha = cardAlpha
                    translationY = glidePx
                    scaleX = cardScale
                    scaleY = cardScale
                }
                .widthIn(max = 296.dp)
                .fillMaxWidth(0.86f)
                .onGloballyPositioned { coords ->
                    cardWidthPx = coords.size.width
                    cardHeightPx = coords.size.height
                }
                .clickable(
                    interactionSource = remember { MutableInteractionSource() },
                    indication = null,
                    onClick = {},
                ),
            shape = RoundedCornerShape(16.dp),
            color = BeaconSurface,
            border = BorderStroke(1.dp, BeaconBorder),
            shadowElevation = 18.dp,
        ) {
            Row(modifier = Modifier.height(IntrinsicSize.Min)) {
                // Vivid amber beacon rail
                Box(
                    modifier = Modifier
                        .width(3.5.dp)
                        .fillMaxHeight()
                        .background(BeaconAccent),
                )
                Column(
                    modifier = Modifier
                        .weight(1f)
                        .padding(start = 13.dp, end = 10.dp, top = 11.dp, bottom = 10.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Surface(
                            shape = RoundedCornerShape(999.dp),
                            color = BeaconAccentBg,
                        ) {
                            Row(
                                modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(5.dp),
                            ) {
                                Box(
                                    modifier = Modifier
                                        .size(5.dp)
                                        .background(BeaconAccent, CircleShape),
                                )
                                Text(
                                    text = active.eyebrow.uppercase(),
                                    style = MaterialTheme.typography.labelSmall.copy(
                                        fontSize = 10.sp,
                                        fontWeight = FontWeight.Bold,
                                        letterSpacing = 0.9.sp,
                                    ),
                                    color = BeaconAccent,
                                    maxLines = 1,
                                    softWrap = false,
                                )
                            }
                        }
                        IconButton(
                            onClick = { onComplete(active.id) },
                            modifier = Modifier.size(26.dp),
                        ) {
                            Icon(
                                imageVector = Icons.Outlined.Close,
                                contentDescription = "Dismiss tip",
                                tint = BeaconMuted,
                                modifier = Modifier.size(15.dp),
                            )
                        }
                    }

                    Text(
                        text = buildAnnotatedString {
                            append(active.titlePrefix)
                            withStyle(SpanStyle(fontFamily = Baskervville, fontWeight = FontWeight.Normal, fontStyle = FontStyle.Italic, color = BeaconAccent)) {
                                append(active.titleEmphasis)
                            }
                            if (active.titleSuffix.isNotEmpty()) {
                                append(active.titleSuffix)
                            }
                        },
                        style = MaterialTheme.typography.titleMedium.copy(
                            fontWeight = FontWeight.Bold,
                            lineHeight = 20.sp,
                        ),
                        color = BeaconInk,
                    )

                    Column(
                        modifier = Modifier.graphicsLayer {
                            alpha = bodyReveal
                            translationY = with(density) { 5.dp.toPx() } * (1f - bodyReveal)
                        },
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text(
                            text = active.body,
                            style = MaterialTheme.typography.bodySmall.copy(lineHeight = 18.sp),
                            color = BeaconBody,
                        )

                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Row(
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                if (active.actionLabel != null && active.onAction != null) {
                                    Button(
                                        onClick = {
                                            onComplete(active.id)
                                            active.onAction.invoke()
                                        },
                                        shape = RoundedCornerShape(999.dp),
                                        contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                                        modifier = Modifier.height(32.dp),
                                        colors = ButtonDefaults.buttonColors(
                                            containerColor = BeaconInk,
                                            contentColor = Color.White,
                                        ),
                                    ) {
                                        Text(
                                            text = active.actionLabel,
                                            style = MaterialTheme.typography.labelMedium,
                                            maxLines = 1,
                                            softWrap = false,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                        Spacer(Modifier.size(4.dp))
                                        Icon(
                                            Icons.AutoMirrored.Outlined.ArrowForward,
                                            contentDescription = null,
                                            modifier = Modifier.size(14.dp),
                                        )
                                    }
                                    TextButton(
                                        onClick = { onComplete(active.id) },
                                        contentPadding = PaddingValues(horizontal = 8.dp, vertical = 4.dp),
                                        modifier = Modifier.height(32.dp),
                                    ) {
                                        Text(
                                            text = active.dismissLabel,
                                            style = MaterialTheme.typography.labelMedium,
                                            color = BeaconBody,
                                            maxLines = 1,
                                            softWrap = false,
                                        )
                                    }
                                } else {
                                    Button(
                                        onClick = { onComplete(active.id) },
                                        shape = RoundedCornerShape(999.dp),
                                        contentPadding = PaddingValues(horizontal = 14.dp, vertical = 6.dp),
                                        modifier = Modifier.height(32.dp),
                                        colors = ButtonDefaults.buttonColors(
                                            containerColor = BeaconInk,
                                            contentColor = Color.White,
                                        ),
                                    ) {
                                        Text(
                                            text = active.dismissLabel,
                                            style = MaterialTheme.typography.labelMedium,
                                            maxLines = 1,
                                            softWrap = false,
                                        )
                                    }
                                }
                            }
                            TextButton(
                                onClick = onSilence,
                                contentPadding = PaddingValues(horizontal = 6.dp, vertical = 4.dp),
                                modifier = Modifier.height(30.dp),
                            ) {
                                Text(
                                    text = "Hide tips",
                                    style = MaterialTheme.typography.labelSmall,
                                    color = BeaconMuted,
                                    maxLines = 1,
                                    softWrap = false,
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

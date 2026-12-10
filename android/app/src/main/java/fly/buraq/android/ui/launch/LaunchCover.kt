// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.ui.launch

import android.provider.Settings
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.ui.MotionDurationScale
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.offset
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.MutableFloatState
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.withFrameMillis
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.graphics.drawscope.withTransform
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInWindow
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import fly.buraq.android.ui.components.WingPose
import fly.buraq.android.ui.components.drawLanternwing
import fly.buraq.android.ui.components.easeIn
import fly.buraq.android.ui.components.easeInOut
import fly.buraq.android.ui.components.easeOut
import fly.buraq.android.ui.components.hoverPose
import fly.buraq.android.ui.components.lerp
import fly.buraq.android.ui.theme.BuraqThemeTokens
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.withTimeoutOrNull
import kotlin.coroutines.coroutineContext
import kotlin.math.PI
import kotlin.math.exp
import kotlin.math.ln
import kotlin.math.sin

/**
 * Hand-off between the system splash screen and the first frame of the app.
 *
 * MainActivity fills this in: [markRect] is where the splash drew the launch mark (window
 * coordinates, the mark's 160-unit box), and [released] turns true once the splash is gone and
 * the cover is the only thing on screen. [fromSplash] is false when no mark was showing before
 * the app drew (an empty splash), so the cover fades its mark in instead of continuing it.
 */
@Stable
class LaunchHandoff {
    var markRect by mutableStateOf<Rect?>(null)
    var released by mutableStateOf(false)
    var fromSplash by mutableStateOf(true)
}

/** Size of the launch mark's 160-unit box on the splash screen and in the window background. */
val LaunchMarkSize = 160.dp

private const val INTRO_MS = 560L
private const val FLIGHT_MS = 700L
private const val CAPTION_AFTER_MS = 1400L
private const val MAX_WAIT_MS = 4000L
private const val BLEND_MS = 200f

private val Travel = CubicBezierEasing(0.32f, 0f, 0.12f, 1f)

private fun smoothstep(edge0: Float, edge1: Float, x: Float): Float {
    val t = ((x - edge0) / (edge1 - edge0)).coerceIn(0f, 1f)
    return t * t * (3f - 2f * t)
}

/**
 * The opening: the lantern lights, the bird gathers itself and beats twice, and as soon as the
 * account is known it climbs in an arc onto the header's mark while the app rises in underneath.
 * If the network is slow it holds its place, beating and gliding, and says it is checking in.
 *
 * [reveal] runs from 0 to 1 through the flight and drives the app's own entrance. [target] is the
 * header mark's box in window coordinates. [onLanded] fires on touchdown, when the cover leaves.
 */
@Composable
fun LaunchCover(
    handoff: LaunchHandoff,
    ready: Boolean,
    target: Rect?,
    reveal: MutableFloatState,
    onLanded: () -> Unit,
) {
    val colors = BuraqThemeTokens.colors
    val density = LocalDensity.current
    val context = LocalContext.current
    val readyNow by rememberUpdatedState(ready)
    val targetNow by rememberUpdatedState(target)

    // Frame state, read only while drawing so the cover redraws without recomposing.
    var pose by remember { mutableStateOf(WingPose.Rest.copy(glow = 0f)) }
    var center by remember { mutableStateOf<Offset?>(null) }
    var sizePx by remember { mutableFloatStateOf(with(density) { LaunchMarkSize.toPx() }) }
    var tilt by remember { mutableFloatStateOf(0f) }
    var markAlpha by remember { mutableFloatStateOf(if (handoff.fromSplash) 1f else 0f) }
    var veil by remember { mutableFloatStateOf(1f) }
    var caption by remember { mutableFloatStateOf(0f) }
    var blocking by remember { mutableStateOf(true) }
    var origin by remember { mutableStateOf(Offset.Zero) }
    var boxSize by remember { mutableStateOf(androidx.compose.ui.geometry.Size.Zero) }

    // Where the splash left the mark, in this cover's own coordinates.
    fun startCenter(): Offset {
        val r = handoff.markRect
        return if (r != null) r.center - origin else Offset(boxSize.width / 2f, boxSize.height / 2f)
    }
    fun startSize(): Float = handoff.markRect?.width ?: with(density) { LaunchMarkSize.toPx() }

    LaunchedEffect(Unit) {
        snapshotFlow { boxSize.width > 0f }.first { it }
        // The splash hands over within a frame or two of the first draw. Some launches (a link
        // opened from another app, for one) show no splash at all: then the mark fades in.
        val handedOver = withTimeoutOrNull(300L) { snapshotFlow { handoff.released }.first { it } }
        if (handedOver == null && handoff.markRect == null) handoff.fromSplash = false
        if (!handoff.fromSplash) markAlpha = 0f
        center = startCenter()
        sizePx = startSize()
        // Honour the system's animation speed: off plays no flight, slower settings stretch it.
        val speed = coroutineContext[MotionDurationScale]?.scaleFactor ?: Settings.Global.getFloat(
            context.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f,
        )
        val reduced = speed <= 0f
        suspend fun since(start: Long): Long = ((withFrameMillis { it } - start) / speed.coerceAtLeast(0.01f)).toLong()
        val t0 = withFrameMillis { it }

        if (reduced) {
            // No flight: wait for the account, then cross-fade straight into the app.
            pose = WingPose.Rest
            markAlpha = 1f
            while ((!readyNow || targetNow == null) && withFrameMillis { it } - t0 < MAX_WAIT_MS) continue
            reveal.floatValue = 1f
            blocking = false
            veil = 0f
            onLanded()
            return@LaunchedEffect
        }

        // 1. Light the lantern, gather, and beat twice.
        while (true) {
            val t = since(t0)
            if (!handoff.fromSplash) markAlpha = easeOut(t / 220f)
            if (t >= INTRO_MS) break
            pose = introPose(t)
        }

        // 2. Hold in the air until the account is known, for a few seconds at most.
        var last = introPose(INTRO_MS)
        val h0 = withFrameMillis { it }
        while (!readyNow || targetNow == null) {
            val elapsed = since(t0)
            if (elapsed >= MAX_WAIT_MS) break
            val ht = since(h0)
            pose = lerp(last, hoverPose(ht), (ht / BLEND_MS).coerceIn(0f, 1f))
            caption = smoothstep(CAPTION_AFTER_MS.toFloat(), CAPTION_AFTER_MS + 350f, elapsed.toFloat())
        }
        last = pose

        // 3. Climb onto the header mark while the app rises in underneath.
        val from = center ?: startCenter()
        val fromSize = sizePx
        val lean = if ((targetNow?.center?.x ?: from.x) < from.x) -1f else 1f
        val captionFrom = caption
        val gatherPx = with(density) { 7.dp.toPx() }
        val f0 = withFrameMillis { it }
        while (true) {
            val p = (since(f0) / FLIGHT_MS.toFloat()).coerceIn(0f, 1f)
            // Follow the header mark live: the bar above it may still be settling.
            val dest = targetNow
            val to = dest?.center?.minus(origin) ?: Offset(from.x, -fromSize)
            val toSize = dest?.width ?: (fromSize * 0.2f)
            val ratio = ln(toSize / fromSize)
            // Climb first, turn late: the curve's control point sits straight above the start.
            val control = Offset(from.x, to.y + (from.y - to.y) * 0.34f)
            val e = Travel.transform(((p - 0.07f) / 0.93f).coerceIn(0f, 1f))
            val gather = sin(PI.toFloat() * (p / 0.16f).coerceIn(0f, 1f))
            val u = 1f - e
            center = Offset(
                u * u * from.x + 2f * u * e * control.x + e * e * to.x,
                u * u * from.y + 2f * u * e * control.y + e * e * to.y + gather * gatherPx,
            )
            sizePx = fromSize * exp(ratio * e) * (1f + 0.04f * gather)
            tilt = lean * 11f * sin(PI.toFloat() * e) * (1f - e * 0.35f)
            pose = flightPose(p, last)
            veil = 1f - smoothstep(0.1f, 0.58f, p)
            caption = captionFrom * (1f - smoothstep(0f, 0.2f, p))
            reveal.floatValue = smoothstep(0.12f, 1f, p)
            blocking = p < 0.3f
            if (p >= 1f) break
        }
        onLanded()
    }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .onGloballyPositioned {
                origin = it.positionInWindow()
                boxSize = androidx.compose.ui.geometry.Size(it.size.width.toFloat(), it.size.height.toFloat())
            }
            .semantics { contentDescription = "Buraq is opening" }
            .pointerInput(blocking) {
                if (!blocking) return@pointerInput
                awaitPointerEventScope {
                    while (true) awaitPointerEvent().changes.forEach { it.consume() }
                }
            },
    ) {
        Canvas(modifier = Modifier.fillMaxSize()) {
            drawRect(colors.page.copy(alpha = veil))
        }
        Canvas(
            modifier = Modifier
                .fillMaxSize()
                .graphicsLayer {
                    alpha = markAlpha
                    val k = 0.86f + 0.14f * markAlpha
                    scaleX = k
                    scaleY = k
                },
        ) {
            val c = center ?: Offset(size.width / 2f, size.height / 2f)
            val s = sizePx
            withTransform({
                translate(c.x, c.y)
                rotate(tilt, pivot = Offset.Zero)
                translate(-s / 2f, -s / 2f)
            }) {
                drawLanternwing(colors, pose, withGlow = true, scale = s / 160f)
            }
        }
        Text(
            text = "Checking in…",
            style = MaterialTheme.typography.bodyMedium,
            color = colors.muted,
            modifier = Modifier
                .align(Alignment.Center)
                .offset(y = LaunchMarkSize * 0.5f + 28.dp)
                .graphicsLayer {
                    alpha = caption
                    translationY = (1f - caption) * 6.dp.toPx()
                },
        )
    }
}

/**
 * The first 560 ms after the splash: the lamp swells and lights, the wings lift in
 * anticipation, then two downstrokes, each raising the body.
 */
private fun introPose(t: Long): WingPose {
    val ms = t.toFloat()
    val light = ((ms - 40f) / 420f).coerceIn(0f, 1f)
    val glow = easeOut(light) * (1f + 0.18f * sin(PI.toFloat() * light))
    val lamp = 1f + 0.09f * sin(PI.toFloat() * ((ms - 40f) / 300f).coerceIn(0f, 1f))
    return WingPose(
        wing = introWing(ms),
        cover = introWing(ms - 60f) * 0.5f,
        lift = introLift(ms),
        glow = glow,
        lamp = lamp,
    )
}

private fun introWing(ms: Float): Float = when {
    ms < 90f -> 0f
    ms < 220f -> lerp(0f, -16f, easeInOut((ms - 90f) / 130f))
    ms < 340f -> lerp(-16f, 18f, easeIn((ms - 220f) / 120f))
    ms < 470f -> lerp(18f, -13f, easeOut((ms - 340f) / 130f))
    ms < 560f -> lerp(-13f, 16f, easeIn((ms - 470f) / 90f))
    else -> 16f
}

private fun introLift(ms: Float): Float = when {
    ms < 90f -> 0f
    ms < 220f -> lerp(0f, 3f, easeInOut((ms - 90f) / 130f))
    ms < 420f -> lerp(3f, -6f, easeOut((ms - 220f) / 200f))
    else -> lerp(-6f, -9f, easeOut((ms - 420f) / 140f))
}

/**
 * Pose through the flight, [p] from 0 to 1: one strong push-off stroke, then the wings fold
 * back to the resting mark well before touchdown and the lantern's glow fades out, so the
 * landing matches the header mark exactly.
 */
private fun flightPose(p: Float, from: WingPose): WingPose {
    fun wingAt(q: Float): Float = when {
        q < 0f -> from.wing
        q < 0.14f -> lerp(from.wing, 18f, easeIn(q / 0.14f))
        q < 0.42f -> lerp(18f, -7f, easeOut((q - 0.14f) / 0.28f))
        q < 0.8f -> lerp(-7f, 0f, easeInOut((q - 0.42f) / 0.38f))
        else -> 0f
    }
    return WingPose(
        wing = wingAt(p),
        cover = wingAt(p - 0.07f) * 0.5f,
        lift = from.lift * (1f - easeOut(p / 0.35f)),
        glow = from.glow * (1f - smoothstep(0.04f, 0.6f, p)),
        lamp = 1f,
    )
}

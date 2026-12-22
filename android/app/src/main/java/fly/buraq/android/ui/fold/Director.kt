// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.ui.fold

import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.MotionDurationScale
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.clipPath
import androidx.compose.ui.graphics.drawscope.rotate
import androidx.compose.ui.graphics.drawscope.withTransform
import androidx.compose.ui.graphics.layer.CompositingStrategy
import androidx.compose.ui.graphics.layer.GraphicsLayer
import androidx.compose.ui.graphics.layer.drawLayer
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntSize
import kotlin.coroutines.coroutineContext
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.atan2
import kotlin.math.cos
import kotlin.math.min
import kotlin.math.pow
import kotlin.math.roundToInt
import kotlin.math.sin
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch

/** What lies on the desk. */
enum class Scene {
    /** The paper folded in half, its cover facing up. */
    CARD,

    /** The paper open. */
    SHEET,

    /** A sealed envelope crossing in pieces. */
    AIR,

    /** The letter has left and its link stays. */
    LINK,

    /** A closed envelope with its wax seal. */
    SEALED,

    /** Nothing but the outline of where an envelope would lie. */
    EMPTY,
}

/** The pieces an envelope crosses in. */
const val PIECES = 24
private const val COLUMNS = 6
private const val ROWS = 4

/** What a hand feels: a crease being run flat, wax being pressed, wax breaking. */
enum class Touch { CREASE, PRESS, BREAK }

/** One scene's real, usable content. While its paper moves, only the picture of it is drawn. */
@Stable
internal class Slot(val scene: Scene, val layer: GraphicsLayer) {
    var box by mutableStateOf(Rect.Zero)
    var alpha by mutableFloatStateOf(1f)
    var shift by mutableFloatStateOf(0f)
}

private class Place(val at: Offset, val k: Float) {
    fun toward(to: Place, t: Float) = Place(at.toward(to.at, t), mix(k, to.k, t))
}

private fun Rect.toward(to: Rect, t: Float) =
    Rect(mix(left, to.left, t), mix(top, to.top, t), mix(right, to.right, t), mix(bottom, to.bottom, t))

/**
 * Plays the short moves between scenes on one canvas laid over the page. The page itself always
 * holds the real content; while the paper moves, its own drawing is hidden, and the moment it
 * stops it is shown again. Nothing is drawn at rest, there is no loop to leave running, and
 * nothing moves at all when the phone is set to remove animations.
 */
@Stable
internal class Director(start: Scene, private val density: Density, private val feel: (Touch) -> Unit) {
    var colours by mutableStateOf(LightFold)

    /** The part of the page the paper lies on. */
    var stage by mutableStateOf(Rect.Zero)

    var current: Slot? = null
    var leaving: Slot? = null

    var at by mutableStateOf(start)
        private set
    private var goal by mutableStateOf(start)
    private var heading: Scene? = null
    private var have by mutableIntStateOf(0)
    private var want by mutableIntStateOf(0)
    private var lifted = 0f
    private var moving = false

    private var picture by mutableStateOf<(DrawScope.(Float) -> Unit)?>(null)
    private var time by mutableFloatStateOf(0f)

    private val u = density.density
    private var paper by mutableStateOf(Letter(330f * u, 470f * u))
    private var bird: Bird? = null
    private var envelope: ImageBitmap? = null
    private var envelopeOf: FoldColors? = null

    fun show(scene: Scene) {
        if (scene == goal) return
        if (scene == Scene.AIR) have = 0
        goal = scene
    }

    /** How many of the pieces have arrived. They cross in bursts, with nothing drawn in between. */
    fun pieces(count: Int, settled: Boolean = false) {
        want = count.coerceIn(0, PIECES)
        if (settled) have = want
    }

    val resting get() = at == goal && !moving

    fun draw(scope: DrawScope) = with(scope) {
        val now = picture
        if (now != null) return now(time)
        if (stage.isEmpty) return
        when (at) {
            Scene.AIR -> pieces(have, 0, 0f)
            Scene.SEALED -> sealed(middle())
            else -> Unit
        }
    }

    /** Waits for the next scene, plays the way there, and waits again. [onRest] ends each move. */
    suspend fun run(onRest: () -> Unit) {
        while (true) {
            snapshotFlow { at != goal || (at == Scene.AIR && have < want) }.first { it }
            val from = at
            val to = goal
            if (still()) {
                have = want
            } else {
                // The page under the first frame has to be laid out before anything can be drawn on it.
                withFrameNanos { }
                moving = true
                heading = to
                for (slot in listOfNotNull(leaving, current)) {
                    slot.layer.compositingStrategy = CompositingStrategy.Offscreen
                }
                if (from == to) {
                    cross()
                } else {
                    coroutineScope {
                        val move = launch { move(from, to) }
                        // Once the letter is on its way or has arrived, nobody waits for the show to end.
                        val skip = launch {
                            snapshotFlow { goal }.first { it != to }
                            if (to == Scene.LINK || to == Scene.SEALED || to == Scene.EMPTY) move.cancel()
                        }
                        move.join()
                        skip.cancel()
                    }
                }
                heading = null
                moving = false
            }
            at = to
            if (at != goal) continue
            lifted = 0f
            picture = null
            current?.run {
                alpha = 1f
                shift = 0f
                layer.compositingStrategy = CompositingStrategy.Auto
            }
            onRest()
        }
    }

    /** Lifts the closed card a little under a finger, or lets it fall shut. */
    suspend fun lift(to: Float) {
        val card = current ?: return
        if (still() || at != Scene.CARD || goal != Scene.CARD || moving || (to == 0f && lifted == 0f)) return
        val from = lifted
        val began = withFrameNanos { it }
        val ms = 190f * speed()
        while (at == Scene.CARD && goal == Scene.CARD) {
            val t = ((withFrameNanos { it } - began) / 1e6f / ms).coerceIn(0f, 1f)
            lifted = mix(from, to, settle(t))
            val sheet = Letter(card.box.width, card.box.height * 2f)
            val prints = Prints(front = { drawRect(colours.front) }, back = cover(card, sheet))
            val over = doubled(card.box)
            time = t
            picture = { laid(over, sheet) { drawStep(sheet, sheet.half, 1f - lifted, prints, colours) } }
            card.alpha = 0f
            if (t >= 1f) {
                if (to == 0f) {
                    picture = null
                    card.alpha = 1f
                }
                return
            }
        }
    }

    /** A closed envelope that was given the wrong words shakes its head. */
    suspend fun shake() {
        if (still() || at != Scene.SEALED || moving) return
        val place = middle()
        play(380) { t -> sealed(Place(place.at + Offset(sin(t * PI.toFloat() * 5f) * 13f * u * (1f - t), 0f), place.k)) }
        if (!moving) picture = null
    }

    private suspend fun speed() = coroutineContext[MotionDurationScale]?.scaleFactor ?: 1f
    private suspend fun still() = speed() <= 0f || stage.isEmpty

    /** One move of a set length. It hurries when the page has already gone further than the show. */
    private suspend fun play(ms: Int, frame: DrawScope.(Float) -> Unit) {
        val long = ms * speed()
        var spent = 0f
        // Up before the first wait, in the same frame that hid the live paper, so the desk is never bare.
        time = 0f
        picture = frame
        var last = withFrameNanos { it }
        while (spent < long) {
            val now = withFrameNanos { it }
            val behind = heading != null && (goal != heading || (goal == Scene.AIR && want - have > 8))
            spent += min(48f, (now - last) / 1e6f) * if (behind) 1.9f else 1f
            last = now
            time = (spent / long).coerceAtMost(1f)
        }
    }

    private suspend fun move(from: Scene, to: Scene) {
        val old = leaving
        val new = current ?: return
        when {
            to == Scene.SHEET && from == Scene.CARD -> open(old, new)
            to == Scene.CARD && from == Scene.SHEET && old != null -> close(old, new)
            to == Scene.AIR -> {
                if (from == Scene.SHEET && old != null) foldUp(old)
                old?.alpha = 0f
                split()
            }
            to == Scene.LINK && from == Scene.AIR -> finale(new)
            to == Scene.SHEET && (from == Scene.AIR || from == Scene.SEALED) -> {
                if (from == Scene.AIR) gather() else crack()
                unfold(new)
            }
            to == Scene.SEALED && from == Scene.SHEET && old != null -> {
                foldUp(old)
                press(middle())
            }
            to == Scene.SEALED -> arrive(old)
            else -> rise(old, new)
        }
    }

    // Where things are.

    private fun shape(w: Float, h: Float) {
        if (w < 1f || h < 1f || (abs(paper.w - w) < 1f && abs(paper.h - h) < 1f)) return
        paper = Letter(w, h)
        bird = null
        envelope = null
    }

    private fun middle(): Place {
        val k = min(1f, min(210f * u / paper.ph, min(stage.width * 0.8f / paper.pw, stage.height * 0.84f / paper.ph)))
        return Place(stage.center, k)
    }

    /** Here, at the bottom, and away, at the top: a letter leaves the phone upwards. */
    private fun spots(): Pair<Place, Place> {
        val k = min(middle().k, min(0.9f, (stage.height - 44f * u) / 2f / paper.ph))
        val gap = (paper.ph * k + 26f * u) / 2f
        val c = stage.center
        return Place(c + Offset(0f, gap), k) to Place(c - Offset(0f, gap), k)
    }

    /** Where the whole sheet lies when its envelope is at a place. */
    private fun around(p: Place): Rect {
        val left = p.at.x - paper.mx * p.k
        val top = p.at.y - paper.my * p.k
        return Rect(left, top, left + paper.w * p.k, top + paper.h * p.k)
    }

    /** The card's box together with the half that opens away from it. */
    private fun doubled(box: Rect) = Rect(box.left, box.top - box.height, box.right, box.bottom)

    // What things look like.

    private inline fun DrawScope.laid(box: Rect, sheet: Letter, crossinline draw: DrawScope.() -> Unit) = withTransform({
        translate(box.left, box.top)
        scale(box.width / sheet.w, box.height / sheet.h, Offset.Zero)
    }) { draw() }

    private fun live(slot: Slot, sheet: Letter): Print = {
        val w = slot.layer.size.width.toFloat().coerceAtLeast(1f)
        val h = slot.layer.size.height.toFloat().coerceAtLeast(1f)
        withTransform({ scale(sheet.w / w, sheet.h / h, Offset.Zero) }) { drawLayer(slot.layer) }
    }

    /** The closed card seen from the sheet's own back: upside down on the half that folds over. */
    private fun cover(card: Slot, sheet: Letter): Print = {
        drawRect(colours.back, size = Size(sheet.w, sheet.h))
        val w = card.layer.size.width.toFloat().coerceAtLeast(1f)
        val h = card.layer.size.height.toFloat().coerceAtLeast(1f)
        withTransform({
            translate(0f, sheet.h / 2f)
            scale(sheet.w / w, -sheet.h / 2f / h, Offset.Zero)
        }) { drawLayer(card.layer) }
    }

    private fun lining(): Print {
        val image = picture(paper.w, paper.h, density) { drawLining(size.width, size.height, colours) }
        return { drawImage(image) }
    }

    /** The closed envelope as one picture, so moving it or its pieces costs almost nothing. */
    private fun closed(): ImageBitmap {
        envelope?.let { if (envelopeOf == colours) return it }
        val sheet = paper
        val prints = Prints(
            front = { drawRect(colours.front, size = Size(sheet.w, sheet.h)) },
            back = { drawLining(sheet.w, sheet.h, colours) },
        )
        return picture(sheet.pw, sheet.ph, density) {
            withTransform({ translate(sheet.pw / 2f - sheet.mx, sheet.ph / 2f - sheet.my) }) {
                drawStep(sheet, sheet.closed, 0f, prints, colours)
            }
        }.also {
            envelope = it
            envelopeOf = colours
        }
    }

    private fun DrawScope.envelope(p: Place, alpha: Float = 1f) {
        val image = closed()
        val w = paper.pw * p.k
        val h = paper.ph * p.k
        drawImage(
            image,
            dstOffset = IntOffset((p.at.x - w / 2f).roundToInt(), (p.at.y - h / 2f).roundToInt()),
            dstSize = IntSize(w.roundToInt(), h.roundToInt()),
            alpha = alpha,
        )
    }

    private fun DrawScope.stamp(p: Place, size: Float = 1f) = withTransform({
        translate(p.at.x, p.at.y + paper.tip * p.k)
        scale(p.k * size * u, p.k * size * u, Offset.Zero)
    }) { drawSeal(colours) }

    private fun DrawScope.sealed(p: Place) {
        envelope(p)
        stamp(p)
    }

    private fun DrawScope.outline(p: Place, alpha: Float = 1f) {
        val size = Size(paper.pw * p.k, paper.ph * p.k)
        drawRect(
            colours.ink,
            topLeft = p.at - Offset(size.width / 2f, size.height / 2f),
            size = size,
            alpha = 0.5f * alpha,
            style = Stroke(1.5f * u, pathEffect = PathEffect.dashPathEffect(floatArrayOf(5f * u, 6f * u))),
        )
    }

    /** The envelope in pieces: [done] are across, [burst] more are crossing, [t] of the way. */
    private fun DrawScope.pieces(done: Int, burst: Int, t: Float, gap: Float = 1.04f) {
        val (from, to) = spots()
        val image = closed()
        val k = from.k
        val w = paper.pw / COLUMNS
        val h = paper.ph / ROWS
        val cut = IntSize(image.width / COLUMNS, image.height / ROWS)
        outline(from)
        outline(to)
        val step = if (burst > 1) min(0.1f, 0.55f / (burst - 1)) else 0f
        val span = 1f - step * (burst - 1).coerceAtLeast(0)

        fun DrawScope.piece(i: Int, at: Offset, size: Float, turn: Float) = withTransform({
            translate(at.x, at.y)
            rotate(turn, Offset.Zero)
            scale(size * k, size * k, Offset.Zero)
            translate(-w / 2f, -h / 2f)
        }) {
            drawImage(
                image,
                srcOffset = IntOffset(i % COLUMNS * cut.width, i / COLUMNS * cut.height),
                srcSize = cut,
                dstSize = IntSize(w.roundToInt() + 1, h.roundToInt() + 1),
            )
        }

        // Two passes, so the pieces in the air are over the ones that lie still.
        for (air in listOf(false, true)) for (i in 0 until PIECES) {
            val order = i * 7 % PIECES
            val spot = Offset(((i % COLUMNS + 0.5f) * w - paper.pw / 2f) * k, ((i / COLUMNS + 0.5f) * h - paper.ph / 2f) * k)
            val e = when {
                order < done -> 1f
                order < done + burst -> glide(((t - (order - done) * step) / span).coerceIn(0f, 1f))
                else -> 0f
            }
            val flying = e > 0f && e < 1f
            if (flying != air) continue
            val here = from.at + spot * gap
            val there = to.at + spot
            if (!flying) {
                piece(i, if (e == 0f) here else there, 1f, 0f)
            } else {
                val z = sin(PI.toFloat() * e)
                val away = if (order % 2 == 1) 1f else -1f
                piece(i, here.toward(there, e) + Offset(z * (50f + order % 4 * 14f) * away * u, 0f), 1f + z * 0.2f, z * away * 28f)
            }
        }
    }

    private fun DrawScope.bird(at: Offset, k: Float, become: Float, turn: Float = 0f, spread: Float = 1f) {
        val shown = bird ?: Bird(paper, u).also { bird = it }
        withTransform({
            translate(at.x, at.y)
            rotate(turn, Offset.Zero)
            scale(k, k, Offset.Zero)
        }) { with(shown) { draw(become, spread, colours) } }
        if (become < 0.3f) {
            val p = Place(at, k)
            envelope(p, 1f - become / 0.3f)
            if (become < 0.05f) stamp(p)
        }
    }

    // The moves.

    private suspend fun rise(old: Slot?, new: Slot) = play(340) { t ->
        val e = settle(t)
        old?.alpha = (1f - t * 3f).coerceAtLeast(0f)
        new.alpha = e
        new.shift = (1f - e) * 26f * u
    }

    /** The card opens downwards out of itself, with everything already written inside. */
    private suspend fun open(old: Slot?, new: Slot) {
        shape(new.box.width, new.box.height)
        val sheet = paper
        val start = doubled(old?.box ?: Rect(new.box.left, new.box.center.y, new.box.right, new.box.bottom))
        val prints = Prints(live(new, sheet), if (old != null) cover(old, sheet) else lining())
        val begin = lifted
        lifted = 0f
        old?.alpha = 0f
        play(600) { t ->
            val e = glide(t)
            laid(start.toward(new.box, e), sheet) { drawStep(sheet, sheet.half, 1f - mix(begin, 1f, e), prints, colours) }
        }
        feel(Touch.CREASE)
    }

    private suspend fun close(old: Slot, new: Slot) {
        shape(old.box.width, old.box.height)
        val sheet = paper
        val prints = Prints(live(old, sheet), cover(new, sheet))
        old.alpha = 0f
        play(500) { t ->
            val e = glide(t)
            laid(old.box.toward(doubled(new.box), e), sheet) { drawStep(sheet, sheet.half, e, prints, colours) }
        }
        feel(Touch.CREASE)
    }

    private suspend fun foldUp(old: Slot) {
        shape(old.box.width, old.box.height)
        val sheet = paper
        val prints = Prints(live(old, sheet), lining())
        val end = around(middle())
        old.alpha = 0f
        for ((i, step) in sheet.steps.withIndex()) {
            play(if (i == 1) 220 else 310) { t ->
                val e = glide(t)
                laid(old.box.toward(end, (i + e) / 4f), sheet) { drawStep(sheet, step, e, prints, colours) }
            }
            feel(Touch.CREASE)
        }
    }

    private suspend fun unfold(new: Slot) {
        val start = around(middle())
        val before = paper
        shape(new.box.width, new.box.height)
        val sheet = paper
        val prints = Prints(live(new, sheet), lining())
        // The sheet may be another size than the envelope it came in, so its box glides there as it opens.
        val h = start.width * sheet.h / sheet.w
        val top = start.top + start.height * before.my / before.h - h * sheet.my / sheet.h
        val begin = Rect(start.left, top, start.right, top + h)
        for (i in 3 downTo 0) {
            play(if (i == 1) 200 else 290) { t ->
                val e = glide(t)
                laid(begin.toward(new.box, (3 - i + e) / 4f), sheet) { drawStep(sheet, sheet.steps[i], 1f - e, prints, colours) }
            }
            feel(Touch.CREASE)
        }
    }

    /** The envelope settles at the bottom and comes apart into pieces, once. */
    private suspend fun split() {
        val start = middle()
        have = 0
        play(400) { t ->
            val e = glide(t)
            val (from, to) = spots()
            outline(to, e)
            envelope(start.toward(from, e))
        }
        play(220) { t -> pieces(0, 0, 0f, mix(1f, 1.04f, settle(t))) }
    }

    private suspend fun cross() {
        val done = have
        val burst = want - done
        if (burst <= 0) return
        play(if (burst > 6) 1150 else 850) { t -> pieces(done, burst, t) }
        have = done + burst
    }

    /** The send stopped: every piece comes home, and the envelope with them. */
    private suspend fun gather() {
        val done = have
        if (done > 0) play(440) { t -> pieces(0, done, 1f - t) }
        have = 0
        play(260) { t -> envelope(spots().first.toward(middle(), glide(t))) }
    }

    private suspend fun press(p: Place) {
        play(240) { t ->
            val give = 1f - 0.035f * sin(PI.toFloat() * ((t - 0.6f) / 0.4f).coerceIn(0f, 1f))
            envelope(Place(p.at, p.k * give))
            if (t > 0.15f) stamp(p, mix(2.4f, 1f, t * t * t))
        }
        feel(Touch.PRESS)
    }

    /** Whole again, sealed, and gone: the envelope turns into the bird, and its trail underlines the link. */
    private suspend fun finale(new: Slot) {
        want = PIECES
        cross()
        val end = middle()
        play(380) { t ->
            val e = glide(t)
            val (from, to) = spots()
            outline(from, 1f - e)
            envelope(to.toward(end, e))
        }
        press(end)
        play(240) { sealed(end) }
        play(660) { t -> bird(end.at, end.k, t) }
        play(240) { t ->
            val dip = sin(PI.toFloat() * t)
            bird(end.at + Offset(0f, dip * 8f * u), end.k * (1f - 0.07f * dip), 1f, spread = 1f - 0.5f * dip)
        }
        // It leaves over the right edge, low enough to stay in sight the whole way.
        val path = Curve(
            end.at,
            end.at + Offset(stage.width * 0.1f, 130f * u),
            Offset(stage.right + 130f * u, stage.top + stage.height * 0.08f),
        )
        val line = Path()
        fun DrawScope.trail(length: Float, straight: Float) {
            line.rewind()
            for (i in 0..40) {
                val p = path.at(length * i / 40f)
                val x = mix(p.x, mix(new.box.left, new.box.right, i / 40f), straight)
                val y = mix(p.y, new.box.bottom - UNDERLINE * u / 2f, straight)
                if (i == 0) line.moveTo(x, y) else line.lineTo(x, y)
            }
            val cap = if (straight == 1f) StrokeCap.Butt else StrokeCap.Round
            drawPath(line, colours.line, style = Stroke(mix(3f, UNDERLINE, straight) * u, cap = cap))
        }
        play(820) { t ->
            val e = t * t * (1.6f - 0.6f * t)
            trail(e, 0f)
            fly(path, e, t, end.k, (e * 4f).coerceAtMost(1f), mix(1f, 0.62f, e))
        }
        play(520) { t ->
            trail(1f, glide(t))
            new.alpha = t
        }
    }

    private fun DrawScope.fly(path: Curve, e: Float, t: Float, k: Float, lean: Float, size: Float) {
        val way = path.at((e + 0.01f).coerceAtMost(1f)) - path.at((e - 0.01f).coerceAtLeast(0f))
        val turn = (atan2(way.y, way.x) * 180f / PI.toFloat() + 90f) * lean
        bird(path.at(e), k * size, 1f, turn, 0.45f + 0.55f * abs(cos(t * PI.toFloat() * 3f)))
    }

    /** The bird brings a letter: it lands, and folds itself back into the sealed envelope. */
    private suspend fun arrive(old: Slot?) {
        val end = middle()
        val path = Curve(
            Offset(stage.left - 120f * u, stage.top + stage.height * 0.1f),
            Offset(stage.left + stage.width * 0.2f, end.at.y + 150f * u),
            end.at,
        )
        play(900) { t ->
            old?.alpha = (1f - t * 7f).coerceAtLeast(0f)
            val e = 1f - (1f - t).pow(2.2f)
            fly(path, e, t, end.k, if (e > 0.72f) 1f - glide((e - 0.72f) / 0.28f) else 1f, mix(0.62f, 1f, e))
        }
        old?.alpha = 0f
        play(600) { t -> bird(end.at, end.k, 1f - t) }
        feel(Touch.PRESS)
    }

    private suspend fun crack() {
        val place = middle()
        feel(Touch.BREAK)
        val halves = listOf(-1f, 1f).map { s ->
            s to Path().apply {
                moveTo(0f, -34f)
                for ((x, y) in listOf(5f to -12f, -5f to 4f, 3f to 34f, s * 40f to 34f, s * 40f to -34f)) lineTo(x, y)
                close()
            }
        }
        play(360) { t ->
            envelope(place)
            for ((s, half) in halves) withTransform({
                translate(place.at.x + s * settle(t) * 46f * u, place.at.y + paper.tip * place.k + t * t * 90f * u)
                rotate(s * t * 52f, Offset.Zero)
                scale(place.k * u * (1f - 0.35f * t * t), place.k * u * (1f - 0.35f * t * t), Offset.Zero)
            }) { clipPath(half) { drawSeal(colours) } }
        }
    }

    private class Curve(private val a: Offset, private val b: Offset, private val c: Offset) {
        fun at(t: Float): Offset {
            val i = 1f - t
            return a * (i * i) + b * (2f * i * t) + c * (t * t)
        }
    }

    companion object {
        /** How thick the line under a link is, in dp. */
        const val UNDERLINE = 5f
    }
}

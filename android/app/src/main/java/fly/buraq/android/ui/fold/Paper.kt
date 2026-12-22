// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.ui.fold

import android.graphics.Matrix
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Canvas
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.drawscope.CanvasDrawScope
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.clipPath
import androidx.compose.ui.graphics.nativeCanvas
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.LayoutDirection
import kotlin.math.PI
import kotlin.math.ceil
import kotlin.math.cos
import kotlin.math.hypot
import kotlin.math.sin

/*
 * Paper that folds. A sheet is a stack of flat pieces, bottom first. Each piece is the part of the
 * sheet it was cut from plus the way it has been turned since, so whatever is printed there, which
 * is the screen's own live content, folds along with it.
 */

/** What a face of the paper shows, drawn in the flat sheet's own coordinates. */
internal typealias Print = DrawScope.() -> Unit

internal class Prints(val front: Print, val back: Print)

internal fun mix(a: Float, b: Float, t: Float) = a + (b - a) * t

/** Slow in and out, for anything that travels. */
internal fun glide(t: Float): Float {
    if (t < 0.5f) return 4f * t * t * t
    val u = 2f - 2f * t
    return 1f - u * u * u / 2f
}

internal fun settle(t: Float): Float {
    val u = 1f - t
    return 1f - u * u * u
}

/** A flat move: x' = a x + c y + e, y' = b x + d y + f. */
internal class Affine(
    private val a: Float,
    private val b: Float,
    private val c: Float,
    private val d: Float,
    private val e: Float,
    private val f: Float,
) {
    fun x(x: Float, y: Float) = a * x + c * y + e
    fun y(x: Float, y: Float) = b * x + d * y + f

    /** This move, made after [first]. */
    fun after(first: Affine) = Affine(
        a = a * first.a + c * first.b,
        b = b * first.a + d * first.b,
        c = a * first.c + c * first.d,
        d = b * first.c + d * first.d,
        e = a * first.e + c * first.f + e,
        f = b * first.e + d * first.f + f,
    )

    fun matrix() = Matrix().apply { setValues(floatArrayOf(a, c, e, b, d, f, 0f, 0f, 1f)) }

    companion object {
        val Still = Affine(1f, 0f, 0f, 1f, 0f, 0f)
    }
}

internal class Line(val ax: Float, val ay: Float, val bx: Float, val by: Float) {
    private val dx = bx - ax
    private val dy = by - ay
    private val long = hypot(dx, dy)

    /** How far a point is from the line, positive on the side that turns over. */
    fun off(x: Float, y: Float) = (dx * (y - ay) - dy * (x - ax)) / long

    fun flipped() = Line(bx, by, ax, ay)

    /** The direction pointing away from the line, towards the side that turns over. */
    val nx = -dy / long
    val ny = dx / long

    fun reflection(): Affine {
        val k = nx * ax + ny * ay
        return Affine(
            a = 1f - 2f * nx * nx,
            b = -2f * nx * ny,
            c = -2f * nx * ny,
            d = 1f - 2f * ny * ny,
            e = 2f * k * nx,
            f = 2f * k * ny,
        )
    }
}

/** [from] holds the corners on the flat sheet as x, y pairs; [pose] is where they are now. */
internal class Piece(val from: FloatArray, val pose: Affine, val back: Boolean, val turns: Int) {
    val corners get() = from.size / 2
    fun x(i: Int) = pose.x(from[i * 2], from[i * 2 + 1])
    fun y(i: Int) = pose.y(from[i * 2], from[i * 2 + 1])

    val matrix by lazy(LazyThreadSafetyMode.NONE) { pose.matrix() }
    val cut by lazy(LazyThreadSafetyMode.NONE) {
        Path().apply {
            for (i in 0 until corners) if (i == 0) moveTo(from[0], from[1]) else lineTo(from[i * 2], from[i * 2 + 1])
            close()
        }
    }
    val shape by lazy(LazyThreadSafetyMode.NONE) {
        Path().apply {
            for (i in 0 until corners) if (i == 0) moveTo(x(0), y(0)) else lineTo(x(i), y(i))
            close()
        }
    }
}

internal class Moving(val piece: Piece, val line: Line)

internal class Step(val still: List<Piece>, val moving: List<Moving>, val next: List<Piece>)

private class Fold(val line: Line, val towardX: Float, val towardY: Float)

/** Splits a piece along a line, into the part on the side that turns over and the rest. */
private fun slice(piece: Piece, line: Line): Pair<Piece?, Piece?> {
    val over = ArrayList<Float>()
    val rest = ArrayList<Float>()
    for (i in 0 until piece.corners) {
        val j = (i + 1) % piece.corners
        val px = piece.from[i * 2]
        val py = piece.from[i * 2 + 1]
        val d = line.off(piece.x(i), piece.y(i))
        val e = line.off(piece.x(j), piece.y(j))
        (if (d > EDGE) over else rest).run { add(px); add(py) }
        if ((d > EDGE) != (e > EDGE)) {
            val k = d / (d - e)
            val x = mix(px, piece.from[j * 2], k)
            val y = mix(py, piece.from[j * 2 + 1], k)
            over.run { add(x); add(y) }
            rest.run { add(x); add(y) }
        }
    }
    fun part(points: List<Float>) =
        if (points.size > 4) Piece(points.toFloatArray(), piece.pose, piece.back, piece.turns) else null
    return part(over) to part(rest)
}

private const val EDGE = 1e-3f

/** One fold along one or more lines at once; everything on the marked side turns over. */
private fun fold(pieces: List<Piece>, folds: List<Fold>): Step {
    var still = pieces
    val moving = ArrayList<Moving>()
    for (f in folds) {
        val line = if (f.line.off(f.towardX, f.towardY) > 0f) f.line else f.line.flipped()
        val keep = ArrayList<Piece>()
        for (piece in still) {
            val (over, rest) = slice(piece, line)
            if (over != null) moving += Moving(over, line)
            if (rest != null) keep += rest
        }
        still = keep
    }
    val turned = moving.asReversed().map { (it.line.reflection()).let { r ->
        Piece(it.piece.from, r.after(it.piece.pose), !it.piece.back, it.piece.turns + 1)
    } }
    return Step(still, moving, still + turned)
}

/** A sheet of a size, and every fold that turns it into an envelope. */
internal class Letter(val w: Float, val h: Float) {
    private val a = w * 0.15f
    private val b = w * 0.85f
    private val flap = h * 0.275f
    private val hem = h * 0.675f

    /** The closed envelope: its size, its middle on the sheet, and how far below that the seal sits. */
    val pw = b - a
    val ph = hem - flap
    val mx = w / 2f
    val my = (flap + hem) / 2f
    val tip = flap * 2f - my

    private val whole = listOf(Piece(floatArrayOf(0f, 0f, w, 0f, w, h, 0f, h), Affine.Still, back = false, turns = 0))

    /** Sides, corners, bottom, flap: a flat sheet becomes a closed envelope. */
    val steps: List<Step> = buildList {
        val sides = listOf(Fold(Line(a, 0f, a, h), 0f, 0f), Fold(Line(b, 0f, b, h), w, 0f))
        val shoulder = h * 0.2f
        val corners = listOf(
            Fold(Line(w / 2f, 0f, a, shoulder), a, 0f),
            Fold(Line(w / 2f, 0f, b, shoulder), b, 0f),
        )
        add(fold(whole, sides))
        add(fold(last().next, corners))
        add(fold(last().next, listOf(Fold(Line(a, hem, b, hem), w / 2f, h))))
        add(fold(last().next, listOf(Fold(Line(a, flap, b, flap), w / 2f, 0f))))
    }

    /** The one fold between the closed card and the open sheet. */
    val half: Step = fold(whole, listOf(Fold(Line(0f, h / 2f, w, h / 2f), w / 2f, 0f)))

    /** Folded shut, with nothing moving. */
    val closed = Step(steps.last().next, emptyList(), emptyList())
}

private inline fun DrawScope.moved(matrix: Matrix, draw: DrawScope.() -> Unit) {
    val canvas = drawContext.canvas.nativeCanvas
    val depth = canvas.save()
    canvas.concat(matrix)
    draw()
    canvas.restoreToCount(depth)
}

/** The parts of a fold that one frame needs, turned about [line] and seen from above the middle. */
private fun turned(line: Line, sheet: Letter, cos: Float, sin: Float, far: Float): Matrix {
    val flat = floatArrayOf(0f, 0f, sheet.w, 0f, sheet.w, sheet.h, 0f, sheet.h)
    val seen = FloatArray(8)
    for (i in 0 until 4) {
        val x = flat[i * 2]
        val y = flat[i * 2 + 1]
        val d = line.off(x, y)
        val near = far / (far - d * sin)
        val qx = x + line.nx * d * (cos - 1f)
        val qy = y + line.ny * d * (cos - 1f)
        seen[i * 2] = (qx - sheet.w / 2f) * near + sheet.w / 2f
        seen[i * 2 + 1] = (qy - sheet.h / 2f) * near + sheet.h / 2f
    }
    return Matrix().apply { setPolyToPoly(flat, 0, seen, 0, 4) }
}

private val Shade = Color(0xFF1E0E22)
private val Light = Color(0xFFFFE2C8)

/** Draws the sheet partway through a fold: [turn] runs from 0, flat, to 1, folded over. */
internal fun DrawScope.drawStep(sheet: Letter, step: Step, turn: Float, prints: Prints, colours: FoldColors) {
    val angle = PI.toFloat() * turn
    val cos = cos(angle)
    val rise = sin(angle)
    val dp = density

    fun DrawScope.face(piece: Piece, back: Boolean, shade: Float) {
        moved(piece.matrix) { clipPath(piece.cut) { (if (back) prints.back else prints.front)() } }
        if (back && piece.turns > 0) drawPath(piece.shape, Light, alpha = 0.055f * piece.turns)
        if (shade > 0.01f) drawPath(piece.shape, Shade, alpha = shade)
        if (back) drawPath(piece.shape, colours.crease, style = Stroke(1.3f * dp))
        else drawPath(piece.shape, Shade, alpha = 0.3f, style = Stroke(0.9f * dp))
    }

    for (piece in step.still) face(piece, piece.back, 0f)
    val over = cos < 0f
    val far = maxOf(1500f * dp, sheet.h * 1.6f)
    for (it in if (over) step.moving.asReversed() else step.moving) {
        if (rise > 0.02f) {
            val shadow = turned(it.line, sheet, cos, 0f, far)
            shadow.postTranslate(rise * 7f * dp, rise * 15f * dp)
            moved(shadow) { drawPath(it.piece.shape, Shade, alpha = 0.16f) }
        }
        moved(turned(it.line, sheet, cos, rise, far)) {
            face(it.piece, if (over) !it.piece.back else it.piece.back, rise * if (over) 0.25f else 0.15f)
        }
    }
}

/** Draws once into a picture that costs almost nothing to move about. */
internal fun picture(w: Float, h: Float, density: Density, draw: DrawScope.() -> Unit): ImageBitmap {
    val image = ImageBitmap(ceil(w).toInt().coerceAtLeast(1), ceil(h).toInt().coerceAtLeast(1))
    CanvasDrawScope().draw(density, LayoutDirection.Ltr, Canvas(image), Size(w, h), draw)
    return image
}

/** The inside of a security envelope: a fine pattern nobody can read through. */
internal fun DrawScope.drawLining(w: Float, h: Float, colours: FoldColors) {
    drawRect(colours.back, size = Size(w, h))
    val u = density
    val weave = Path()
    var y = 0f
    var row = 0
    while (y < h + 16f * u) {
        var x = if (row % 2 == 1) 9f * u else 0f
        while (x < w + 16f * u) {
            weave.moveTo(x - 5f * u, y - 3f * u)
            weave.lineTo(x, y + u)
            weave.lineTo(x + 5f * u, y - 3f * u)
            weave.lineTo(x, y + 4f * u)
            weave.close()
            x += 18f * u
        }
        y += 13f * u
        row++
    }
    drawPath(weave, colours.weave)
}

internal fun Offset.toward(other: Offset, t: Float) = Offset(mix(x, other.x, t), mix(y, other.y, t))

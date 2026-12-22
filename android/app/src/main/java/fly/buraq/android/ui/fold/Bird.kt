// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.ui.fold

import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathMeasure
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.withTransform
import androidx.compose.ui.graphics.vector.PathParser
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.sin

/** The Lanternwing, part by part: the short wings, the long ones, the head and the lamp it carries. */
private enum class Part(d: String) {
    LEFT_COVER("M72 89C68 103 56 114 37 123 35 108 48 85 64 83Z"),
    RIGHT_COVER("M88 89C92 103 104 114 123 123 125 108 112 85 96 83Z"),
    LEFT_WING("M73 82C59 79 32 69 23 48 17 35 20 24 24 15 45 27 67 46 73 82Z"),
    RIGHT_WING("M87 82C101 79 128 69 137 48 143 35 140 24 136 15 115 27 93 46 87 82Z"),
    HEAD("M80 44C89 44 91 54 87 61L80 73 73 61C69 54 71 44 80 44Z"),
    LAMP("M80 88C83 101 94 109 94 121 94 132 86 140 80 147 74 140 66 132 66 121 66 109 77 101 80 88Z"),
    ;

    val path: Path = PathParser().parsePathString(d).toPath()
}

private const val POINTS = 48
private const val SIZE = 1.5f

private fun outline(path: Path): List<Offset> {
    val measure = PathMeasure().apply { setPath(path, forceClosed = true) }
    return List(POINTS) { measure.getPosition(measure.length * it / POINTS) }
}

private fun area(points: List<Offset>): Float {
    var sum = 0f
    for (i in points.indices) {
        val p = points[i]
        val q = points[(i + 1) % points.size]
        sum += p.x * q.y - q.x * p.y
    }
    return sum
}

private fun middle(points: List<Offset>) =
    points.fold(Offset.Zero) { m, p -> m + p / points.size.toFloat() }

/** Matches two outlines point for point, by the turn that moves them least, so a morph never twists. */
private fun match(a: List<Offset>, b: List<Offset>): List<Offset> {
    val other = if (area(a) * area(b) < 0f) b.asReversed() else b
    val shift = middle(other) - middle(a)
    var best = Float.MAX_VALUE
    var turn = 0
    for (k in 0 until POINTS) {
        var far = 0f
        for (i in 0 until POINTS step 4) far += (a[i] - other[(i + k) % POINTS] + shift).getDistanceSquared()
        if (far < best) {
            best = far
            turn = k
        }
    }
    return List(POINTS) { other[(it + turn) % POINTS] }
}

private class Morph(val part: Part, val delay: Float, val from: List<Offset>, val to: List<Offset>)

/** The envelope's panels paired with the bird's parts, and its seal with the lamp. */
internal class Bird(sheet: Letter, private val u: Float) {
    private val morphs: List<Morph>
    private val path = Path()

    init {
        val w = sheet.pw / 2f
        val h = sheet.ph / 2f
        fun shape(vararg p: Float) = outline(
            Path().apply {
                moveTo(p[0], p[1])
                for (i in 2 until p.size step 2) lineTo(p[i], p[i + 1])
                close()
            },
        )
        fun panel(l: Float, t: Float, r: Float, b: Float) = shape(l, t, r, t, r, b, l, b)
        fun morph(part: Part, delay: Float, from: List<Offset>) = Morph(
            part,
            delay,
            from,
            match(from, outline(part.path).map { (it - Offset(80f, 81f)) * SIZE * u }),
        )
        val seal = List(POINTS) {
            val a = it / POINTS.toFloat() * 2f * PI.toFloat()
            Offset(cos(a) * 24f * u, sheet.tip + sin(a) * 24f * u)
        }
        morphs = listOf(
            morph(Part.LEFT_COVER, 0.04f, panel(-w, 0f, 0f, h)),
            morph(Part.RIGHT_COVER, 0.04f, panel(0f, 0f, w, h)),
            morph(Part.LEFT_WING, 0.12f, panel(-w, -h, 0f, 0f)),
            morph(Part.RIGHT_WING, 0.12f, panel(0f, -h, w, 0f)),
            morph(Part.HEAD, 0.2f, shape(0f, -h, 16f * u, -h + 20f * u, 0f, -h + 44f * u, -16f * u, -h + 20f * u)),
            morph(Part.LAMP, 0f, seal),
        )
    }

    /** Draws the bird about the origin. [become] runs from the closed envelope, 0, to the bird, 1. */
    fun DrawScope.draw(become: Float, spread: Float, colours: FoldColors) {
        for (m in morphs) {
            val e = glide(((become - m.delay) / 0.76f).coerceIn(0f, 1f))
            val narrow = if (m.part == Part.HEAD || m.part == Part.LAMP) 1f else mix(1f, spread, e)
            path.rewind()
            for (i in 0 until POINTS) {
                val x = mix(m.from[i].x, m.to[i].x, e) * narrow
                val y = mix(m.from[i].y, m.to[i].y, e)
                if (i == 0) path.moveTo(x, y) else path.lineTo(x, y)
            }
            path.close()
            drawPath(
                path,
                when (m.part) {
                    Part.LAMP -> colours.seal
                    Part.LEFT_COVER, Part.RIGHT_COVER -> colours.weave
                    else -> colours.back
                },
            )
        }
    }
}

private val wax by lazy {
    Path().apply {
        for (i in 0 until 40) {
            val a = i / 40f * 2f * PI.toFloat()
            val r = 25f + 1.4f * sin(a * 5f) + sin(a * 3f + 1f)
            if (i == 0) moveTo(cos(a) * r, sin(a) * r) else lineTo(cos(a) * r, sin(a) * r)
        }
        close()
    }
}

/** The wax seal, pressed with the mark, about the origin. Its units are the sheet's dp. */
internal fun DrawScope.drawSeal(colours: FoldColors) {
    drawPath(wax, colours.seal)
    withTransform({
        scale(0.2f, 0.2f, Offset.Zero)
        translate(-80f, -81f)
    }) {
        for (part in Part.entries) drawPath(part.path, colours.mark)
    }
}

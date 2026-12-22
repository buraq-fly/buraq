// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.ui.fold

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.tween
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.layer.GraphicsLayer
import androidx.compose.ui.graphics.layer.drawLayer
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.layout.layoutId
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalGraphicsContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.dp
import fly.buraq.android.ui.guide.LocalGuideController
import kotlin.math.max
import kotlin.math.roundToInt

/** The widest a sheet of paper gets, on tablets and in landscape. */
private val PaperWidth = 480.dp

private class Held<T>(val id: Int, val slot: Slot, state: T) {
    var state by mutableStateOf(state)
}

/**
 * The desk: one sheet of paper that turns into whatever the transfer is at, the words about it
 * underneath, and the buttons in a dock at the bottom where a thumb reaches them.
 *
 * [paper] draws what is written on the paper for a scene, from the last [state] that scene had, so
 * a sheet still shows its files while it folds up although the app has already moved on.
 */
@Composable
fun <T> FoldStage(
    scene: Scene,
    state: T,
    modifier: Modifier = Modifier,
    pieces: Int = 0,
    refused: Int = 0,
    fill: Boolean = true,
    press: MutableInteractionSource? = null,
    onRest: (Scene) -> Unit = {},
    paper: @Composable (Scene, T) -> Unit,
    words: @Composable ColumnScope.() -> Unit,
    dock: @Composable ColumnScope.() -> Unit,
) {
    val density = LocalDensity.current
    val graphics = LocalGraphicsContext.current
    val haptic = LocalHapticFeedback.current
    val colours = LocalFoldColors.current
    val layers = remember { ArrayList<GraphicsLayer>() }
    val guide = LocalGuideController.current

    fun held(id: Int) = Held(id, Slot(scene, graphics.createGraphicsLayer().also { layers += it }), state)

    val director = remember {
        Director(scene, density) { touch ->
            haptic.performHapticFeedback(
                when (touch) {
                    Touch.CREASE -> HapticFeedbackType.SegmentTick
                    Touch.PRESS -> HapticFeedbackType.Confirm
                    Touch.BREAK -> HapticFeedbackType.GestureThresholdActivate
                },
            )
        }.also { it.pieces(pieces, settled = true) }
    }
    var current by remember { mutableStateOf(held(0)) }
    var leaving by remember { mutableStateOf<Held<T>?>(null) }
    if (current.slot.scene != scene) {
        leaving = current
        // Hidden until the paper has turned into it.
        current = held(current.id + 1).also { it.slot.alpha = 0f }
    } else if (current.state != state) {
        current.state = state
    }
    DisposableEffect(Unit) {
        onDispose {
            layers.forEach(graphics::releaseGraphicsLayer)
            guide?.moving = false
        }
    }

    SideEffect {
        director.colours = colours
        director.current = current.slot
        director.leaving = leaving?.slot
        director.show(scene)
        director.pieces(pieces)
        if (director.at != scene) guide?.moving = true
    }
    LaunchedEffect(Unit) {
        director.run {
            leaving = null
            layers.filter { it !== current.slot.layer }.forEach {
                graphics.releaseGraphicsLayer(it)
                layers -= it
            }
            guide?.moving = false
            onRest(current.slot.scene)
        }
    }
    if (press != null) {
        val pressed by press.collectIsPressedAsState()
        LaunchedEffect(pressed) { director.lift(if (pressed) 0.13f else 0f) }
    }
    LaunchedEffect(refused) {
        if (refused > 0) {
            haptic.performHapticFeedback(HapticFeedbackType.Reject)
            director.shake()
        }
    }

    Column(modifier.fillMaxWidth()) {
        BoxWithConstraints(Modifier.weight(1f, fill = fill)) {
            val room = if (fill) constraints.maxHeight else 0
            // While a sheet folds up it lies over the words below it, so they wait until it is out of the way.
            val folding = leaving?.slot?.scene == Scene.SHEET && (scene == Scene.AIR || scene == Scene.SEALED)
            // Every scene starts at its top.
            val scroll = key(scene) { rememberScrollState() }
            Layout(
                modifier = Modifier.fillMaxWidth().verticalScroll(scroll),
                content = {
                    leaving?.let { old ->
                        key(old.id) { Sheet(old.slot, Modifier.layoutId("leaving")) { paper(old.slot.scene, old.state) } }
                    }
                    key(current.id) {
                        Sheet(current.slot, Modifier.layoutId("paper")) { paper(current.slot.scene, current.state) }
                    }
                    Column(
                        modifier = Modifier.layoutId("words").arriving(scene.words(), if (folding) 620 else 90),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                        content = words,
                    )
                    Box(Modifier.layoutId("canvas").drawBehind { director.draw(this) })
                },
            ) { measurables, constraints ->
                val width = constraints.maxWidth
                val side = 18.dp.roundToPx()
                val edge = 12.dp.roundToPx()
                val sheet = (width - side * 2).coerceAtMost(PaperWidth.roundToPx())
                fun find(id: String) = measurables.firstOrNull { it.layoutId == id }
                val below = find("words")!!.measure(Constraints(maxWidth = width))
                val page = find("paper")!!.measure(Constraints(maxWidth = sheet))
                // An envelope keeps its place while the words under it change. Paper lies in the middle.
                val open = room - below.height
                val least = when (scene) {
                    Scene.AIR, Scene.LINK -> 300.dp.roundToPx()
                    Scene.SEALED -> max(236.dp.roundToPx(), open)
                    else -> open
                }
                val stage = max(page.height + edge * 2, least)
                // At least the whole screen, so nothing that is still leaving gets cut off.
                val height = max(stage + below.height, room)

                val old = find("leaving")
                val gone = old?.measure(Constraints(maxWidth = sheet))
                val over = find("canvas")!!.measure(Constraints.fixed(width, height))
                val x = (width - page.width) / 2
                val y = (stage - page.height) / 2
                val box = Rect(Offset(x.toFloat(), y.toFloat()), Size(page.width.toFloat(), page.height.toFloat()))
                if (current.slot.box != box) current.slot.box = box
                val desk = Rect(0f, 0f, width.toFloat(), stage.toFloat())
                if (director.stage != desk) director.stage = desk
                layout(width, height) {
                    gone?.place(leaving!!.slot.box.left.roundToInt(), leaving!!.slot.box.top.roundToInt())
                    page.place(x, y)
                    below.place((width - below.width) / 2, stage)
                    over.place(0, 0)
                }
            }
        }
        Column(
            modifier = Modifier
                .align(Alignment.CenterHorizontally)
                .widthIn(max = PaperWidth + 36.dp)
                .fillMaxWidth()
                .arriving(scene.words())
                .padding(start = 18.dp, end = 18.dp, top = 14.dp, bottom = 12.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(10.dp),
            content = dock,
        )
    }
}

/** The live paper of one scene. It is always recorded, so it can fold; it is drawn only at rest. */
@Composable
private fun Sheet(slot: Slot, modifier: Modifier, content: @Composable () -> Unit) {
    Box(
        modifier.drawWithContent {
            slot.layer.record { this@drawWithContent.drawContent() }
            slot.layer.alpha = 1f
            val alpha = slot.alpha
            if (alpha <= 0f) return@drawWithContent
            if (alpha >= 1f && slot.shift == 0f) {
                drawLayer(slot.layer)
            } else {
                val canvas = drawContext.canvas
                canvas.save()
                canvas.translate(0f, slot.shift)
                slot.layer.alpha = alpha
                drawLayer(slot.layer)
                canvas.restore()
            }
        },
    ) { content() }
}

/** A letter that has arrived is still the same letter: its name and buttons stay where they are. */
private fun Scene.words() = if (this == Scene.LINK) Scene.AIR else this

/** Fades in and settles once, each time the scene it belongs to begins. */
@Composable
internal fun Modifier.arriving(scene: Scene, wait: Int = 90): Modifier {
    val first = remember { scene }
    val shown = remember(scene) { Animatable(if (scene == first) 1f else 0f) }
    LaunchedEffect(shown) { shown.animateTo(1f, tween(300, delayMillis = wait, easing = FastOutSlowInEasing)) }
    return graphicsLayer {
        alpha = shown.value
        translationY = (1f - shown.value) * 10.dp.toPx()
    }
}

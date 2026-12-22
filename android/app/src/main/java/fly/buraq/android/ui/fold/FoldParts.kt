// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.ui.fold

import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsFocusedAsState
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.ProgressBarRangeInfo
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.progressBarRangeInfo
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.em
import androidx.compose.ui.unit.sp
import fly.buraq.android.ui.components.ButtonLeadingIcon
import fly.buraq.android.ui.theme.BuraqThemeTokens
import fly.buraq.android.ui.theme.PaperTheme
import kotlin.math.floor

/** What the screens on the desk are made of. */

private val Corner = RoundedCornerShape(12.dp)

/** Pieces that have wholly arrived. */
fun piecesOf(fraction: Float): Int = floor(fraction.coerceIn(0f, 1f) * PIECES + 1e-4f).toInt()

/** A button that gives a little under the finger. [quiet] is the outlined one. */
@Composable
fun DeskButton(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    icon: ImageVector? = null,
    quiet: Boolean = false,
    enabled: Boolean = true,
    busy: Boolean = false,
    height: Dp = if (quiet) 50.dp else 56.dp,
) {
    val colors = BuraqThemeTokens.colors
    val touch = remember { MutableInteractionSource() }
    val pressed by touch.collectIsPressedAsState()
    val give by animateFloatAsState(if (pressed) 0.97f else 1f, spring(dampingRatio = 0.6f, stiffness = 900f), label = "give")
    val ink = if (quiet) colors.ink else colors.buttonInk
    Surface(
        onClick = onClick,
        enabled = enabled && !busy,
        shape = Corner,
        color = if (quiet) colors.page.copy(alpha = 0f) else colors.button,
        contentColor = ink,
        border = if (quiet) BorderStroke(1.5.dp, colors.ink.copy(alpha = 0.75f)) else null,
        interactionSource = touch,
        modifier = modifier
            .heightIn(min = height)
            .graphicsLayer {
                scaleX = give
                scaleY = give
                alpha = if (enabled) 1f else 0.45f
            },
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 14.dp),
            horizontalArrangement = Arrangement.Center,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (icon != null || busy) {
                ButtonLeadingIcon(loading = busy, icon = icon, tint = ink, size = 19.dp)
                Box(Modifier.size(9.dp))
            }
            Text(
                text = text,
                style = MaterialTheme.typography.labelLarge.copy(fontSize = if (quiet) 15.sp else 17.sp, lineHeight = 21.sp),
                maxLines = 1,
                softWrap = false,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

/** A square button for something its picture says well enough. [label] is read out loud. */
@Composable
fun DeskIcon(icon: ImageVector, label: String, onClick: () -> Unit, enabled: Boolean = true) {
    val colors = BuraqThemeTokens.colors
    Surface(
        onClick = onClick,
        enabled = enabled,
        shape = Corner,
        color = colors.page.copy(alpha = 0f),
        border = BorderStroke(1.5.dp, colors.ink.copy(alpha = 0.75f)),
        modifier = Modifier.size(56.dp).graphicsLayer { alpha = if (enabled) 1f else 0.45f },
    ) {
        Box(contentAlignment = Alignment.Center) {
            Icon(icon, contentDescription = label, tint = colors.ink, modifier = Modifier.size(22.dp))
        }
    }
}

/** Words that can be pressed, underlined so they look it. */
@Composable
fun DeskLink(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    icon: ImageVector? = null,
    enabled: Boolean = true,
    danger: Boolean = false,
) {
    val colors = BuraqThemeTokens.colors
    val ink = if (danger) colors.error else colors.ink
    Row(
        modifier = modifier
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .heightIn(min = 44.dp)
            .graphicsLayer { alpha = if (enabled) 1f else 0.45f },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        if (icon != null) Icon(icon, contentDescription = null, tint = ink, modifier = Modifier.size(18.dp))
        Text(
            text = text,
            style = MaterialTheme.typography.titleSmall,
            color = ink,
            maxLines = 1,
            modifier = Modifier.drawBehind {
                val y = size.height - 0.5.dp.toPx()
                drawLine(ink.copy(alpha = 0.4f), Offset(0f, y), Offset(size.width, y), 1.dp.toPx())
            },
        )
    }
}

@Composable
fun DeskRow(modifier: Modifier = Modifier, content: @Composable RowScope.() -> Unit) = Row(
    modifier = modifier.fillMaxWidth(),
    horizontalArrangement = Arrangement.spacedBy(10.dp),
    verticalAlignment = Alignment.CenterVertically,
    content = content,
)

/** The first thing to read on a screen. */
@Composable
fun DeskSay(text: String, modifier: Modifier = Modifier) = Text(
    text = text,
    style = MaterialTheme.typography.titleLarge,
    color = BuraqThemeTokens.colors.ink,
    textAlign = TextAlign.Center,
    modifier = modifier.padding(horizontal = 26.dp),
)

@Composable
fun DeskNote(text: String, modifier: Modifier = Modifier, warn: Boolean = false) = Text(
    text = text,
    style = MaterialTheme.typography.bodyMedium,
    color = if (warn) BuraqThemeTokens.colors.accent else BuraqThemeTokens.colors.muted,
    textAlign = TextAlign.Center,
    modifier = modifier.padding(horizontal = 26.dp),
)

@Composable
fun DeskName(text: String) = Text(
    text = text,
    style = MaterialTheme.typography.headlineSmall,
    color = BuraqThemeTokens.colors.ink,
    textAlign = TextAlign.Center,
    maxLines = 2,
    overflow = TextOverflow.Ellipsis,
    modifier = Modifier.padding(horizontal = 26.dp).semantics { heading() },
)

/** Something went wrong, said where the thumb already is. */
@Composable
fun DeskProblem(message: String, hint: String?) {
    val colors = BuraqThemeTokens.colors
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(colors.errorBg, Corner)
            .padding(horizontal = 16.dp, vertical = 12.dp)
            .semantics { liveRegion = LiveRegionMode.Polite },
        verticalArrangement = Arrangement.spacedBy(3.dp),
    ) {
        Text(message, style = MaterialTheme.typography.titleSmall, color = colors.error)
        if (!hint.isNullOrBlank()) Text(hint, style = MaterialTheme.typography.bodyMedium, color = colors.error)
    }
}

/** A line to write on. */
@Composable
fun DeskField(
    value: String,
    onValue: (String) -> Unit,
    label: String,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    secret: Boolean = false,
    lines: Int = 1,
    keyboard: KeyboardOptions = KeyboardOptions.Default,
    onDone: () -> Unit = {},
    trailing: (@Composable () -> Unit)? = null,
) {
    val colors = BuraqThemeTokens.colors
    val touch = remember { MutableInteractionSource() }
    val focused by touch.collectIsFocusedAsState()
    val thick by animateFloatAsState(if (focused) 2.5f else 1.25f, tween(160), label = "line")
    BasicTextField(
        value = value,
        onValueChange = onValue,
        enabled = enabled,
        singleLine = lines == 1,
        maxLines = lines,
        interactionSource = touch,
        textStyle = MaterialTheme.typography.titleMedium.copy(fontSize = 18.sp, color = colors.ink),
        cursorBrush = SolidColor(colors.accent),
        visualTransformation = if (secret) PasswordVisualTransformation() else VisualTransformation.None,
        keyboardOptions = keyboard,
        keyboardActions = KeyboardActions(onAny = { onDone() }),
        modifier = modifier.fillMaxWidth().semantics { contentDescription = label },
        decorationBox = { field ->
            Row(
                modifier = Modifier
                    .heightIn(min = 50.dp)
                    .drawBehind {
                        val w = thick.dp.toPx()
                        drawLine(colors.ink, Offset(0f, size.height - w / 2), Offset(size.width, size.height - w / 2), w)
                    },
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Box(Modifier.weight(1f)) {
                    if (value.isEmpty()) {
                        Text(label, style = MaterialTheme.typography.titleMedium.copy(fontSize = 18.sp, fontWeight = FontWeight.Medium), color = colors.muted)
                    }
                    field()
                }
                trailing?.invoke()
            }
        },
    )
}

/** The paper folded in half, waiting to be opened. */
@Composable
fun CardPaper(
    title: String,
    about: String,
    touch: MutableInteractionSource,
    enabled: Boolean,
    onClick: () -> Unit,
    height: Dp = 238.dp,
) {
    val fold = LocalFoldColors.current
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .height(height)
            .background(fold.back)
            .clickable(touch, indication = null, enabled = enabled, role = Role.Button, onClick = onClick)
            .padding(horizontal = 24.dp, vertical = 22.dp),
        verticalArrangement = Arrangement.SpaceBetween,
    ) {
        Text(
            text = title,
            style = MaterialTheme.typography.displaySmall,
            color = fold.onBack,
        )
        Text(about, style = MaterialTheme.typography.bodyLarge.copy(fontSize = 16.sp), color = fold.onBack.copy(alpha = 0.85f))
    }
}

/** The open sheet. What is on it is always dark ink on pale paper. */
@Composable
fun SheetPaper(modifier: Modifier = Modifier, content: @Composable ColumnScope.() -> Unit) = PaperTheme {
    Column(
        modifier = modifier
            .fillMaxWidth()
            .background(BuraqThemeTokens.colors.page)
            .animateContentSize(spring(stiffness = 700f))
            .padding(horizontal = 20.dp, vertical = 18.dp),
        content = content,
    )
}

/** The outline of where an envelope would lie. */
@Composable
fun EmptyPlace(modifier: Modifier = Modifier, content: @Composable ColumnScope.() -> Unit) {
    val ink = LocalFoldColors.current.ink
    Column(
        modifier = modifier
            .fillMaxWidth()
            .drawBehind {
                drawRect(
                    ink,
                    alpha = 0.55f,
                    style = Stroke(1.5.dp.toPx(), pathEffect = PathEffect.dashPathEffect(floatArrayOf(5.dp.toPx(), 6.dp.toPx()))),
                )
            }
            .padding(20.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
        content = content,
    )
}

/** Room for an envelope that the canvas draws, which can also be pressed. */
@Composable
fun EnvelopePlace(onPress: (() -> Unit)? = null) = Box(
    Modifier
        .fillMaxWidth()
        .height(206.dp)
        .then(
            // The button below says the same thing to a screen reader.
            if (onPress != null) {
                Modifier.clickable(remember { MutableInteractionSource() }, indication = null, onClick = onPress).clearAndSetSemantics { }
            } else {
                Modifier
            },
        ),
)

enum class Route { LINK, NEARBY }

/** How the letter travels. Nearby sits beside the link as an equal, because it still works with no internet. */
@Composable
fun RouteChoice(value: Route, onChange: (Route) -> Unit, enabled: Boolean, linkOff: String?, modifier: Modifier = Modifier) {
    val colors = BuraqThemeTokens.colors
    val slide by animateFloatAsState(
        if (value == Route.LINK) 0f else 1f,
        tween(320, easing = CubicBezierEasing(0.65f, 0f, 0.2f, 1f)),
        label = "route",
    )
    Row(
        modifier = modifier
            .fillMaxWidth()
            .selectableGroup()
            .drawBehind {
                val thin = 1.dp.toPx()
                val thick = 3.dp.toPx()
                val y = size.height
                drawLine(colors.line, Offset(0f, y - thin / 2), Offset(size.width, y - thin / 2), thin)
                drawRect(colors.accent, Offset(slide * size.width / 2f, y - thick), Size(size.width / 2f, thick))
            },
    ) {
        for (route in Route.entries) {
            val on = value == route
            val can = enabled && !(route == Route.LINK && linkOff != null)
            Column(
                modifier = Modifier
                    .weight(1f)
                    .selectable(selected = on, enabled = can, role = Role.RadioButton) { onChange(route) }
                    .padding(top = 8.dp, bottom = 11.dp, start = if (route == Route.NEARBY) 10.dp else 0.dp),
                verticalArrangement = Arrangement.spacedBy(1.dp),
            ) {
                Text(
                    text = if (route == Route.LINK) "By link" else "Nearby",
                    style = MaterialTheme.typography.titleMedium,
                    color = if (on) colors.ink else colors.muted,
                )
                Text(
                    text = if (route == Route.LINK) linkOff ?: "Anyone, anywhere" else "Same Wi-Fi, no internet",
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.muted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}

/** One of the letter's terms: what it is, and what it is set to. */
@Composable
fun Term(label: String, value: String, onClick: () -> Unit, enabled: Boolean, modifier: Modifier = Modifier, icon: ImageVector? = null) {
    val colors = BuraqThemeTokens.colors
    Column(
        modifier = modifier
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .drawBehind {
                val y = size.height - 0.5.dp.toPx()
                drawLine(colors.ink, Offset(0f, y), Offset(size.width, y), 1.dp.toPx())
            }
            .padding(top = 10.dp, bottom = 9.dp),
        verticalArrangement = Arrangement.spacedBy(3.dp),
    ) {
        Text(label, style = MaterialTheme.typography.bodySmall, color = colors.muted)
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                text = value,
                style = MaterialTheme.typography.titleMedium,
                color = colors.ink,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            if (icon != null) Icon(icon, contentDescription = null, tint = colors.muted, modifier = Modifier.size(19.dp))
        }
    }
}

/** How a transfer is going, in words and numbers. The pieces crossing above it show the same thing. */
@Composable
fun Going(fraction: Float, title: String, label: String, detail: String?, done: Boolean = false) {
    val colors = BuraqThemeTokens.colors
    val percent = if (done) 100 else (fraction.coerceIn(0f, 1f) * 100f).toInt().coerceAtMost(99)
    Column(horizontalAlignment = Alignment.CenterHorizontally) {
        Text(
            text = buildAnnotatedString {
                withStyle(SpanStyle(fontSize = 44.sp, fontWeight = FontWeight.SemiBold, letterSpacing = (-0.05).em)) { append("$percent") }
                withStyle(SpanStyle(fontSize = 22.sp, fontWeight = FontWeight.SemiBold)) { append("%") }
                append("  $title")
            },
            style = MaterialTheme.typography.titleMedium.copy(lineHeight = 46.sp),
            color = colors.ink,
            maxLines = 1,
            modifier = Modifier.clearAndSetSemantics {
                contentDescription = "$label, $title"
                progressBarRangeInfo = ProgressBarRangeInfo(fraction.coerceIn(0f, 1f), 0f..1f)
            },
        )
        if (!detail.isNullOrBlank()) DeskNote(detail)
    }
}

/**
 * The same 24 pieces, landing on the receiver's sheet. Each arrives with one short drop; pieces the
 * sender has not uploaded yet are only outlined.
 */
@Composable
fun Landing(fraction: Float, edge: Float?, modifier: Modifier = Modifier) {
    val fold = LocalFoldColors.current
    val landed = piecesOf(fraction)
    val known = if (edge == null) PIECES else maxOf(landed, piecesOf(edge))
    val drop = remember { Animatable(landed.toFloat()) }
    LaunchedEffect(landed) {
        if (landed < drop.value) drop.snapTo(landed.toFloat())
        else drop.animateTo(landed.toFloat(), tween(320 + ((landed - drop.value) * 45).toInt()))
    }
    Canvas(modifier.fillMaxWidth().height(132.dp).clearAndSetSemantics { }) {
        val gap = 3.dp.toPx()
        val w = (size.width - gap * 5) / 6f
        val h = (size.height - gap * 3) / 4f
        for (i in 0 until PIECES) {
            val at = Offset(i % 6 * (w + gap), i / 6 * (h + gap))
            val e = settle((drop.value - i).coerceIn(0f, 1f))
            if (e < 1f) {
                drawRect(fold.back, at, Size(w, h), alpha = if (i < known) 0.2f else 0.07f)
            }
            if (e > 0f) {
                drawRect(fold.back, at - Offset(0f, (1f - e) * 26.dp.toPx()), Size(w, h), alpha = e)
            }
        }
    }
}

/** A link short enough to say out loud. The whole one, with its key, is what gets copied and shared. */
fun shortLink(url: String): String {
    val bare = url.substringAfter("://").substringBefore('#').substringBefore('?').trimEnd('/')
    val host = bare.substringBefore("/t/")
    val id = bare.substringAfter("/t/", "")
    if (id.isEmpty()) return bare
    return "$host/t/" + if (id.length > 12) id.take(6) + "…" + id.takeLast(4) else id
}

/** The link the letter left behind, underlined by the bird's own trail. */
@Composable
fun LinkPaper(url: String, onCopy: () -> Unit) {
    val fold = LocalFoldColors.current
    val short = shortLink(url)
    Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
        // Long addresses get a smaller size instead of a second line.
        val size = with(LocalDensity.current) { (25.sp.toPx() * (24f / short.length.coerceAtLeast(24))).toSp() }
        Text(
            text = short,
            style = MaterialTheme.typography.headlineSmall.copy(fontSize = size, letterSpacing = (-0.03).em),
            color = BuraqThemeTokens.colors.ink,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            textAlign = TextAlign.Center,
            modifier = Modifier
                .fillMaxWidth()
                .clickable(onClickLabel = "Copy link", onClick = onCopy)
                .drawBehind {
                    val thick = Director.UNDERLINE.dp.toPx()
                    drawRect(fold.line, Offset(0f, this.size.height - thick), Size(this.size.width, thick))
                }
                .padding(top = 12.dp, bottom = 15.dp),
        )
    }
}

/** Six words, set large enough to read across a table. */
@Composable
fun SixWords(code: String, onCopy: () -> Unit, modifier: Modifier = Modifier) {
    val colors = BuraqThemeTokens.colors
    val words = remember(code) { code.split('-', ' ').filter { it.isNotBlank() } }
    Column(
        modifier = modifier
            .fillMaxWidth()
            .clickable(onClickLabel = "Copy the six words", onClick = onCopy)
            .semantics(mergeDescendants = true) { contentDescription = words.joinToString(" ") }
            .padding(horizontal = 18.dp, vertical = 4.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        words.chunked(3).forEachIndexed { row, line ->
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                line.forEachIndexed { i, word -> Word(word, row * 3 + i, Modifier.weight(1f)) }
                repeat(3 - line.size) { Box(Modifier.weight(1f)) }
            }
        }
    }
}

@Composable
private fun Word(word: String, index: Int, modifier: Modifier) {
    val colors = BuraqThemeTokens.colors
    val shown = remember(word) { Animatable(0f) }
    LaunchedEffect(shown) { shown.animateTo(1f, tween(300, delayMillis = 60 * index)) }
    Text(
        text = word,
        style = MaterialTheme.typography.titleMedium.copy(fontSize = 18.sp, lineHeight = 24.sp),
        color = colors.ink,
        textAlign = TextAlign.Center,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
        modifier = modifier
            .graphicsLayer {
                alpha = shown.value
                translationY = (1f - shown.value) * 12.dp.toPx()
            }
            .background(colors.soft, RoundedCornerShape(8.dp))
            .padding(vertical = 11.dp, horizontal = 4.dp),
    )
}

/** What someone who needs to be careful wants to know first. */
@Composable
fun Assurances() {
    val colors = BuraqThemeTokens.colors
    Column(
        modifier = Modifier.fillMaxWidth().padding(horizontal = 18.dp),
        verticalArrangement = Arrangement.spacedBy(22.dp),
    ) {
        for ((title, about) in listOf(
            "No name needed" to "No account, email or phone number, to send or to receive.",
            "Works without internet" to "Nearby reaches any phone or computer on the same Wi-Fi or hotspot, with six words.",
            "Open to check" to "Files are locked on this phone before they leave it, by code anyone can read.",
        )) {
            Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
                Text(title, style = MaterialTheme.typography.titleLarge, color = colors.ink)
                Text(about, style = MaterialTheme.typography.bodyMedium, color = colors.muted)
            }
        }
    }
}

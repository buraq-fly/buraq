// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.ui.fold

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.automirrored.outlined.KeyboardArrowRight
import androidx.compose.material.icons.automirrored.outlined.OpenInNew
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CheckboxDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.RadioButton
import androidx.compose.material3.RadioButtonDefaults
import androidx.compose.material3.Snackbar
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.layer.CompositingStrategy
import androidx.compose.ui.graphics.layer.drawLayer
import androidx.compose.ui.graphics.rememberGraphicsLayer
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.em
import fly.buraq.android.ui.components.SmoothSpinner
import fly.buraq.android.ui.theme.BuraqThemeTokens

/*
 * How every screen that is not a letter is laid out: its name, then paper for the one thing that
 * matters most on it, then plain rows lying straight on the desk.
 */

private val Glide = CubicBezierEasing(0.65f, 0f, 0.2f, 1f)

/** A whole screen that scrolls. */
@Composable
fun DeskPage(
    title: String,
    modifier: Modifier = Modifier,
    note: String? = null,
    onBack: (() -> Unit)? = null,
    actions: @Composable RowScope.() -> Unit = {},
    content: @Composable ColumnScope.() -> Unit,
) = Column(modifier.fillMaxSize()) {
    // With a way back, the name stays in reach while the rest scrolls.
    if (onBack != null) DeskTitle(title, note, onBack, actions)
    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .navigationBarsPadding()
            .padding(bottom = 32.dp),
        verticalArrangement = Arrangement.spacedBy(34.dp),
    ) {
        if (onBack == null) DeskTitle(title, note, null, actions) else Spacer(Modifier.height(0.dp))
        content()
    }
}

/** The screen's name. Nothing else on the desk is this large. */
@Composable
fun DeskTitle(
    title: String,
    note: String? = null,
    onBack: (() -> Unit)? = null,
    actions: @Composable RowScope.() -> Unit = {},
) {
    val colors = BuraqThemeTokens.colors
    Row(
        modifier = Modifier
            .fillMaxWidth()
            // The tabs have the app's own header above them; a screen with a way back starts at the top.
            .then(if (onBack != null) Modifier.statusBarsPadding() else Modifier)
            .heightIn(min = 60.dp)
            .padding(start = if (onBack == null) 18.dp else 6.dp, end = 8.dp, top = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (onBack != null) {
            IconButton(onClick = onBack) {
                Icon(Icons.AutoMirrored.Outlined.ArrowBack, contentDescription = "Back", tint = colors.ink)
            }
        }
        Column(Modifier.weight(1f)) {
            Text(
                text = title,
                style = MaterialTheme.typography.headlineLarge,
                color = colors.ink,
                modifier = Modifier.semantics { heading() },
            )
            if (note != null) Text(note, style = MaterialTheme.typography.bodyMedium, color = colors.muted)
        }
        actions()
    }
}

/** Paper on the desk, unfolding once when its screen opens. */
@Composable
fun DeskSheet(modifier: Modifier = Modifier, delay: Int = 60, content: @Composable ColumnScope.() -> Unit) =
    SheetPaper(modifier.padding(horizontal = 18.dp).opening(delay), content)

private class Unfolding(val sheet: Letter, val lining: ImageBitmap)

/** The paper starts folded in half and opens, with everything already written inside. */
@Composable
fun Modifier.opening(delay: Int = 0): Modifier {
    val layer = rememberGraphicsLayer()
    val colours = LocalFoldColors.current
    val open = remember { Animatable(0f) }
    val held = remember { arrayOfNulls<Unfolding>(1) }
    LaunchedEffect(Unit) {
        open.animateTo(1f, tween(520, delay, Glide))
        held[0] = null
    }
    return drawWithContent {
        val e = open.value
        if (e >= 1f || size.width < 2f || size.height < 2f) return@drawWithContent drawContent()
        layer.compositingStrategy = CompositingStrategy.Offscreen
        layer.record { this@drawWithContent.drawContent() }
        val now = held[0]?.takeIf { it.sheet.w == size.width && it.sheet.h == size.height }
            ?: Unfolding(
                Letter(size.width, size.height),
                picture(size.width, size.height, this) { drawLining(size.width, size.height, colours) },
            ).also { held[0] = it }
        val prints = Prints(front = { drawLayer(layer) }, back = { drawImage(now.lining) })
        drawStep(now.sheet, now.sheet.half, 1f - e, prints, colours)
    }
}

/** Rows come to rest one after another, the first time their screen has any. */
@Composable
fun Modifier.landing(index: Int): Modifier {
    val shown = remember { Animatable(0f) }
    LaunchedEffect(Unit) { shown.animateTo(1f, tween(340, 45 * index.coerceIn(0, 8), CubicBezierEasing(0.2f, 0.8f, 0.3f, 1f))) }
    return graphicsLayer {
        alpha = shown.value
        translationY = (1f - shown.value) * 28.dp.toPx()
    }
}

/** A titled run of rows, straight on the desk. */
@Composable
fun DeskGroup(title: String, modifier: Modifier = Modifier, about: String? = null, content: @Composable ColumnScope.() -> Unit) {
    val colors = BuraqThemeTokens.colors
    Column(modifier.fillMaxWidth()) {
        Text(
            text = title,
            style = MaterialTheme.typography.titleLarge,
            color = colors.ink,
            modifier = Modifier.padding(horizontal = 18.dp).semantics { heading() },
        )
        if (about != null) {
            Text(
                text = about,
                style = MaterialTheme.typography.bodyMedium,
                color = colors.muted,
                modifier = Modifier.padding(start = 18.dp, end = 18.dp, top = 3.dp),
            )
        }
        Spacer(Modifier.height(4.dp))
        content()
    }
}

/** A thin rule under a row. */
@Composable
private fun Modifier.ruled(): Modifier {
    val line = BuraqThemeTokens.colors.line
    return drawBehind {
        val side = 18.dp.toPx()
        val y = size.height - 0.5.dp.toPx()
        drawLine(line, Offset(side, y), Offset(size.width - side, y), 1.dp.toPx())
    }
}

/** What a row says: what it is, and one line on why it matters. */
@Composable
fun RowScope.DeskWords(title: String, about: String?) {
    val colors = BuraqThemeTokens.colors
    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
        Text(title, style = MaterialTheme.typography.titleMedium, color = colors.ink)
        if (!about.isNullOrBlank()) Text(about, style = MaterialTheme.typography.bodyMedium, color = colors.muted)
    }
}

/** A row that holds something of its own at the end. */
@Composable
fun DeskLine(title: String, about: String? = null, modifier: Modifier = Modifier, end: @Composable RowScope.() -> Unit = {}) = Row(
    modifier = modifier
        .fillMaxWidth()
        .ruled()
        .heightIn(min = 60.dp)
        .padding(horizontal = 18.dp, vertical = 13.dp),
    horizontalArrangement = Arrangement.spacedBy(16.dp),
    verticalAlignment = Alignment.CenterVertically,
) {
    DeskWords(title, about)
    end()
}

/** A row that leads somewhere, [out] of the app or further into it. */
@Composable
fun DeskGo(title: String, about: String? = null, out: Boolean = false, onClick: () -> Unit) = DeskLine(
    title = title,
    about = about,
    modifier = Modifier.clickable(role = Role.Button, onClick = onClick),
) {
    Icon(
        imageVector = if (out) Icons.AutoMirrored.Outlined.OpenInNew else Icons.AutoMirrored.Outlined.KeyboardArrowRight,
        contentDescription = if (out) "Opens in your browser" else null,
        tint = BuraqThemeTokens.colors.muted,
        modifier = Modifier.size(if (out) 18.dp else 24.dp),
    )
}

/** A row that is on or off. The whole of it can be pressed. */
@Composable
fun DeskToggle(title: String, about: String?, checked: Boolean, onChange: (Boolean) -> Unit) {
    DeskLine(title, about, Modifier.toggleable(checked, role = Role.Switch, onValueChange = onChange)) { DeskSwitch(checked) }
}

@Composable
fun DeskSwitch(checked: Boolean, onChange: ((Boolean) -> Unit)? = null) {
    val colors = BuraqThemeTokens.colors
    Switch(
        checked = checked,
        onCheckedChange = onChange,
        colors = SwitchDefaults.colors(
            checkedTrackColor = colors.button,
            checkedThumbColor = colors.buttonInk,
            uncheckedTrackColor = colors.soft,
            uncheckedThumbColor = colors.ink,
            uncheckedBorderColor = colors.ink,
        ),
    )
}

/** One number and what it counts. The number is what people came for, so it is the larger. */
@Composable
fun DeskFact(value: String, label: String, modifier: Modifier = Modifier) {
    val colors = BuraqThemeTokens.colors
    Column(modifier) {
        Text(
            text = value,
            style = MaterialTheme.typography.titleLarge,
            color = colors.ink,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        Text(label, style = MaterialTheme.typography.bodyMedium, color = colors.muted)
    }
}

/** A few words to pick one of, with a line that slides under the one that is chosen. */
@Composable
fun <T> DeskChoose(options: List<T>, value: T, onChange: (T) -> Unit, modifier: Modifier = Modifier, about: (T) -> String? = { null }, label: (T) -> String) {
    val colors = BuraqThemeTokens.colors
    val slide by animateFloatAsState(options.indexOf(value).coerceAtLeast(0).toFloat(), tween(300, easing = Glide), label = "choose")
    Row(
        modifier = modifier
            .fillMaxWidth()
            .selectableGroup()
            .drawBehind {
                val thin = 1.dp.toPx()
                val thick = 3.dp.toPx()
                val each = size.width / options.size
                drawLine(colors.line, Offset(0f, size.height - thin / 2), Offset(size.width, size.height - thin / 2), thin)
                drawRect(colors.accent, Offset(slide * each, size.height - thick), Size(each, thick))
            },
    ) {
        for (option in options) {
            val on = option == value
            Column(
                modifier = Modifier
                    .weight(1f)
                    .selectable(selected = on, role = Role.RadioButton) { onChange(option) }
                    .heightIn(min = 48.dp)
                    .padding(top = 10.dp, bottom = 12.dp),
            ) {
                Text(label(option), style = MaterialTheme.typography.titleMedium, color = if (on) colors.ink else colors.muted, maxLines = 1)
                about(option)?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = colors.muted, maxLines = 1) }
            }
        }
    }
}

/** One of several, a line each, for choices that need explaining. */
@Composable
fun DeskPick(title: String, about: String?, on: Boolean, onPick: () -> Unit) {
    val colors = BuraqThemeTokens.colors
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .selectable(selected = on, role = Role.RadioButton, onClick = onPick)
            .heightIn(min = 52.dp)
            .padding(vertical = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(14.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        RadioButton(
            selected = on,
            onClick = null,
            colors = RadioButtonDefaults.colors(selectedColor = colors.accent, unselectedColor = colors.muted),
        )
        DeskWords(title, about)
    }
}

/** What comes up from the bottom of the screen for one thing on it. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun DeskDrawer(title: String, onDismiss: () -> Unit, about: String? = null, content: @Composable ColumnScope.() -> Unit) {
    val colors = BuraqThemeTokens.colors
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = colors.surface,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .imePadding()
                .verticalScroll(rememberScrollState())
                .padding(start = 20.dp, end = 20.dp, bottom = 20.dp),
        ) {
            Text(
                text = title,
                style = MaterialTheme.typography.headlineSmall,
                color = colors.ink,
                maxLines = 3,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.semantics { heading() },
            )
            if (!about.isNullOrBlank()) {
                Text(about, style = MaterialTheme.typography.bodyMedium, color = colors.muted, modifier = Modifier.padding(top = 4.dp))
            }
            Spacer(Modifier.height(20.dp))
            content()
        }
    }
}

/** Asks once before something that cannot be undone. */
@Composable
fun DeskAsk(title: String, text: String, confirm: String, onConfirm: () -> Unit, onClose: () -> Unit, danger: Boolean = true, keep: String = "Cancel") {
    val colors = BuraqThemeTokens.colors
    AlertDialog(
        onDismissRequest = onClose,
        title = { Text(title, style = MaterialTheme.typography.headlineSmall, color = colors.ink) },
        text = { Text(text, style = MaterialTheme.typography.bodyLarge, color = colors.muted) },
        confirmButton = {
            DeskLink(confirm, onClick = {
                onClose()
                onConfirm()
            }, danger = danger)
        },
        dismissButton = { DeskLink(keep, onClose, Modifier.padding(end = 14.dp)) },
    )
}

/** Something is on its way. */
@Composable
fun DeskWait(text: String, modifier: Modifier = Modifier) = Row(
    modifier = modifier.fillMaxWidth().padding(horizontal = 18.dp, vertical = 24.dp),
    horizontalArrangement = Arrangement.spacedBy(14.dp),
    verticalAlignment = Alignment.CenterVertically,
) {
    SmoothSpinner(size = 22.dp, color = BuraqThemeTokens.colors.accent)
    Text(text, style = MaterialTheme.typography.titleMedium, color = BuraqThemeTokens.colors.ink)
}

/** How much of something is used or left: the same line that the bird leaves under a link. */
@Composable
fun DeskMeter(fraction: Float, modifier: Modifier = Modifier) {
    val fold = LocalFoldColors.current
    val rest = BuraqThemeTokens.colors.line
    val shown by animateFloatAsState(fraction.coerceIn(0f, 1f), tween(700, easing = Glide), label = "meter")
    Box(
        modifier.fillMaxWidth().height(5.dp).drawBehind {
            drawRect(rest, Offset(0f, size.height - 1.dp.toPx()), Size(size.width, 1.dp.toPx()))
            drawRect(fold.line, size = Size(size.width * shown, size.height))
        },
    )
}

/** Ready-made answers, three to a row. */
@Composable
fun <T> DeskTiles(options: List<T>, value: T?, onPick: (T) -> Unit, label: (T) -> String) {
    val colors = BuraqThemeTokens.colors
    Column(Modifier.selectableGroup(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        for (line in options.chunked(3)) {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                for (option in line) {
                    val on = option == value
                    Box(
                        modifier = Modifier
                            .weight(1f)
                            .height(50.dp)
                            .clip(Tile)
                            .background(if (on) colors.button else colors.soft)
                            .selectable(selected = on, role = Role.RadioButton) { onPick(option) },
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            text = label(option),
                            style = MaterialTheme.typography.titleMedium,
                            color = if (on) colors.buttonInk else colors.ink,
                            maxLines = 1,
                        )
                    }
                }
                repeat(3 - line.size) { Spacer(Modifier.weight(1f)) }
            }
        }
    }
}

private val Tile = RoundedCornerShape(10.dp)

/** A box to tick, with the whole line to press. */
@Composable
fun DeskCheck(title: String, about: String?, checked: Boolean, onChange: (Boolean) -> Unit) {
    val colors = BuraqThemeTokens.colors
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .toggleable(checked, role = Role.Checkbox, onValueChange = onChange)
            .heightIn(min = 52.dp)
            .padding(vertical = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(14.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Checkbox(
            checked = checked,
            onCheckedChange = null,
            colors = CheckboxDefaults.colors(
                checkedColor = colors.button,
                checkmarkColor = colors.buttonInk,
                uncheckedColor = colors.ink,
            ),
        )
        DeskWords(title, about)
    }
}

/** A code that has to be typed into the browser tab that just opened. */
@Composable
fun DeskCode(title: String, code: String, onOpen: () -> Unit, onClose: () -> Unit) {
    val colors = BuraqThemeTokens.colors
    AlertDialog(
        onDismissRequest = onClose,
        title = { Text(title, style = MaterialTheme.typography.headlineSmall, color = colors.ink) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(14.dp)) {
                Text("Type this into the browser tab that just opened.", style = MaterialTheme.typography.bodyLarge, color = colors.muted)
                Text(code, style = MaterialTheme.typography.displaySmall.copy(letterSpacing = 0.06.em), color = colors.ink)
            }
        },
        confirmButton = { DeskLink("Open the tab again", onOpen) },
        dismissButton = { DeskLink("Cancel", onClose, Modifier.padding(end = 14.dp)) },
    )
}

/** The short line at the bottom that says something just happened. */
@Composable
fun DeskMessages(state: SnackbarHostState, modifier: Modifier = Modifier) {
    val colors = BuraqThemeTokens.colors
    SnackbarHost(state, modifier) { data ->
        Snackbar(data, shape = RoundedCornerShape(6.dp), containerColor = colors.ink, contentColor = colors.page)
    }
}

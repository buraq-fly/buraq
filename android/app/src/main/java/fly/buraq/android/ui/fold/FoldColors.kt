// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.ui.fold

import androidx.compose.runtime.Immutable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color

/** The colours of the paper: its face, its back, and the wax that closes it. */
@Immutable
data class FoldColors(
    val front: Color,
    val back: Color,
    val onBack: Color,
    val weave: Color,
    val crease: Color,
    val seal: Color,
    val mark: Color,
    val ink: Color,
    val line: Color,
)

val LightFold = FoldColors(
    front = Color(0xFFFFFAF2),
    back = Color(0xFF4B2947),
    onBack = Color(0xFFFFF1E0),
    weave = Color(0xFF5D3657),
    crease = Color(0x6BFFD6BE),
    seal = Color(0xFFDC5F14),
    mark = Color(0xFFFFF1E0),
    ink = Color(0xFF33203A),
    line = Color(0xFFDC5F14),
)

val DarkFold = FoldColors(
    front = Color(0xFFF8EBDC),
    back = Color(0xFFE09A55),
    onBack = Color(0xFF2B1830),
    weave = Color(0xFFEEB072),
    crease = Color(0x8C461C28),
    seal = Color(0xFF5A2F57),
    mark = Color(0xFFFFE2C2),
    ink = Color(0xFFF8EBE0),
    line = Color(0xFFE09A55),
)

val LocalFoldColors = staticCompositionLocalOf { LightFold }

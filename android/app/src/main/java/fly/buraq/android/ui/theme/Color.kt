// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.ui.theme

import androidx.compose.runtime.Immutable
import androidx.compose.ui.graphics.Color

@Immutable
data class BuraqColors(
    val isDark: Boolean,
    val page: Color,
    val surface: Color,
    val surfaceElevated: Color,
    val ink: Color,
    val brand: Color,
    val muted: Color,
    val subtle: Color,
    val line: Color,
    val soft: Color,
    val zone: Color,
    val lit: Color,
    val litStrong: Color,
    val parcel: Color,
    val accent: Color,
    val warm: Color,
    val button: Color,
    val buttonInk: Color,
    val error: Color,
    val errorBg: Color,
    val success: Color,
    val successBg: Color,
    val lanternGlow: Color,
    val lanternCapsuleTop: Color,
    val lanternCapsuleBottom: Color,
)

/** The desk everything happens on: one flat colour with paper lying on it. */
val BuraqLightColors = BuraqColors(
    isDark = false,
    page = Color(0xFFF0B67C),
    surface = Color(0xFFFFF1E0),
    surfaceElevated = Color(0xFFFFE8CF),
    ink = Color(0xFF33203A),
    brand = Color(0xFF33203A),
    muted = Color(0xFF5D3A48),
    subtle = Color(0xFF67424D),
    line = Color(0x3D33203A),
    soft = Color(0x1733203A),
    zone = Color(0x1233203A),
    lit = Color(0x2EDC5F14),
    litStrong = Color(0x4DF0963C),
    parcel = Color(0xFFA8744A),
    accent = Color(0xFF7C2F0E),
    warm = Color(0xFFF0C79B),
    button = Color(0xFF33203A),
    buttonInk = Color(0xFFFFF3E6),
    error = Color(0xFF7D1A17),
    errorBg = Color(0x1F7D1A17),
    success = Color(0xFF1F4F33),
    successBg = Color(0xFFE8F4EC),
    lanternGlow = Color(0x8CF7A24D),
    lanternCapsuleTop = Color(0xFFF08A2C),
    lanternCapsuleBottom = Color(0xFFD4620A),
)

val BuraqDarkColors = BuraqColors(
    isDark = true,
    page = Color(0xFF1F1826),
    surface = Color(0xFF2C2334),
    surfaceElevated = Color(0xFF372C40),
    ink = Color(0xFFF8EBE0),
    brand = Color(0xFFF8EBE0),
    muted = Color(0xFFC3B1C0),
    subtle = Color(0xFFB3A0B1),
    line = Color(0x33F8EBE0),
    soft = Color(0x17F8EBE0),
    zone = Color(0x0FF8EBE0),
    lit = Color(0x26F08A2C),
    litStrong = Color(0x42F08A2C),
    parcel = Color(0xFFD9A87C),
    accent = Color(0xFFFFB46C),
    warm = Color(0xFFB2866D),
    button = Color(0xFFF3C48C),
    buttonInk = Color(0xFF33203A),
    error = Color(0xFFFFB9A8),
    errorBg = Color(0x21FF9682),
    success = Color(0xFF9EDBB4),
    successBg = Color(0xFF23382C),
    lanternGlow = Color(0x73F08A2C),
    lanternCapsuleTop = Color(0xFFF5A352),
    lanternCapsuleBottom = Color(0xFFDB6E0B),
)

/** What is written on the paper. It is the same dark ink in both themes, since the paper stays pale. */
val PaperColors = BuraqLightColors.copy(
    page = Color(0xFFFFFAF2),
    surface = Color(0xFFFFFAF2),
    muted = Color(0xFF6A5463),
    subtle = Color(0xFF765F6C),
    accent = Color(0xFFA8440F),
)

val PaperNightColors = PaperColors.copy(page = Color(0xFFF8EBDC), surface = Color(0xFFF8EBDC))

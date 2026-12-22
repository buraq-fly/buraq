// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.ui.theme

import androidx.compose.material3.Typography
import androidx.compose.ui.text.ExperimentalTextApi
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.Font
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontVariation
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.em
import androidx.compose.ui.unit.sp
import fly.buraq.android.R

@OptIn(ExperimentalTextApi::class)
val RethinkSans = FontFamily(
    Font(
        resId = R.font.rethink_sans,
        weight = FontWeight.Normal,
        variationSettings = FontVariation.Settings(FontVariation.weight(400)),
    ),
    Font(
        resId = R.font.rethink_sans,
        weight = FontWeight.Medium,
        variationSettings = FontVariation.Settings(FontVariation.weight(500)),
    ),
    Font(
        resId = R.font.rethink_sans,
        weight = FontWeight.SemiBold,
        variationSettings = FontVariation.Settings(FontVariation.weight(600)),
    ),
    Font(
        resId = R.font.rethink_sans,
        weight = FontWeight.Bold,
        variationSettings = FontVariation.Settings(FontVariation.weight(700)),
    ),
)

val Baskervville = FontFamily(
    Font(resId = R.font.baskervville_regular, weight = FontWeight.Normal, style = FontStyle.Normal),
    Font(resId = R.font.baskervville_italic, weight = FontWeight.Normal, style = FontStyle.Italic),
)

private fun sans(size: Float, line: Float, weight: FontWeight, tracking: Float = 0f) = TextStyle(
    fontFamily = RethinkSans,
    fontWeight = weight,
    fontSize = size.sp,
    lineHeight = line.sp,
    letterSpacing = tracking.em,
)

/*
 * One scale for the whole app. Neighbouring steps differ enough in size to be told apart without
 * help from weight or colour, so a heading always reads as one:
 *   40 what this screen is for, 30 the screen's name, 25 the thing itself, 20 a heading or statement,
 *   17 a value or a row, 14 what explains any of them, 12.5 a label.
 * Large type is set tighter. Baskervville is only for the name Buraq.
 */
val BuraqTypography = Typography(
    displaySmall = sans(40f, 43f, FontWeight.SemiBold, -0.045f),
    headlineLarge = sans(30f, 35f, FontWeight.SemiBold, -0.035f),
    headlineMedium = TextStyle(
        fontFamily = Baskervville,
        fontWeight = FontWeight.Normal,
        fontSize = 24.sp,
        lineHeight = 30.sp,
    ),
    headlineSmall = sans(25f, 30f, FontWeight.SemiBold, -0.03f),
    titleLarge = sans(20f, 26f, FontWeight.SemiBold, -0.02f),
    titleMedium = sans(17f, 23f, FontWeight.SemiBold, -0.01f),
    titleSmall = sans(15f, 20f, FontWeight.SemiBold),
    bodyLarge = sans(16f, 23f, FontWeight.Normal),
    bodyMedium = sans(14f, 20f, FontWeight.Normal),
    bodySmall = sans(12.5f, 17f, FontWeight.Normal),
    labelLarge = sans(15f, 20f, FontWeight.SemiBold),
    labelMedium = sans(13f, 17f, FontWeight.SemiBold),
    labelSmall = sans(12f, 15f, FontWeight.SemiBold),
)

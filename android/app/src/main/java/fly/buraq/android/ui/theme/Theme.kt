// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.ui.theme

import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.staticCompositionLocalOf
import fly.buraq.android.core.ThemeMode

val LocalBuraqColors = staticCompositionLocalOf { BuraqLightColors }

object BuraqThemeTokens {
    val colors: BuraqColors
        @Composable
        @ReadOnlyComposable
        get() = LocalBuraqColors.current
}

@Composable
fun BuraqTheme(
    themeMode: ThemeMode = ThemeMode.SYSTEM,
    content: @Composable () -> Unit,
) {
    val dark = when (themeMode) {
        ThemeMode.SYSTEM -> isSystemInDarkTheme()
        ThemeMode.LIGHT -> false
        ThemeMode.DARK -> true
    }
    val target = if (dark) BuraqDarkColors else BuraqLightColors
    val spec = tween<androidx.compose.ui.graphics.Color>(durationMillis = 240)
    val page by animateColorAsState(target.page, spec, label = "theme-page")
    val surface by animateColorAsState(target.surface, spec, label = "theme-surface")
    val surfaceElevated by animateColorAsState(target.surfaceElevated, spec, label = "theme-elevated")
    val ink by animateColorAsState(target.ink, spec, label = "theme-ink")
    val brand by animateColorAsState(target.brand, spec, label = "theme-brand")
    val muted by animateColorAsState(target.muted, spec, label = "theme-muted")
    val line by animateColorAsState(target.line, spec, label = "theme-line")
    val soft by animateColorAsState(target.soft, spec, label = "theme-soft")
    val zone by animateColorAsState(target.zone, spec, label = "theme-zone")
    val accent by animateColorAsState(target.accent, spec, label = "theme-accent")
    val button by animateColorAsState(target.button, spec, label = "theme-button")
    val buttonInk by animateColorAsState(target.buttonInk, spec, label = "theme-buttonInk")
    val colors = target.copy(
        page = page,
        surface = surface,
        surfaceElevated = surfaceElevated,
        ink = ink,
        brand = brand,
        muted = muted,
        line = line,
        soft = soft,
        zone = zone,
        accent = accent,
        button = button,
        buttonInk = buttonInk,
    )
    val m3 = if (dark) {
        darkColorScheme(
            primary = colors.button,
            onPrimary = colors.buttonInk,
            secondary = colors.accent,
            onSecondary = colors.buttonInk,
            secondaryContainer = colors.lit,
            onSecondaryContainer = colors.accent,
            background = colors.page,
            onBackground = colors.ink,
            surface = colors.surface,
            onSurface = colors.ink,
            surfaceVariant = colors.soft,
            onSurfaceVariant = colors.muted,
            outline = colors.line,
            outlineVariant = colors.line,
            error = colors.error,
            errorContainer = colors.errorBg,
            onErrorContainer = colors.error,
        )
    } else {
        lightColorScheme(
            primary = colors.button,
            onPrimary = colors.buttonInk,
            secondary = colors.accent,
            onSecondary = colors.buttonInk,
            secondaryContainer = colors.lit,
            onSecondaryContainer = colors.accent,
            background = colors.page,
            onBackground = colors.ink,
            surface = colors.surface,
            onSurface = colors.ink,
            surfaceVariant = colors.soft,
            onSurfaceVariant = colors.muted,
            outline = colors.line,
            outlineVariant = colors.line,
            error = colors.error,
            errorContainer = colors.errorBg,
            onErrorContainer = colors.error,
        )
    }

    CompositionLocalProvider(LocalBuraqColors provides colors) {
        MaterialTheme(
            colorScheme = m3,
            typography = BuraqTypography,
            content = content,
        )
    }
}

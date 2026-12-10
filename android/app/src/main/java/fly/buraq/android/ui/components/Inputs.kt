// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.ui.components

import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Visibility
import androidx.compose.material.icons.outlined.VisibilityOff
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import fly.buraq.android.ui.theme.BuraqThemeTokens

/** Keyboard for @handles: no autocorrect or capitals, so what is typed is what is sent. */
val HandleKeyboard = KeyboardOptions(
    capitalization = KeyboardCapitalization.None,
    autoCorrectEnabled = false,
    keyboardType = KeyboardType.Ascii,
)

/** Keyboard for pasted links and Nearby codes. */
val LinkKeyboard = KeyboardOptions(
    capitalization = KeyboardCapitalization.None,
    autoCorrectEnabled = false,
    keyboardType = KeyboardType.Uri,
)

/** Eye button that shows or hides a passphrase field. */
@Composable
fun PassphraseVisibilityToggle(visible: Boolean, onChange: (Boolean) -> Unit) {
    IconButton(onClick = { onChange(!visible) }) {
        Icon(
            imageVector = if (visible) Icons.Outlined.VisibilityOff else Icons.Outlined.Visibility,
            contentDescription = if (visible) "Hide passphrase" else "Show passphrase",
            tint = BuraqThemeTokens.colors.muted,
        )
    }
}

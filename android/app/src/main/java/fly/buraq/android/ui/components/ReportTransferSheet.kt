// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.ui.components

import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import fly.buraq.android.ui.fold.DeskButton
import fly.buraq.android.ui.fold.DeskCheck
import fly.buraq.android.ui.fold.DeskDrawer
import fly.buraq.android.ui.fold.DeskField
import fly.buraq.android.ui.fold.DeskTiles

/**
 * Native abuse report sheet matching Buraq's privacy contract: both key and passphrase checkboxes
 * start unticked, and included keys are wiped on review or link expiry.
 */
@Composable
fun ReportTransferSheet(
    unlockedWithPassphrase: Boolean,
    onSubmit: (reason: String, note: String, includeKey: Boolean, includePassphrase: Boolean) -> Unit,
    onDismiss: () -> Unit,
) {
    var reason by remember { mutableStateOf("abuse") }
    var note by remember { mutableStateOf("") }
    var includeKey by remember { mutableStateOf(false) }
    var includePassphrase by remember { mutableStateOf(false) }

    val reasons = listOf(
        "abuse" to "Abuse",
        "malware" to "Malware",
        "copyright" to "Copyright",
        "other" to "Other",
    )

    DeskDrawer(
        title = "Report this transfer",
        about = "Buraq cannot read what is inside unless you include the key below. It is wiped after the review, or when the link ends.",
        onDismiss = onDismiss,
    ) {
        DeskTiles(reasons, reasons.first { it.first == reason }, { reason = it.first }) { it.second }
        DeskField(
            value = note,
            onValue = { if (it.length <= 1000) note = it },
            label = "What is wrong with it? (optional)",
            modifier = Modifier.padding(top = 14.dp, bottom = 10.dp),
            lines = 4,
        )
        DeskCheck("Include the key", "Lets us open these files to review them.", includeKey) {
            includeKey = it
            if (!it) includePassphrase = false
        }
        if (includeKey && unlockedWithPassphrase) {
            DeskCheck("Include the passphrase", "The one you used to open it.", includePassphrase) { includePassphrase = it }
        }
        DeskButton(
            text = "Send report",
            onClick = { onSubmit(reason, note.trim(), includeKey, includePassphrase) },
            modifier = Modifier.fillMaxWidth().padding(top = 18.dp),
        )
    }
}

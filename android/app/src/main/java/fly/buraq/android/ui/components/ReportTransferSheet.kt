// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.ui.components

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import fly.buraq.android.ui.theme.BuraqThemeTokens

/**
 * Native abuse report sheet matching Buraq's privacy contract: both key and passphrase checkboxes
 * start unticked, and included keys are wiped on review or link expiry.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ReportTransferSheet(
    unlockedWithPassphrase: Boolean,
    onSubmit: (reason: String, note: String, includeKey: Boolean, includePassphrase: Boolean) -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = BuraqThemeTokens.colors
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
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

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = sheetState,
        containerColor = colors.surface,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .imePadding()
                .padding(horizontal = 20.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text(
                text = "Report this transfer",
                style = MaterialTheme.typography.titleLarge,
                color = colors.ink,
            )
            Text(
                text = "Buraq cannot read encrypted transfers unless you choose to include the key below. Any included key is wiped after review or when the link ends.",
                style = MaterialTheme.typography.bodySmall,
                color = colors.muted,
            )

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                reasons.forEach { (id, label) ->
                    FilterChip(
                        selected = reason == id,
                        onClick = { reason = id },
                        label = { Text(label) },
                    )
                }
            }

            OutlinedTextField(
                value = note,
                onValueChange = { if (it.length <= 1000) note = it },
                label = { Text("Details (optional)") },
                modifier = Modifier.fillMaxWidth(),
                minLines = 2,
                maxLines = 4,
                shape = RoundedCornerShape(14.dp),
            )

            Row(
                verticalAlignment = Alignment.CenterVertically,
                modifier = Modifier.fillMaxWidth(),
            ) {
                Checkbox(
                    checked = includeKey,
                    onCheckedChange = {
                        includeKey = it
                        if (!it) includePassphrase = false
                    },
                )
                Text(
                    text = "Include the link's decryption key for review",
                    style = MaterialTheme.typography.bodyMedium,
                    color = colors.ink,
                )
            }

            if (includeKey && unlockedWithPassphrase) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Checkbox(
                        checked = includePassphrase,
                        onCheckedChange = { includePassphrase = it },
                    )
                    Text(
                        text = "Also include the passphrase I used to open it",
                        style = MaterialTheme.typography.bodyMedium,
                        color = colors.ink,
                    )
                }
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.End,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                TextButton(onClick = onDismiss) { Text("Cancel") }
                Button(
                    onClick = { onSubmit(reason, note.trim(), includeKey, includePassphrase) },
                    shape = RoundedCornerShape(14.dp),
                    colors = ButtonDefaults.buttonColors(
                        containerColor = colors.error,
                        contentColor = colors.surface,
                    ),
                ) {
                    Text("Send report")
                }
            }
            Spacer(Modifier.height(6.dp))
        }
    }
}

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.platform

import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Context
import android.os.Build
import android.os.PersistableBundle

internal fun copyCredential(context: Context, label: String, value: String) {
    val clip = ClipData.newPlainText(label, value)
    val sensitive = if (Build.VERSION.SDK_INT >= 33) {
        ClipDescription.EXTRA_IS_SENSITIVE
    } else {
        "android.content.extra.IS_SENSITIVE"
    }
    clip.description.extras = PersistableBundle().apply { putBoolean(sensitive, true) }
    context.getSystemService(ClipboardManager::class.java)?.setPrimaryClip(clip)
}

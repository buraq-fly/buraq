// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.platform

import android.webkit.MimeTypeMap

/**
 * The type a received file is saved and opened as. It comes from the name people see, never from
 * the type the sender declared: otherwise a file shown as "photo.jpg" could open as an app install.
 */
object ReceivedFileType {
    const val UNKNOWN = "application/octet-stream"
    private const val APK = "application/vnd.android.package-archive"

    fun of(
        displayName: String,
        typeOf: (String) -> String? = { MimeTypeMap.getSingleton().getMimeTypeFromExtension(it) },
    ): String {
        val extension = displayName.substringAfterLast('.', "").lowercase()
        if (extension.isEmpty()) return UNKNOWN
        return typeOf(extension)?.takeIf { it.isNotBlank() } ?: UNKNOWN
    }

    /**
     * Buraq may install apps only so it can update itself. Opening a received app from here would
     * lend it that permission, so those are opened from the phone's own Downloads instead.
     */
    fun opensHere(mimeType: String): Boolean = !mimeType.equals(APK, ignoreCase = true)
}

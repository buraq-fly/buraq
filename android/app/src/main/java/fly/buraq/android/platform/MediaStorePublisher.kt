// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.platform

import android.content.ContentValues
import android.content.Context
import android.net.Uri
import android.os.Environment
import android.provider.MediaStore
import java.io.File

data class PublishedDownload(
    val uri: Uri,
    val displayName: String,
    val mimeType: String,
)

/**
 * Publishes an AEAD-verified staged file into MediaStore.Downloads using IS_PENDING so partially
 * written files never appear in the user's Downloads folder. Requires no storage permissions on API 29+.
 */
object MediaStorePublisher {
    fun publish(
        context: Context,
        stagedFile: File,
        displayName: String,
        mimeType: String,
    ): PublishedDownload {
        val resolver = context.contentResolver
        val safeMime = mimeType.ifBlank { "application/octet-stream" }
        val values = ContentValues().apply {
            put(MediaStore.Downloads.DISPLAY_NAME, displayName)
            put(MediaStore.Downloads.MIME_TYPE, safeMime)
            put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
            put(MediaStore.Downloads.IS_PENDING, 1)
        }
        val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
            ?: error("Could not create entry in Downloads")
        try {
            resolver.openOutputStream(uri)?.use { out ->
                stagedFile.inputStream().use { input ->
                    input.copyTo(out, bufferSize = 256 * 1024)
                }
            } ?: error("Could not open Downloads output stream")

            val done = ContentValues().apply {
                put(MediaStore.Downloads.IS_PENDING, 0)
            }
            resolver.update(uri, done, null, null)
            stagedFile.delete()
            return PublishedDownload(uri = uri, displayName = displayName, mimeType = safeMime)
        } catch (e: Exception) {
            runCatching { resolver.delete(uri, null, null) }
            throw e
        }
    }
}

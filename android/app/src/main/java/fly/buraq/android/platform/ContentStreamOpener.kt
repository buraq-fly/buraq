// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.platform

import android.content.ContentResolver
import android.content.Context
import android.net.Uri
import android.provider.OpenableColumns
import uniffi.buraq_mobile.ByteReader
import uniffi.buraq_mobile.ContentDescriptor
import uniffi.buraq_mobile.ContentOpener
import uniffi.buraq_mobile.MobileException
import java.io.InputStream
import java.util.concurrent.ConcurrentHashMap

data class PickedUri(
    val id: String,
    val uri: Uri,
    val name: String,
    val size: Long,
    val mimeType: String?,
)

/**
 * Streams Android content:// URIs straight into Rust in 256 KiB - 1 MiB chunks without copying
 * source files into app storage.
 */
class ContentStreamOpener(private val context: Context) : ContentOpener {
    private val uris = ConcurrentHashMap<String, Uri>()

    fun inspect(list: List<Uri>): List<PickedUri> {
        val cr = context.contentResolver
        val out = mutableListOf<PickedUri>()
        list.forEachIndexed { idx, uri ->
            val meta = queryMeta(cr, uri, idx)
            val id = uri.toString()
            uris[id] = uri
            out += PickedUri(
                id = id,
                uri = uri,
                name = meta.name,
                size = meta.size,
                mimeType = meta.mime,
            )
        }
        return out
    }

    fun toDescriptors(items: List<PickedUri>): List<ContentDescriptor> =
        items.map {
            ContentDescriptor(
                id = it.id,
                name = it.name,
                size = it.size.coerceAtLeast(0L).toULong(),
                mimeType = it.mimeType,
            )
        }

    override fun openReader(id: String): ByteReader {
        val uri = uris[id] ?: Uri.parse(id)
        val stream = try {
            context.contentResolver.openInputStream(uri)
                ?: throw MobileException.Problem(
                    detail = "Could not open the selected file.",
                    hint = "Pick the file again and retry.",
                    cancelled = false,
                    passphrase = false,
                    missing = false,
                    outdated = false,
                )
        } catch (e: MobileException) {
            throw e
        } catch (e: Exception) {
            throw MobileException.Problem(
                detail = "Could not open the selected file: ${e.message ?: "permission expired"}.",
                hint = "Pick the file again and retry.",
                cancelled = false,
                passphrase = false,
                missing = false,
                outdated = false,
            )
        }
        return StreamByteReader(stream)
    }

    private data class Meta(val name: String, val size: Long, val mime: String?)

    private fun queryMeta(cr: ContentResolver, uri: Uri, index: Int): Meta {
        var name: String? = null
        var size: Long = -1L
        runCatching {
            cr.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)
                ?.use { cursor ->
                    if (cursor.moveToFirst()) {
                        val nameIdx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                        if (nameIdx >= 0 && !cursor.isNull(nameIdx)) {
                            name = cursor.getString(nameIdx)
                        }
                        val sizeIdx = cursor.getColumnIndex(OpenableColumns.SIZE)
                        if (sizeIdx >= 0 && !cursor.isNull(sizeIdx)) {
                            size = cursor.getLong(sizeIdx)
                        }
                    }
                }
        }
        if (size < 0L) {
            runCatching {
                cr.openAssetFileDescriptor(uri, "r")?.use { afd ->
                    if (afd.length >= 0L) size = afd.length
                }
            }
        }
        if (size < 0L) {
            // Virtual/streamed content without declared length: measure once.
            runCatching {
                cr.openInputStream(uri)?.use { input ->
                    val buf = ByteArray(64 * 1024)
                    var total = 0L
                    while (true) {
                        val n = input.read(buf)
                        if (n <= 0) break
                        total += n
                    }
                    size = total
                }
            }
        }
        val mime = runCatching { cr.getType(uri) }.getOrNull()
        val fallbackName = uri.lastPathSegment?.substringAfterLast('/')?.takeIf { it.isNotBlank() }
            ?: "file_${index + 1}"
        return Meta(
            name = name?.takeIf { it.isNotBlank() } ?: fallbackName,
            size = size.coerceAtLeast(0L),
            mime = mime,
        )
    }

    private class StreamByteReader(private val input: InputStream) : ByteReader {
        @Volatile
        private var closed = false

        override fun readChunk(maxBytes: UInt): ByteArray {
            if (closed) return ByteArray(0)
            val cap = maxBytes.toInt().coerceIn(4096, 1024 * 1024)
            val buf = ByteArray(cap)
            val n = try {
                input.read(buf)
            } catch (e: Exception) {
                throw MobileException.Problem(
                    detail = "Reading the file failed: ${e.message ?: "I/O error"}.",
                    hint = null,
                    cancelled = false,
                    passphrase = false,
                    missing = false,
                    outdated = false,
                )
            }
            if (n <= 0) return ByteArray(0)
            return if (n == cap) buf else buf.copyOf(n)
        }

        override fun closeReader() {
            if (!closed) {
                closed = true
                runCatching { input.close() }
            }
        }
    }
}

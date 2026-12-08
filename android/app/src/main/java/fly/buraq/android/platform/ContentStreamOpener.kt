// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.platform

import android.content.ContentResolver
import android.content.Context
import android.net.Uri
import android.os.CancellationSignal
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull
import android.provider.OpenableColumns
import uniffi.buraq_mobile.ByteReader
import uniffi.buraq_mobile.ContentDescriptor
import uniffi.buraq_mobile.ContentOpener
import uniffi.buraq_mobile.MobileException
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.FutureTask
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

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
    suspend fun inspect(list: List<Uri>): List<PickedUri> = inspectContent { signal ->
        val cr = context.contentResolver
        val out = mutableListOf<PickedUri>()
        var probeLeft = 64L * 1024 * 1024
        list.forEachIndexed { idx, uri ->
            signal.throwIfCanceled()
            val meta = queryMeta(cr, uri, idx, signal) {
                val measured = cr.readBounded(uri, signal, probeLeft) { _, _ -> }
                probeLeft -= measured
                measured
            }
            val id = uri.toString()
            out += PickedUri(
                id = id,
                uri = uri,
                name = meta.name,
                size = meta.size,
                mimeType = meta.mime,
            )
        }
        out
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
        val uri = Uri.parse(id)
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

    private fun queryMeta(
        cr: ContentResolver,
        uri: Uri,
        index: Int,
        signal: CancellationSignal,
        measure: () -> Long,
    ): Meta {
        var name: String? = null
        var size: Long = -1L
        runCatching {
            cr.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null, signal)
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
                cr.openAssetFileDescriptor(uri, "r", signal)?.use { afd ->
                    if (afd.length >= 0L) size = afd.length
                }
            }
        }
        signal.throwIfCanceled()
        if (size < 0L) size = measure()
        val mime = runCatching { cr.getType(uri) }.getOrNull()
        signal.throwIfCanceled()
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

internal suspend fun ContentResolver.readLinksBackup(uri: Uri): ByteArray = inspectContent { signal ->
    val out = ByteArrayOutputStream()
    readBounded(uri, signal, 4_000_000) { buffer, count -> out.write(buffer, 0, count) }
    out.toByteArray()
}

private val contentReaders = ThreadPoolExecutor(
    2, 2, 30, TimeUnit.SECONDS, ArrayBlockingQueue(2),
).apply { allowCoreThreadTimeOut(true) }

private val contentCancellation = CoroutineScope(Dispatchers.IO.limitedParallelism(2))

private suspend fun <T : Any> inspectContent(read: (CancellationSignal) -> T): T =
    withTimeoutOrNull(20_000) {
        suspendCancellableCoroutine { result ->
            val signal = CancellationSignal()
            val task = FutureTask {
                try {
                    signal.throwIfCanceled()
                    result.resume(read(signal))
                } catch (e: Exception) {
                    result.resumeWithException(e)
                }
            }
            result.invokeOnCancellation {
                task.cancel(true)
                contentReaders.remove(task)
                contentCancellation.launch { signal.cancel() }
            }
            try {
                if (result.isActive) contentReaders.execute(task)
            } catch (_: RejectedExecutionException) {
                result.resumeWithException(java.io.IOException("File readers are busy. Try again."))
            }
        }
    } ?: throw java.io.IOException("Reading this file took too long.")

private fun ContentResolver.readBounded(
    uri: Uri,
    signal: CancellationSignal,
    limit: Long,
    consume: (ByteArray, Int) -> Unit,
): Long {
    val descriptor = openAssetFileDescriptor(uri, "r", signal)
        ?: throw java.io.IOException("Could not open the selected file.")
    descriptor.use { asset ->
        if (asset.length > limit) throw java.io.IOException("The selected file is too large to read here.")
        asset.createInputStream().use { input ->
            signal.setOnCancelListener { runCatching { input.close() } }
            try {
                val buffer = ByteArray(64 * 1024)
                var total = 0L
                while (true) {
                    signal.throwIfCanceled()
                    val count = input.read(buffer, 0, minOf(buffer.size.toLong(), limit - total + 1).toInt())
                    if (count < 0) return total
                    total += count
                    if (total > limit) throw java.io.IOException("The selected file is too large to read here.")
                    consume(buffer, count)
                }
            } finally {
                signal.setOnCancelListener(null)
            }
        }
    }
}

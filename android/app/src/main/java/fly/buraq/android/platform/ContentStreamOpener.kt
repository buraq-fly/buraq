// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.platform

import android.content.ContentResolver
import android.content.Context
import android.net.Uri
import android.os.CancellationSignal
import android.provider.DocumentsContract
import android.provider.OpenableColumns
import android.system.Os
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream
import java.util.UUID
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.FutureTask
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull
import uniffi.buraq_mobile.ByteReader
import uniffi.buraq_mobile.ContentDescriptor
import uniffi.buraq_mobile.ContentOpener
import uniffi.buraq_mobile.MobileException

data class ContentFingerprint(
    val size: Long,
    val lastModified: Long?,
    val dev: Long?,
    val ino: Long?,
    val mtimeSec: Long?,
)

data class PickedUri(
    val id: String,
    val uri: Uri,
    val name: String,
    val size: Long,
    val mimeType: String?,
    val stagedPath: String? = null,
    val fingerprint: ContentFingerprint? = null,
)

/**
 * Streams Android content:// URIs straight into Rust in 256 KiB - 1 MiB chunks without copying
 * known-size source files into app storage, while staging unknown-length streams individually so
 * single-open or slow providers work reliably and every source is verified unchanged across retries.
 */
class ContentStreamOpener(private val context: Context) : ContentOpener {
    private val entries = ConcurrentHashMap<String, PickedUri>()

    private fun stagedDir(): File = File(context.cacheDir, "staged-sources").apply { mkdirs() }

    fun cleanupStagedSources(keepPaths: Set<String> = emptySet()) {
        val dir = File(context.cacheDir, "staged-sources")
        if (!dir.isDirectory) return
        dir.listFiles()?.forEach { f ->
            if (f.absolutePath !in keepPaths) runCatching { f.delete() }
        }
    }

    suspend fun inspect(list: List<Uri>): List<PickedUri> {
        val cr = context.contentResolver
        val out = mutableListOf<PickedUri>()
        list.forEachIndexed { idx, uri ->
            val picked = inspectSingle(cr, uri, idx)
            entries[picked.id] = picked
            out += picked
        }
        return out
    }

    private suspend fun inspectSingle(cr: ContentResolver, uri: Uri, idx: Int): PickedUri {
        // Fast metadata & stat probe per item (15s cap per item, not shared across the selection).
        val meta = inspectContent(timeoutMs = 15_000L) { signal ->
            queryMeta(cr, uri, idx, signal)
        }
        if (meta.size >= 0L) {
            return PickedUri(
                id = uri.toString(),
                uri = uri,
                name = meta.name,
                size = meta.size,
                mimeType = meta.mime,
                stagedPath = null,
                fingerprint = ContentFingerprint(
                    size = meta.size,
                    lastModified = meta.lastModified,
                    dev = meta.dev,
                    ino = meta.ino,
                    mtimeSec = meta.mtimeSec,
                ),
            )
        }
        // Unknown-length provider stream: stage once into app cache (per-item cancellable copy) so
        // its exact size is known, retries do not need a second provider open, and it cannot mutate.
        return inspectContent(timeoutMs = 120_000L) { signal ->
            stageUnknownLengthStream(cr, uri, meta.name, meta.mime, signal)
        }
    }

    private fun stageUnknownLengthStream(
        cr: ContentResolver,
        uri: Uri,
        name: String,
        mime: String?,
        signal: CancellationSignal,
    ): PickedUri {
        val dir = stagedDir()
        val dest = File(dir, "src-${UUID.randomUUID()}.bin")
        val safetyReserveBytes = 32L * 1024 * 1024
        try {
            val descriptor = cr.openAssetFileDescriptor(uri, "r", signal)
                ?: throw IOException("Could not open “$name” from the source app.")
            var total = 0L
            descriptor.use { asset ->
                asset.createInputStream().use { input ->
                    FileOutputStream(dest).use { out ->
                        signal.setOnCancelListener { runCatching { input.close() } }
                        try {
                            val buf = ByteArray(128 * 1024)
                            var checkedSpaceAt = 0L
                            while (true) {
                                signal.throwIfCanceled()
                                val n = input.read(buf)
                                if (n < 0) break
                                total += n
                                if (total - checkedSpaceAt >= 4L * 1024 * 1024) {
                                    checkedSpaceAt = total
                                    if (dir.usableSpace < safetyReserveBytes) {
                                        throw IOException(
                                            "Not enough free space on this device to prepare “$name” (the source app did not report its size).",
                                        )
                                    }
                                }
                                out.write(buf, 0, n)
                            }
                            out.flush()
                        } finally {
                            signal.setOnCancelListener(null)
                        }
                    }
                }
            }
            return PickedUri(
                id = uri.toString(),
                uri = uri,
                name = name,
                size = total,
                mimeType = mime,
                stagedPath = dest.absolutePath,
                fingerprint = ContentFingerprint(
                    size = total,
                    lastModified = dest.lastModified(),
                    dev = null,
                    ino = null,
                    mtimeSec = null,
                ),
            )
        } catch (e: Exception) {
            runCatching { dest.delete() }
            if (e is IOException) throw e
            throw IOException("Could not read “$name” from the source app: ${e.message ?: "provider error"}.", e)
        }
    }

    fun toDescriptors(items: List<PickedUri>): List<ContentDescriptor> =
        items.map {
            entries[it.id] = it
            ContentDescriptor(
                id = it.id,
                name = it.name,
                size = it.size.coerceAtLeast(0L).toULong(),
                mimeType = it.mimeType,
                uri = it.uri.toString(),
            )
        }

    override fun verifyUnchanged(id: String) {
        val entry = entries[id] ?: return
        val stagedPath = entry.stagedPath
        if (stagedPath != null) {
            val file = File(stagedPath)
            if (!file.exists() || file.length() != entry.size) {
                throw problem("“${entry.name}” is no longer available in temporary storage. Pick it again and resend.")
            }
            return
        }
        val expected = entry.fingerprint ?: return
        val cr = context.contentResolver
        val live = runCatching { probeStatAndMeta(cr, entry.uri) }.getOrNull() ?: return
        if (live.size >= 0L && live.size != expected.size) {
            throw problem("“${entry.name}” changed size on your device while sending. Pick it again and resend.")
        }
        if (expected.lastModified != null && live.lastModified != null && live.lastModified != expected.lastModified) {
            throw problem("“${entry.name}” was modified on your device while sending. Pick it again and resend.")
        }
        if (expected.dev != null && live.dev != null && (live.dev != expected.dev || live.ino != expected.ino)) {
            throw problem("“${entry.name}” was replaced on your device while sending. Pick it again and resend.")
        }
        if (expected.mtimeSec != null && live.mtimeSec != null && live.mtimeSec != expected.mtimeSec) {
            throw problem("“${entry.name}” was modified on your device while sending. Pick it again and resend.")
        }
    }

    override fun openReader(id: String): ByteReader {
        verifyUnchanged(id)
        val entry = entries[id]
        val stagedPath = entry?.stagedPath
        if (stagedPath != null) {
            val file = File(stagedPath)
            if (!file.exists()) {
                throw problem("Could not reopen “${entry.name}”. Pick the file again and retry.")
            }
            return StreamByteReader(FileInputStream(file))
        }
        val uri = entry?.uri ?: Uri.parse(id)
        val stream = try {
            context.contentResolver.openInputStream(uri)
                ?: throw problem("Could not open the selected file.", "Pick the file again and retry.")
        } catch (e: MobileException) {
            throw e
        } catch (e: Exception) {
            throw problem(
                "Could not open the selected file: ${e.message ?: "permission expired"}.",
                "Pick the file again and retry.",
            )
        }
        return StreamByteReader(stream)
    }

    private fun problem(detail: String, hint: String? = null) = MobileException.Problem(
        detail = detail,
        hint = hint,
        cancelled = false,
        passphrase = false,
        missing = false,
        outdated = false,
    )

    private data class Meta(
        val name: String,
        val size: Long,
        val mime: String?,
        val lastModified: Long?,
        val dev: Long?,
        val ino: Long?,
        val mtimeSec: Long?,
    )

    private data class LiveStat(
        val size: Long,
        val lastModified: Long?,
        val dev: Long?,
        val ino: Long?,
        val mtimeSec: Long?,
    )

    private fun probeStatAndMeta(cr: ContentResolver, uri: Uri, signal: CancellationSignal? = null): LiveStat {
        var size = -1L
        var lastModified: Long? = null
        runCatching {
            cr.query(
                uri,
                arrayOf(OpenableColumns.SIZE, DocumentsContract.Document.COLUMN_LAST_MODIFIED),
                null,
                null,
                null,
                signal,
            )?.use { cursor ->
                if (cursor.moveToFirst()) {
                    val sizeIdx = cursor.getColumnIndex(OpenableColumns.SIZE)
                    if (sizeIdx >= 0 && !cursor.isNull(sizeIdx)) size = cursor.getLong(sizeIdx)
                    val modIdx = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_LAST_MODIFIED)
                    if (modIdx >= 0 && !cursor.isNull(modIdx)) lastModified = cursor.getLong(modIdx)
                }
            }
        }
        var dev: Long? = null
        var ino: Long? = null
        var mtimeSec: Long? = null
        runCatching {
            cr.openAssetFileDescriptor(uri, "r", signal)?.use { afd ->
                if (size < 0L && afd.length >= 0L) size = afd.length
                runCatching {
                    val st = Os.fstat(afd.fileDescriptor)
                    dev = st.st_dev
                    ino = st.st_ino
                    mtimeSec = st.st_mtime
                    if (size < 0L && st.st_size > 0L) size = st.st_size
                }
            }
        }
        return LiveStat(size = size, lastModified = lastModified, dev = dev, ino = ino, mtimeSec = mtimeSec)
    }

    private fun queryMeta(
        cr: ContentResolver,
        uri: Uri,
        index: Int,
        signal: CancellationSignal,
    ): Meta {
        var name: String? = null
        var size: Long = -1L
        var lastModified: Long? = null
        runCatching {
            cr.query(
                uri,
                arrayOf(
                    OpenableColumns.DISPLAY_NAME,
                    OpenableColumns.SIZE,
                    DocumentsContract.Document.COLUMN_LAST_MODIFIED,
                ),
                null,
                null,
                null,
                signal,
            )?.use { cursor ->
                if (cursor.moveToFirst()) {
                    val nameIdx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                    if (nameIdx >= 0 && !cursor.isNull(nameIdx)) name = cursor.getString(nameIdx)
                    val sizeIdx = cursor.getColumnIndex(OpenableColumns.SIZE)
                    if (sizeIdx >= 0 && !cursor.isNull(sizeIdx)) size = cursor.getLong(sizeIdx)
                    val modIdx = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_LAST_MODIFIED)
                    if (modIdx >= 0 && !cursor.isNull(modIdx)) lastModified = cursor.getLong(modIdx)
                }
            }
        }
        var dev: Long? = null
        var ino: Long? = null
        var mtimeSec: Long? = null
        runCatching {
            cr.openAssetFileDescriptor(uri, "r", signal)?.use { afd ->
                if (size < 0L && afd.length >= 0L) size = afd.length
                runCatching {
                    val st = Os.fstat(afd.fileDescriptor)
                    dev = st.st_dev
                    ino = st.st_ino
                    mtimeSec = st.st_mtime
                    if (size < 0L && st.st_size > 0L) size = st.st_size
                }
            }
        }
        signal.throwIfCanceled()
        val mime = runCatching { cr.getType(uri) }.getOrNull()
        signal.throwIfCanceled()
        val fallbackName = uri.lastPathSegment?.substringAfterLast('/')?.takeIf { it.isNotBlank() }
            ?: "file_${index + 1}"
        return Meta(
            name = name?.takeIf { it.isNotBlank() } ?: fallbackName,
            size = size,
            mime = mime,
            lastModified = lastModified,
            dev = dev,
            ino = ino,
            mtimeSec = mtimeSec,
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

internal suspend fun ContentResolver.readLinksBackup(uri: Uri): ByteArray = inspectContent(timeoutMs = 20_000L) { signal ->
    val out = ByteArrayOutputStream()
    readBounded(uri, signal, 4_000_000) { buffer, count -> out.write(buffer, 0, count) }
    out.toByteArray()
}

private val contentReaders = ThreadPoolExecutor(
    2, 2, 30, TimeUnit.SECONDS, ArrayBlockingQueue(4),
).apply { allowCoreThreadTimeOut(true) }

private val contentCancellation = CoroutineScope(Dispatchers.IO.limitedParallelism(2))

private suspend fun <T : Any> inspectContent(timeoutMs: Long = 20_000L, read: (CancellationSignal) -> T): T =
    withTimeoutOrNull(timeoutMs) {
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
                result.resumeWithException(IOException("File readers are busy. Try again."))
            }
        }
    } ?: throw IOException("The source app did not finish supplying this file in time.")

private fun ContentResolver.readBounded(
    uri: Uri,
    signal: CancellationSignal,
    limit: Long,
    consume: (ByteArray, Int) -> Unit,
): Long {
    val descriptor = openAssetFileDescriptor(uri, "r", signal)
        ?: throw IOException("Could not open the selected file.")
    descriptor.use { asset ->
        if (asset.length > limit) throw IOException("The selected backup file is larger than 4 MB.")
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
                    if (total > limit) throw IOException("The selected backup file is larger than 4 MB.")
                    consume(buffer, count)
                }
            } finally {
                signal.setOnCancelListener(null)
            }
        }
    }
}

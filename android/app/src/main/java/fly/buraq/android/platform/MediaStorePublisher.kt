// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.platform

import android.content.ContentValues
import android.content.Context
import android.net.Uri
import android.os.Environment
import android.provider.MediaStore
import java.io.File
import java.io.IOException
import org.json.JSONArray
import org.json.JSONObject

data class PublishedDownload(
    val uri: Uri,
    val displayName: String,
    val mimeType: String,
)

data class PendingExport(
    val id: String,
    val stagedPath: String,
    val displayName: String,
    val mimeType: String,
    val size: Long,
    val viaNearby: Boolean,
    val createdAtMs: Long,
)

/**
 * Publishes an AEAD-verified staged file into MediaStore.Downloads using IS_PENDING so partially
 * written files never appear in the user's Downloads folder. Keeps the staged copy durable until
 * MediaStore confirms a non-zero row update, and persists a manifest so failed or interrupted
 * exports can be retried after freeing space or restarting the app.
 */
object MediaStorePublisher {
    private val manifestLock = Any()

    private fun manifestFile(context: Context): File = File(context.filesDir, "pending-exports.json")

    fun savePending(context: Context, pending: PendingExport) = synchronized(manifestLock) {
        val current = loadPendingUnlocked(context).filterNot { it.id == pending.id } + pending
        writePendingUnlocked(context, current)
    }

    fun removePending(context: Context, id: String, deleteStaged: Boolean = false) = synchronized(manifestLock) {
        val current = loadPendingUnlocked(context)
        val removed = current.firstOrNull { it.id == id }
        writePendingUnlocked(context, current.filterNot { it.id == id })
        if (deleteStaged && removed != null) {
            cleanupStagedFile(File(removed.stagedPath))
        }
    }

    fun listPending(context: Context): List<PendingExport> = synchronized(manifestLock) {
        val all = loadPendingUnlocked(context)
        val alive = all.filter { File(it.stagedPath).isFile }
        if (alive.size != all.size) writePendingUnlocked(context, alive)
        alive
    }

    private fun loadPendingUnlocked(context: Context): List<PendingExport> {
        val file = manifestFile(context)
        if (!file.isFile) return emptyList()
        return runCatching {
            val arr = JSONArray(file.readText())
            buildList {
                for (i in 0 until arr.length()) {
                    val o = arr.getJSONObject(i)
                    add(
                        PendingExport(
                            id = o.getString("id"),
                            stagedPath = o.getString("stagedPath"),
                            displayName = o.getString("displayName"),
                            mimeType = o.optString("mimeType", "application/octet-stream"),
                            size = o.optLong("size", 0L),
                            viaNearby = o.optBoolean("viaNearby", false),
                            createdAtMs = o.optLong("createdAtMs", 0L),
                        ),
                    )
                }
            }
        }.getOrDefault(emptyList())
    }

    private fun writePendingUnlocked(context: Context, list: List<PendingExport>) {
        val arr = JSONArray()
        list.forEach { p ->
            arr.put(
                JSONObject().apply {
                    put("id", p.id)
                    put("stagedPath", p.stagedPath)
                    put("displayName", p.displayName)
                    put("mimeType", p.mimeType)
                    put("size", p.size)
                    put("viaNearby", p.viaNearby)
                    put("createdAtMs", p.createdAtMs)
                },
            )
        }
        val target = manifestFile(context)
        val tmp = File(context.filesDir, "pending-exports.json.tmp")
        runCatching {
            tmp.writeText(arr.toString())
            if (!tmp.renameTo(target)) {
                target.writeText(arr.toString())
                tmp.delete()
            }
        }
    }

    fun cleanupStagedFile(stagedFile: File) {
        val parent = stagedFile.parentFile
        if (parent != null && (parent.name.startsWith("job-") || parent.name.startsWith("nearby-"))) {
            runCatching { parent.deleteRecursively() }
        } else {
            runCatching { stagedFile.delete() }
        }
    }

    fun publish(
        context: Context,
        stagedFile: File,
        displayName: String,
        mimeType: String,
    ): PublishedDownload {
        if (!stagedFile.isFile) {
            throw IOException("The verified staged copy is no longer on this device.")
        }
        val resolver = context.contentResolver
        val safeMime = mimeType.ifBlank { "application/octet-stream" }
        val values = ContentValues().apply {
            put(MediaStore.Downloads.DISPLAY_NAME, displayName)
            put(MediaStore.Downloads.MIME_TYPE, safeMime)
            put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
            put(MediaStore.Downloads.IS_PENDING, 1)
        }
        val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
            ?: throw IOException("Could not create an entry in Downloads. Check available storage and retry.")
        try {
            resolver.openOutputStream(uri)?.use { out ->
                stagedFile.inputStream().use { input ->
                    input.copyTo(out, bufferSize = 256 * 1024)
                }
                out.flush()
            } ?: throw IOException("Could not open Downloads to write the file.")

            val done = ContentValues().apply {
                put(MediaStore.Downloads.IS_PENDING, 0)
            }
            val updated = resolver.update(uri, done, null, null)
            if (updated <= 0) {
                throw IOException("Downloads did not confirm saving the file. Your verified copy is kept so you can retry.")
            }
            cleanupStagedFile(stagedFile)
            return PublishedDownload(uri = uri, displayName = displayName, mimeType = safeMime)
        } catch (e: Exception) {
            runCatching { resolver.delete(uri, null, null) }
            throw e
        }
    }
}

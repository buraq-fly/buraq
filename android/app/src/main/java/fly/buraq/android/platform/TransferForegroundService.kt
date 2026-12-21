// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.platform

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.os.SystemClock
import android.widget.Toast
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import fly.buraq.android.BuraqApp
import fly.buraq.android.MainActivity
import fly.buraq.android.R
import fly.buraq.android.core.Formatters

/**
 * Foreground service anchoring active uploads and downloads so Android never kills them when the
 * user switches to chat or locks the phone. Displays live progress, speed, Copy link, and Cancel,
 * and routes notification taps straight to the relevant Send or Receive details screen.
 */
class TransferForegroundService : Service() {
    @Volatile
    private var wakeLock: PowerManager.WakeLock? = null
    private var awakeSinceMs = 0L
    private var wifiLock: WifiManager.WifiLock? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        ensureChannels(this)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_COPY_LINK -> {
                val link = intent.getStringExtra(EXTRA_LINK)
                if (!link.isNullOrBlank()) {
                    copyCredential(this, "Buraq link", link)
                    Toast.makeText(this, "Link copied", Toast.LENGTH_SHORT).show()
                }
                return START_NOT_STICKY
            }

            ACTION_CANCEL_JOB -> {
                val jobId = intent.getLongExtra(EXTRA_JOB_ID, -1L)
                if (jobId > 0L) {
                    (application as? BuraqApp)?.repository?.cancelJob(jobId.toULong())
                }
                return START_NOT_STICKY
            }

            ACTION_STOP -> {
                val stillActive = synchronized(activeLock) { activeJobs.isNotEmpty() }
                if (stillActive) {
                    val notif = buildAggregateNotification(this)
                    if (notif != null) {
                        isRunning = goForeground(notif)
                        return START_NOT_STICKY
                    }
                }
                shutDown()
                return START_NOT_STICKY
            }

            ACTION_UPDATE -> {
                val notif = buildAggregateNotification(this)
                if (notif == null) {
                    // The transfer ended before the service came up. Android still ends the app
                    // unless a service it was asked to start shows a notification first.
                    goForeground(buildFinishingNotification(this))
                    shutDown()
                    return START_NOT_STICKY
                }
                if (goForeground(notif)) {
                    acquireLocks()
                    running = this
                    isRunning = true
                } else {
                    outOfTime = true
                    shutDown()
                }
                return START_NOT_STICKY
            }
        }
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        isRunning = false
        running = null
        lastUpdateMs = 0L
        releaseLocks()
        super.onDestroy()
    }

    /**
     * Android 15 allows background transfers about six hours a day, then ends the app unless the
     * service stops within seconds. The transfer itself carries on for as long as the app lives.
     */
    override fun onTimeout(startId: Int, fgsType: Int) {
        outOfTime = true
        val tab = synchronized(activeLock) { activeJobs.values.lastOrNull()?.targetTab } ?: TARGET_SEND
        shutDown()
        notifyComplete(
            context = this,
            title = "Open Buraq to keep going",
            body = "Android limits how long transfers may run in the background.",
            targetTab = tab,
        )
    }

    /** Returns false when Android refuses, which it does once the daily background time is used up. */
    private fun goForeground(notif: Notification): Boolean = runCatching {
        val serviceType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
        } else {
            0
        }
        ServiceCompat.startForeground(this, NOTIF_PROGRESS_ID, notif, serviceType)
    }.isSuccess

    private fun shutDown() {
        isRunning = false
        running = null
        lastUpdateMs = 0L
        releaseLocks()
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    private fun acquireLocks() {
        if (wakeLock == null) {
            val pm = getSystemService(PowerManager::class.java)
            wakeLock = pm?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Buraq:TransferWake")?.apply {
                setReferenceCounted(false)
            }
        }
        holdAwake()
        if (wifiLock == null) {
            val wm = applicationContext.getSystemService(WifiManager::class.java)
            @Suppress("DEPRECATION")
            val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                WifiManager.WIFI_MODE_FULL_LOW_LATENCY
            } else {
                WifiManager.WIFI_MODE_FULL_HIGH_PERF
            }
            wifiLock = wm?.createWifiLock(mode, "Buraq:TransferWifi")?.apply {
                setReferenceCounted(false)
                acquire()
            }
        }
    }

    /** Holds the wake lock for another hour. Progress renews it, so only a stuck transfer lets go. */
    @Synchronized
    private fun holdAwake() {
        val now = SystemClock.elapsedRealtime()
        if (wakeLock?.isHeld == true && now - awakeSinceMs < WAKE_RENEW_MS) return
        awakeSinceMs = now
        runCatching { wakeLock?.acquire(WAKE_LOCK_MS) }
    }

    private fun releaseLocks() {
        runCatching { wakeLock?.takeIf { it.isHeld }?.release() }
        wakeLock = null
        runCatching { wifiLock?.takeIf { it.isHeld }?.release() }
        wifiLock = null
    }

    companion object {
        const val CHANNEL_TRANSFERS = "buraq_transfers"
        const val CHANNEL_EVENTS = "buraq_events"
        const val TARGET_SEND = "send"
        const val TARGET_RECEIVE = "receive"

        private const val NOTIF_PROGRESS_ID = 1001
        private const val NOTIF_EVENT_SEND_ID = 1002
        private const val NOTIF_EVENT_RECEIVE_ID = 1003

        private const val ACTION_UPDATE = "fly.buraq.android.TRANSFER_UPDATE"
        private const val ACTION_STOP = "fly.buraq.android.TRANSFER_STOP"
        private const val ACTION_COPY_LINK = "fly.buraq.android.COPY_LINK"
        private const val ACTION_CANCEL_JOB = "fly.buraq.android.CANCEL_JOB"

        private const val WAKE_LOCK_MS = 60 * 60 * 1000L
        private const val WAKE_RENEW_MS = 20 * 60 * 1000L

        private const val EXTRA_JOB_ID = "job_id"
        private const val EXTRA_LINK = "link"

        private data class ActiveTransfer(
            val key: String,
            val title: String,
            val done: Long,
            val total: Long,
            val bytesPerSec: Long,
            val jobId: Long,
            val link: String?,
            val statusOverride: String?,
            val targetTab: String,
        )

        private val activeLock = Any()
        private val activeJobs = LinkedHashMap<String, ActiveTransfer>()

        @Volatile
        private var isRunning = false

        @Volatile
        private var running: TransferForegroundService? = null

        /** The day's background time is used up; only opening the app gives more. */
        @Volatile
        private var outOfTime = false

        /** Opening the app resets Android's limit on background transfers. */
        fun appVisible() {
            outOfTime = false
        }

        private fun buildFinishingNotification(context: Context): Notification =
            NotificationCompat.Builder(context, CHANNEL_TRANSFERS)
                .setSmallIcon(R.drawable.ic_launcher_monochrome)
                .setContentTitle("Finishing transfer")
                .setSilent(true)
                .build()

        @Volatile
        private var lastUpdateMs = 0L

        private fun buildAggregateNotification(context: Context): Notification? {
            val snapshot = synchronized(activeLock) { activeJobs.values.toList() }
            if (snapshot.isEmpty()) return null
            if (snapshot.size == 1) {
                val job = snapshot.first()
                val pct = if (job.total > 0L) ((job.done * 100L) / job.total).toInt().coerceIn(0, 100) else -1
                val detail = formatDetail(job.done, job.total, job.bytesPerSec, job.statusOverride)
                return buildProgressNotification(
                    context = context,
                    title = job.title,
                    detail = detail,
                    progress = pct,
                    jobId = job.jobId,
                    link = job.link,
                    targetTab = job.targetTab,
                )
            }
            val totalBytes = snapshot.sumOf { it.total.coerceAtLeast(0L) }
            val doneBytes = snapshot.sumOf { it.done.coerceAtLeast(0L).coerceAtMost(it.total.coerceAtLeast(0L)) }
            val totalBps = snapshot.sumOf { it.bytesPerSec.coerceAtLeast(0L) }
            val pct = if (totalBytes > 0L) ((doneBytes * 100L) / totalBytes).toInt().coerceIn(0, 100) else -1
            val primary = snapshot.last()
            val detail = buildString {
                append(snapshot.joinToString(" · ") { it.title })
                if (totalBps > 0L) {
                    append(" (")
                    append(Formatters.bytes(totalBps))
                    append("/s)")
                }
            }
            return buildProgressNotification(
                context = context,
                title = "${snapshot.size} active transfers",
                detail = detail,
                progress = pct,
                jobId = -1L,
                link = snapshot.firstNotNullOfOrNull { it.link },
                targetTab = primary.targetTab,
            )
        }

        private fun formatDetail(done: Long, total: Long, bytesPerSec: Long, statusOverride: String?): String =
            statusOverride ?: buildString {
                if (total > 0L) {
                    append(Formatters.bytes(done))
                    append(" / ")
                    append(Formatters.bytes(total))
                } else {
                    append("Preparing")
                }
                if (bytesPerSec > 0L) {
                    append(" · ")
                    append(Formatters.bytes(bytesPerSec))
                    append("/s")
                }
            }

        private fun buildProgressNotification(
            context: Context,
            title: String,
            detail: String,
            progress: Int,
            jobId: Long,
            link: String?,
            targetTab: String,
        ): Notification {
            val reqCode = if (targetTab == TARGET_RECEIVE) 101 else 100
            val openIntent = PendingIntent.getActivity(
                context,
                reqCode,
                Intent(context, MainActivity::class.java).apply {
                    addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
                    putExtra(MainActivity.EXTRA_OPEN_TAB, targetTab)
                },
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            val builder = NotificationCompat.Builder(context, CHANNEL_TRANSFERS)
                .setSmallIcon(R.drawable.ic_launcher_monochrome)
                .setContentTitle(title)
                .setContentText(detail)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setSilent(true)
                .setContentIntent(openIntent)
                .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)

            if (progress in 0..100) {
                builder.setProgress(100, progress, false)
            } else {
                builder.setProgress(0, 0, true)
            }

            if (!link.isNullOrBlank()) {
                val copyPi = PendingIntent.getService(
                    context,
                    1,
                    Intent(context, TransferForegroundService::class.java).apply {
                        action = ACTION_COPY_LINK
                        putExtra(EXTRA_LINK, link)
                    },
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                )
                builder.addAction(0, "Copy link", copyPi)
            }

            if (jobId > 0L) {
                val cancelPi = PendingIntent.getService(
                    context,
                    2,
                    Intent(context, TransferForegroundService::class.java).apply {
                        action = ACTION_CANCEL_JOB
                        putExtra(EXTRA_JOB_ID, jobId)
                    },
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                )
                builder.addAction(0, "Cancel", cancelPi)
            }

            return builder.build()
        }

        fun ensureChannels(context: Context) {
            val nm = context.getSystemService(NotificationManager::class.java) ?: return
            nm.createNotificationChannel(
                NotificationChannel(
                    CHANNEL_TRANSFERS,
                    "Active transfers",
                    NotificationManager.IMPORTANCE_LOW,
                ).apply {
                    description = "Shows upload and download progress while Buraq runs in the background."
                    setShowBadge(false)
                },
            )
            nm.createNotificationChannel(
                NotificationChannel(
                    CHANNEL_EVENTS,
                    "Transfer completions",
                    NotificationManager.IMPORTANCE_DEFAULT,
                ).apply {
                    description = "Notifies when an upload or download finishes or needs attention."
                },
            )
        }

        fun updateProgress(
            context: Context,
            title: String,
            done: Long,
            total: Long,
            bytesPerSec: Long,
            jobId: Long,
            link: String? = null,
            statusOverride: String? = null,
            targetTab: String = TARGET_SEND,
            transferKey: String = if (jobId > 0L) "$targetTab:$jobId" else targetTab,
        ) {
            val now = SystemClock.elapsedRealtime()
            val importantChange = synchronized(activeLock) {
                val prev = activeJobs[transferKey]
                val next = ActiveTransfer(
                    key = transferKey,
                    title = title,
                    done = done,
                    total = total,
                    bytesPerSec = bytesPerSec,
                    jobId = jobId,
                    link = link,
                    statusOverride = statusOverride,
                    targetTab = targetTab,
                )
                activeJobs[transferKey] = next
                val pct = if (total > 0L) ((done * 100L) / total).toInt().coerceIn(0, 100) else -1
                prev == null ||
                    statusOverride != prev.statusOverride ||
                    pct <= 0 ||
                    pct >= 100 ||
                    title != prev.title ||
                    link != prev.link
            }
            if (isRunning && !importantChange && (now - lastUpdateMs) < 350L) {
                return
            }
            lastUpdateMs = now

            if (isRunning) {
                running?.holdAwake()
                val nm = context.getSystemService(NotificationManager::class.java)
                val notif = buildAggregateNotification(context)
                if (nm != null && notif != null) {
                    runCatching { nm.notify(NOTIF_PROGRESS_ID, notif) }
                    return
                }
            }

            if (outOfTime) return
            val intent = Intent(context, TransferForegroundService::class.java).apply {
                action = ACTION_UPDATE
            }
            runCatching { context.startForegroundService(intent) }
        }

        fun finishTransfer(context: Context, transferKey: String) {
            val remainingNotif: Notification?
            val empty: Boolean
            synchronized(activeLock) {
                activeJobs.remove(transferKey)
                empty = activeJobs.isEmpty()
            }
            if (!empty) {
                remainingNotif = buildAggregateNotification(context)
                if (isRunning && remainingNotif != null) {
                    val nm = context.getSystemService(NotificationManager::class.java)
                    runCatching { nm?.notify(NOTIF_PROGRESS_ID, remainingNotif) }
                }
                return
            }
            lastUpdateMs = 0L
            val intent = Intent(context, TransferForegroundService::class.java).apply {
                action = ACTION_STOP
            }
            runCatching { context.startService(intent) }
        }

        fun finishTab(context: Context, targetTab: String) {
            val empty: Boolean
            synchronized(activeLock) {
                val it = activeJobs.entries.iterator()
                while (it.hasNext()) {
                    if (it.next().value.targetTab == targetTab) it.remove()
                }
                empty = activeJobs.isEmpty()
            }
            if (!empty) {
                val remainingNotif = buildAggregateNotification(context)
                if (isRunning && remainingNotif != null) {
                    val nm = context.getSystemService(NotificationManager::class.java)
                    runCatching { nm?.notify(NOTIF_PROGRESS_ID, remainingNotif) }
                }
                return
            }
            lastUpdateMs = 0L
            val intent = Intent(context, TransferForegroundService::class.java).apply {
                action = ACTION_STOP
            }
            runCatching { context.startService(intent) }
        }

        fun notifyComplete(
            context: Context,
            title: String,
            body: String,
            targetTab: String = TARGET_SEND,
        ) {
            ensureChannels(context)
            val nm = context.getSystemService(NotificationManager::class.java) ?: return
            val isReceive = targetTab == TARGET_RECEIVE
            val reqCode = if (isReceive) 111 else 110
            val notifId = if (isReceive) NOTIF_EVENT_RECEIVE_ID else NOTIF_EVENT_SEND_ID
            val openIntent = PendingIntent.getActivity(
                context,
                reqCode,
                Intent(context, MainActivity::class.java).apply {
                    addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
                    putExtra(MainActivity.EXTRA_OPEN_TAB, targetTab)
                },
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            val notif = NotificationCompat.Builder(context, CHANNEL_EVENTS)
                .setSmallIcon(R.drawable.ic_launcher_monochrome)
                .setContentTitle(title)
                .setContentText(body)
                .setAutoCancel(true)
                .setContentIntent(openIntent)
                .build()
            runCatching { nm.notify(notifId, notif) }
        }
    }
}

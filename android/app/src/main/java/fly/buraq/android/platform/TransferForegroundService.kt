// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.platform

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.ClipData
import android.content.ClipboardManager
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
    private var wakeLock: PowerManager.WakeLock? = null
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
                    val cm = getSystemService(ClipboardManager::class.java)
                    cm?.setPrimaryClip(ClipData.newPlainText("Buraq link", link))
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
                isRunning = false
                lastUpdateMs = 0L
                releaseLocks()
                ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
                stopSelf()
                return START_NOT_STICKY
            }

            ACTION_UPDATE -> {
                acquireLocks()
                val title = intent.getStringExtra(EXTRA_TITLE) ?: "Buraq transfer"
                val detail = intent.getStringExtra(EXTRA_DETAIL) ?: "Working"
                val progress = intent.getIntExtra(EXTRA_PROGRESS, -1)
                val jobId = intent.getLongExtra(EXTRA_JOB_ID, -1L)
                val link = intent.getStringExtra(EXTRA_LINK)
                val targetTab = intent.getStringExtra(EXTRA_TARGET_TAB) ?: TARGET_SEND
                val notif = buildProgressNotification(this, title, detail, progress, jobId, link, targetTab)
                val serviceType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
                } else {
                    0
                }
                ServiceCompat.startForeground(this, NOTIF_PROGRESS_ID, notif, serviceType)
                isRunning = true
                return START_NOT_STICKY
            }
        }
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        isRunning = false
        lastUpdateMs = 0L
        releaseLocks()
        super.onDestroy()
    }

    private fun acquireLocks() {
        if (wakeLock == null) {
            val pm = getSystemService(PowerManager::class.java)
            wakeLock = pm?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Buraq:TransferWake")?.apply {
                setReferenceCounted(false)
                acquire(60 * 60 * 1000L)
            }
        }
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

        private const val EXTRA_TITLE = "title"
        private const val EXTRA_DETAIL = "detail"
        private const val EXTRA_PROGRESS = "progress"
        private const val EXTRA_JOB_ID = "job_id"
        private const val EXTRA_LINK = "link"
        private const val EXTRA_TARGET_TAB = "target_tab"

        @Volatile
        private var isRunning = false

        @Volatile
        private var lastUpdateMs = 0L

        @Volatile
        private var lastTitle = ""

        @Volatile
        private var lastLink: String? = null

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
        ) {
            val pct = if (total > 0L) ((done * 100L) / total).toInt().coerceIn(0, 100) else -1
            val now = SystemClock.elapsedRealtime()
            val importantChange = statusOverride != null ||
                pct <= 0 ||
                pct >= 100 ||
                title != lastTitle ||
                link != lastLink
            if (isRunning && !importantChange && (now - lastUpdateMs) < 350L) {
                return
            }
            lastUpdateMs = now
            lastTitle = title
            lastLink = link

            val detail = statusOverride ?: buildString {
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

            if (isRunning) {
                val nm = context.getSystemService(NotificationManager::class.java)
                if (nm != null) {
                    val notif = buildProgressNotification(context, title, detail, pct, jobId, link, targetTab)
                    runCatching { nm.notify(NOTIF_PROGRESS_ID, notif) }
                    return
                }
            }

            val intent = Intent(context, TransferForegroundService::class.java).apply {
                action = ACTION_UPDATE
                putExtra(EXTRA_TITLE, title)
                putExtra(EXTRA_DETAIL, detail)
                putExtra(EXTRA_PROGRESS, pct)
                putExtra(EXTRA_JOB_ID, jobId)
                putExtra(EXTRA_TARGET_TAB, targetTab)
                if (link != null) putExtra(EXTRA_LINK, link)
            }
            runCatching { context.startForegroundService(intent) }
        }

        fun stop(context: Context) {
            if (!isRunning) return
            isRunning = false
            lastUpdateMs = 0L
            lastTitle = ""
            lastLink = null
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

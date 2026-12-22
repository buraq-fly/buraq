// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.core

import java.util.Locale
import kotlin.math.roundToInt

object Formatters {
    const val UNLIMITED_DOWNLOADS = 32767

    /** Decimal units (KB, MB, GB, TB), matching Buraq's web, desktop, and CLI clients. */
    fun bytes(value: Long): String {
        val v = value.coerceAtLeast(0L).toDouble()
        // Each limit is where rounding would reach 1000, so a size never reads "1000 KB".
        return when {
            v >= 999.95e9 -> trimZero(String.format(Locale.US, "%.2f", v / 1e12)) + " TB"
            v >= 999.95e6 -> trimZero(String.format(Locale.US, "%.1f", v / 1e9)) + " GB"
            v >= 999.5e3 -> trimZero(String.format(Locale.US, "%.1f", v / 1e6)) + " MB"
            v >= 1e3 -> String.format(Locale.US, "%.0f KB", v / 1e3)
            else -> "${v.toLong()} B"
        }
    }

    private fun trimZero(formatted: String): String =
        if (formatted.contains('.')) formatted.trimEnd('0').trimEnd('.') else formatted

    fun ttlMinutes(minutes: Int): String = when {
        minutes < 60 -> "$minutes min"
        minutes % (60 * 24) == 0 -> {
            val d = minutes / (60 * 24)
            if (d == 1) "1 day" else "$d days"
        }
        minutes % 60 == 0 -> {
            val h = minutes / 60
            if (h == 1) "1 hour" else "$h hours"
        }
        else -> {
            val h = minutes / 60
            val m = minutes % 60
            "${h}h ${m}m"
        }
    }

    fun downloadsLabel(count: Int): String = when {
        count >= UNLIMITED_DOWNLOADS -> "No limit"
        count == 1 -> "1 download"
        else -> "$count downloads"
    }

    /** Blends a new speed sample into the shown one, so the speed and time left don't jump about. */
    fun steadySpeed(shown: Long, sample: Long): Long = when {
        sample < 0L -> shown
        shown <= 0L -> sample
        else -> (shown * 4L + sample) / 5L
    }

    fun etaSeconds(remainingBytes: Long, bytesPerSec: Long): String? {
        if (remainingBytes <= 0L || bytesPerSec <= 0L) return null
        val secs = (remainingBytes.toDouble() / bytesPerSec.toDouble()).roundToInt().coerceAtLeast(1)
        return when {
            secs < 60 -> "${secs}s left"
            secs < 3600 -> "${secs / 60}m ${secs % 60}s left"
            else -> "${secs / 3600}h ${(secs % 3600) / 60}m left"
        }
    }

    fun timeLeft(expiresUnix: Long): String {
        if (expiresUnix <= 0L) return ""
        val now = System.currentTimeMillis() / 1000L
        val left = expiresUnix - now
        return when {
            left <= 0L -> "Ending soon"
            left + 120L < 3600L -> "${(left / 60L).coerceAtLeast(1L)}m left"
            // A link just made for 12 hours says 12, not 11.
            left + 120L < 86400L -> "${(left + 120L) / 3600L}h left"
            else -> "${(left + 120L) / 86400L}d left"
        }
    }

    fun relativeTime(unixSecs: Long): String {
        val diff = (System.currentTimeMillis() / 1000L - unixSecs).coerceAtLeast(0L)
        return when {
            diff < 60L -> "Just now"
            diff < 3600L -> "${diff / 60L}m ago"
            diff < 86400L -> "${diff / 3600L}h ago"
            else -> "${diff / 86400L}d ago"
        }
    }

    fun priceCents(cents: Long, currency: String): String {
        val whole = cents / 100
        val rem = cents % 100
        val symbol = if (currency.equals("USD", ignoreCase = true)) "$" else "$currency "
        return if (rem == 0L) "$symbol$whole" else String.format(Locale.US, "%s%d.%02d", symbol, whole, rem)
    }
}

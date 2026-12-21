// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android

import fly.buraq.android.core.Formatters
import org.junit.Assert.assertEquals
import org.junit.Test

class FormattersTest {
    @Test
    fun decimalByteFormattingMatchesSpec() {
        assertEquals("0 B", Formatters.bytes(0))
        assertEquals("500 B", Formatters.bytes(500))
        assertEquals("15 KB", Formatters.bytes(15_000))
        assertEquals("12.5 MB", Formatters.bytes(12_500_000))
        assertEquals("15 GB", Formatters.bytes(15_000_000_000))
        assertEquals("1.5 GB", Formatters.bytes(1_500_000_000))
        assertEquals("1 TB", Formatters.bytes(1_000_000_000_000))
    }

    @Test
    fun sizesNeverRoundUpToAThousandOfTheSmallerUnit() {
        assertEquals("999 KB", Formatters.bytes(999_499))
        assertEquals("1 MB", Formatters.bytes(999_999))
        assertEquals("999.9 MB", Formatters.bytes(999_900_000))
        assertEquals("1 GB", Formatters.bytes(999_999_999))
        assertEquals("1 TB", Formatters.bytes(999_999_999_999))
        assertEquals("0 B", Formatters.bytes(-5))
    }

    @Test
    fun shownSpeedFollowsSamplesWithoutJumping() {
        assertEquals(1_000L, Formatters.steadySpeed(0L, 1_000L))
        assertEquals(1_200L, Formatters.steadySpeed(1_000L, 2_000L))
        assertEquals(800L, Formatters.steadySpeed(1_000L, 0L))
        assertEquals(1_000L, Formatters.steadySpeed(1_000L, -1L))
    }

    @Test
    fun durationsAndDownloadLabels() {
        assertEquals("15 min", Formatters.ttlMinutes(15))
        assertEquals("12 hours", Formatters.ttlMinutes(720))
        assertEquals("7 days", Formatters.ttlMinutes(7 * 24 * 60))
        assertEquals("1 download", Formatters.downloadsLabel(1))
        assertEquals("5 downloads", Formatters.downloadsLabel(5))
        assertEquals("No limit", Formatters.downloadsLabel(Formatters.UNLIMITED_DOWNLOADS))
    }
}

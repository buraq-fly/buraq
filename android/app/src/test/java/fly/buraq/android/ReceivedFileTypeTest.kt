// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android

import fly.buraq.android.platform.ReceivedFileType
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ReceivedFileTypeTest {
    private val known = mapOf(
        "jpg" to "image/jpeg",
        "pdf" to "application/pdf",
        "apk" to "application/vnd.android.package-archive",
    )

    private fun typeOf(name: String) = ReceivedFileType.of(name) { known[it] }

    @Test
    fun theTypeFollowsTheNamePeopleSee() {
        assertEquals("image/jpeg", typeOf("photo.jpg"))
        assertEquals("image/jpeg", typeOf("PHOTO.JPG"))
        assertEquals("application/vnd.android.package-archive", typeOf("photo.jpg.apk"))
        assertEquals("application/pdf", typeOf("report.apk.pdf"))
    }

    @Test
    fun namesWithoutAKnownTypeStayUnknown() {
        listOf("notes", "archive.", "data.zzz", "_.zshenv", "").forEach {
            assertEquals(it, ReceivedFileType.UNKNOWN, typeOf(it))
        }
    }

    @Test
    fun receivedAppsDoNotOpenFromBuraq() {
        assertFalse(ReceivedFileType.opensHere(typeOf("game.apk")))
        assertTrue(ReceivedFileType.opensHere(typeOf("photo.jpg")))
        assertTrue(ReceivedFileType.opensHere(ReceivedFileType.UNKNOWN))
    }
}

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android

import fly.buraq.android.core.readable
import org.junit.Assert.assertEquals
import org.junit.Test
import uniffi.buraq_mobile.MobileException

class ErrorsTest {
    @Test
    fun engineErrorsShowOnlyTheirOwnWords() {
        val error = MobileException.Problem(
            detail = "No connection to Buraq.",
            hint = null,
            cancelled = false,
            passphrase = false,
            missing = false,
            outdated = false,
        )
        assertEquals("No connection to Buraq.", error.readable("Fallback"))
    }

    @Test
    fun emptyMessagesFallBack() {
        assertEquals("Fallback", RuntimeException().readable("Fallback"))
        assertEquals("Fallback", RuntimeException(" ").readable("Fallback"))
        assertEquals("Disk full", RuntimeException("Disk full").readable("Fallback"))
    }

    @Test
    fun systemErrorsNeverReachTheScreen() {
        assertEquals("Fallback", UnsatisfiedLinkError("dlopen failed: library not found").readable("Fallback"))
    }
}

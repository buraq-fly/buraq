// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android

import fly.buraq.android.core.isReceivingLink
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ReceivingLinkTest {
    @Test
    fun onlyThisServicesReceivingLinksOpenByThemselves() {
        val site = "https://s.example.com"
        assertTrue(isReceivingLink("https://s.example.com/t/AAAAAAAAAAAAAAAAAAAAAA#key", site))
        assertTrue(isReceivingLink("HTTPS://S.EXAMPLE.COM/t/AAAAAAAAAAAAAAAAAAAAAA#r.key", site))
        for (other in listOf(
            "http://s.example.com/t/A#key",
            "https://s.example.com:8443/t/A#key",
            "https://s.example.com.evil.test/t/A#key",
            "https://s.example.com@evil.test/t/A#key",
            "https://user@s.example.com/t/A#key",
            "https://evil.test/t/A#key",
            "https://192.168.1.1/t/A#key",
            "https://s.example.com/account#key",
            "buraq://open",
            "ripe otter lamp seven moon chair",
            "",
        )) {
            assertFalse(other, isReceivingLink(other, site))
        }
    }
}

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android

import fly.buraq.android.core.GuideCues
import fly.buraq.android.core.GuideState
import fly.buraq.android.core.GuideStepId
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class GuideStateTest {
    @Test
    fun selectsHighestPriorityAvailableEligibleCue() {
        val state = GuideState(seen = setOf(GuideStepId.SAVED_LINKS), silenced = false, sends = 1)
        val candidates = listOf(
            GuideCues.savedLinks {},
            GuideCues.liveLink(),
            GuideCues.nearbyCode(),
        )
        val winner = GuideCues.pickWinner(
            candidates = candidates,
            state = state,
            availableTargets = setOf("links-tab", "live-share", "nearby-code"),
        )
        assertEquals(GuideStepId.LIVE_LINK, winner?.id)
    }

    @Test
    fun respectsSilencedAndMissingTargets() {
        val active = GuideState(seen = emptySet(), silenced = false, sends = 0)
        assertNull(
            GuideCues.pickWinner(
                candidates = listOf(GuideCues.liveLink()),
                state = active,
                availableTargets = setOf("other-target"),
            ),
        )
        val silenced = GuideState(seen = emptySet(), silenced = true, sends = 2)
        assertTrue(silenced.hasHistory)
        assertFalse(silenced.isEligible(GuideStepId.LIVE_LINK))
        assertNull(
            GuideCues.pickWinner(
                candidates = listOf(GuideCues.liveLink()),
                state = silenced,
                availableTargets = setOf("live-share"),
            ),
        )
    }

    @Test
    fun wireRoundTripCoversEveryStep() {
        for (step in GuideStepId.entries) {
            assertEquals(step, GuideStepId.fromWire(step.wire))
        }
    }
}

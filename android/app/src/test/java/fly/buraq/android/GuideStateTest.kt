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
            GuideCues.deliverSelf(hasProDirectDelivery = false),
            GuideCues.deliverOthers(3),
        )
        val winner = GuideCues.pickWinner(
            candidates = candidates,
            state = state,
            availableTargets = setOf("links-tab", "deliver-inbox"),
        )
        assertEquals(GuideStepId.DELIVER_SELF, winner?.id)
    }

    @Test
    fun respectsSilencedAndMissingTargets() {
        val active = GuideState(seen = emptySet(), silenced = false, sends = 0)
        assertNull(
            GuideCues.pickWinner(
                candidates = listOf(GuideCues.deliverSelf(hasProDirectDelivery = false)),
                state = active,
                availableTargets = setOf("other-target"),
            ),
        )
        val silenced = GuideState(seen = emptySet(), silenced = true, sends = 2)
        assertTrue(silenced.hasHistory)
        assertFalse(silenced.isEligible(GuideStepId.DELIVER_SELF))
        assertNull(
            GuideCues.pickWinner(
                candidates = listOf(GuideCues.deliverSelf(hasProDirectDelivery = false)),
                state = silenced,
                availableTargets = setOf("deliver-inbox"),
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

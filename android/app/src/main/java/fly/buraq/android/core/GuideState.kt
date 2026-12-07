// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.core

import uniffi.buraq_mobile.PlanLimitInfo

enum class GuideStepId(val wire: String) {
    LIVE_LINK("live-link"),
    SAVED_LINKS("saved-links"),
    LINKS_BACKUP("links-backup"),
    LINKS_LOCK("links-lock"),
    NEARBY_CODE("nearby-code"),
    DELIVER_SELF("deliver-self"),
    DELIVER_OTHERS("deliver-others"),
    INBOX_PRIVACY("inbox-privacy"),
    PRO_CONTROLS("pro-controls"),
    GUEST_ACCOUNT("guest-account"),
    PRO_OVERVIEW("pro-overview");

    companion object {
        fun fromWire(value: String): GuideStepId? = entries.firstOrNull { it.wire == value }
    }
}

data class GuideState(
    val seen: Set<GuideStepId> = emptySet(),
    val silenced: Boolean = false,
    val sends: Int = 0,
) {
    val hasHistory: Boolean get() = silenced || seen.isNotEmpty()

    fun isEligible(id: GuideStepId): Boolean = !silenced && id !in seen
}

data class GuideCueSpec(
    val id: GuideStepId,
    val targetId: String,
    val priority: Int,
    val delayMs: Long = 450L,
    val padDp: Float = 8f,
    val eyebrow: String,
    val titlePrefix: String,
    val titleEmphasis: String,
    val titleSuffix: String = "",
    val body: String,
    val actionLabel: String? = null,
    val onAction: (() -> Unit)? = null,
    val dismissLabel: String = "Got it",
)

/**
 * Curated event- and tier-triggered spotlight coaching cues matching Buraq's desktop and web FTUE,
 * tailored to Android's native workflows.
 */
object GuideCues {
    fun pickWinner(
        candidates: Collection<GuideCueSpec>,
        state: GuideState,
        availableTargets: Set<String>,
    ): GuideCueSpec? = candidates
        .asSequence()
        .filter { state.isEligible(it.id) && it.targetId in availableTargets }
        .sortedWith(compareByDescending<GuideCueSpec> { it.priority }.thenBy { it.id.ordinal })
        .firstOrNull()

    fun liveLink(): GuideCueSpec = GuideCueSpec(
        id = GuideStepId.LIVE_LINK,
        targetId = "live-share",
        priority = 15,
        delayMs = 1200L,
        padDp = 10f,
        eyebrow = "Live handoff",
        titlePrefix = "Share it ",
        titleEmphasis = "before",
        titleSuffix = " it finishes.",
        body = "Your link is already live. Anyone who opens it starts downloading as each encrypted piece arrives, without waiting for 100%.",
    )

    fun savedLinks(onOpen: () -> Unit): GuideCueSpec = GuideCueSpec(
        id = GuideStepId.SAVED_LINKS,
        targetId = "links-tab",
        priority = 20,
        delayMs = 450L,
        padDp = 6f,
        eyebrow = "Saved on this phone",
        titlePrefix = "Your active links live ",
        titleEmphasis = "here.",
        body = "Buraq never stores your links on a server. Open Links anytime to copy a link, show a Scan Pass QR, or burn a transfer early.",
        actionLabel = "Open Links",
        onAction = onOpen,
    )

    fun linksBackup(): GuideCueSpec = GuideCueSpec(
        id = GuideStepId.LINKS_BACKUP,
        targetId = "links-backup",
        priority = 25,
        delayMs = 380L,
        padDp = 8f,
        eyebrow = "Keep a copy",
        titlePrefix = "Back up your ",
        titleEmphasis = "links.",
        body = "Because active links stay only on this phone, uninstalling clears them. Export a passphrase-locked .buraq vault file to keep a copy or move to another device.",
    )

    fun linksLock(onOpenSettings: () -> Unit): GuideCueSpec = GuideCueSpec(
        id = GuideStepId.LINKS_LOCK,
        targetId = "account-chip",
        priority = 22,
        delayMs = 420L,
        padDp = 6f,
        eyebrow = "Local privacy",
        titlePrefix = "Lock links on this ",
        titleEmphasis = "phone.",
        body = "Turn on Biometric lock in Settings to require fingerprint, face, or screen lock before opening Your Links.",
        actionLabel = "Open settings",
        onAction = onOpenSettings,
        dismissLabel = "Not now",
    )

    fun nearbyCode(): GuideCueSpec = GuideCueSpec(
        id = GuideStepId.NEARBY_CODE,
        targetId = "nearby-code",
        priority = 10,
        delayMs = 450L,
        padDp = 8f,
        eyebrow = "Same Wi-Fi",
        titlePrefix = "Skip the internet with ",
        titleEmphasis = "Nearby.",
        body = "Anyone on your Wi-Fi can enter these six words in Buraq to pull the file straight from this phone, end-to-end encrypted and without spending a download.",
    )

    fun deliverSelf(hasProDirectDelivery: Boolean): GuideCueSpec = GuideCueSpec(
        id = GuideStepId.DELIVER_SELF,
        targetId = "deliver-inbox",
        priority = 12,
        delayMs = 450L,
        padDp = 6f,
        eyebrow = "Your devices",
        titlePrefix = "Send straight to your ",
        titleEmphasis = "inbox.",
        body = if (hasProDirectDelivery) {
            "Choose My devices to beam this sealed link to your other signed-in browsers or computers. With Pro, you can deliver directly to other people's @handles too."
        } else {
            "Choose My devices to beam this sealed link to your other signed-in browsers or computers. No link to paste into a chat."
        },
    )

    fun deliverOthers(maxRecipients: Int): GuideCueSpec = GuideCueSpec(
        id = GuideStepId.DELIVER_OTHERS,
        targetId = "deliver-inbox",
        priority = 12,
        delayMs = 450L,
        padDp = 6f,
        eyebrow = "Pro · Direct delivery",
        titlePrefix = "Deliver straight to any ",
        titleEmphasis = "inbox.",
        body = "Add up to $maxRecipients Buraq @handles or My devices and the sealed link lands right in their Inbox alongside the share link.",
    )

    fun inboxPrivacy(): GuideCueSpec = GuideCueSpec(
        id = GuideStepId.INBOX_PRIVACY,
        targetId = "inbox-privacy",
        priority = 15,
        delayMs = 420L,
        padDp = 8f,
        eyebrow = "Inbox privacy",
        titlePrefix = "You decide who ",
        titleEmphasis = "lands here.",
        body = "First-time senders wait quietly in Requests without alerting you. Open Privacy & devices to change who can reach you, verify safety numbers, or revoke a device.",
    )

    fun proControls(
        maxTransferBytes: Long,
        maxTtlMinutes: Int,
        unlimitedDownloads: Boolean,
    ): GuideCueSpec = GuideCueSpec(
        id = GuideStepId.PRO_CONTROLS,
        targetId = "ticket-fields",
        priority = 9,
        delayMs = 480L,
        padDp = 8f,
        eyebrow = "Unlocked with Pro",
        titlePrefix = if (unlimitedDownloads) "Longer links, " else "All Pro limits ",
        titleEmphasis = if (unlimitedDownloads) "no download cap." else "open.",
        body = if (unlimitedDownloads) {
            "Your Pro plan opens transfers up to ${Formatters.bytes(maxTransferBytes)}, links up to ${Formatters.ttlMinutes(maxTtlMinutes)}, and No limit downloads whenever you need it."
        } else {
            "Your Pro plan opens transfers up to ${Formatters.bytes(maxTransferBytes)} and links up to ${Formatters.ttlMinutes(maxTtlMinutes)} right from these controls."
        },
    )

    fun guestAccount(free: PlanLimitInfo, onOpen: () -> Unit): GuideCueSpec = GuideCueSpec(
        id = GuideStepId.GUEST_ACCOUNT,
        targetId = "account-chip",
        priority = 11,
        delayMs = 480L,
        padDp = 6f,
        eyebrow = "Free account",
        titlePrefix = "Keep links open longer, ",
        titleEmphasis = "for free.",
        body = "Create a passkey account (no email or password) for links up to ${Formatters.ttlMinutes(free.maxTtlMinutes.toInt())}, ${Formatters.downloadsLabel(free.maxDownloads.toInt()).lowercase()}, and your own encrypted Buraq inbox.",
        actionLabel = "Open Account",
        onAction = onOpen,
        dismissLabel = "Not now",
    )

    fun proOverview(pro: PlanLimitInfo, nearCap: Boolean, onExplore: () -> Unit): GuideCueSpec {
        val extras = if (pro.maxDownloads.toInt() >= Formatters.UNLIMITED_DOWNLOADS) {
            ", unlimited downloads, and direct inbox delivery"
        } else {
            ", and direct inbox delivery"
        }
        return GuideCueSpec(
            id = GuideStepId.PRO_OVERVIEW,
            targetId = "account-chip",
            priority = if (nearCap) 14 else 8,
            delayMs = 480L,
            padDp = 6f,
            eyebrow = "Buraq Pro",
            titlePrefix = if (nearCap) "Need more room to " else "Pro pays for the ",
            titleEmphasis = if (nearCap) "send?" else "servers.",
            body = "Pro keeps Buraq free and ad-free, and opens transfers up to ${Formatters.bytes(pro.maxTransferBytes.toLong())}, links up to ${Formatters.ttlMinutes(pro.maxTtlMinutes.toInt())}$extras.",
            actionLabel = "Explore Pro",
            onAction = onExplore,
            dismissLabel = "Not now",
        )
    }
}

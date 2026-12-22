// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.core

import uniffi.buraq_mobile.PlanLimitInfo

enum class GuideStepId(val wire: String) {
    SAVED_LINKS("saved-links"),
    LINKS_BACKUP("links-backup"),
    LINKS_LOCK("links-lock"),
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
    val title: String,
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

    fun savedLinks(onOpen: () -> Unit): GuideCueSpec = GuideCueSpec(
        id = GuideStepId.SAVED_LINKS,
        targetId = "links-tab",
        priority = 20,
        delayMs = 450L,
        padDp = 6f,
        title = "Your active links live here",
        body = "Buraq never stores your links on a server. Open Links to copy one, show its code, or burn it early.",
        actionLabel = "Open Links",
        onAction = onOpen,
    )

    fun linksBackup(): GuideCueSpec = GuideCueSpec(
        id = GuideStepId.LINKS_BACKUP,
        targetId = "links-backup",
        priority = 25,
        delayMs = 380L,
        padDp = 8f,
        title = "Back up your links",
        body = "Links are kept only on this phone, so uninstalling the app loses them. Save a file locked with a passphrase to keep a copy or move to another device.",
    )

    fun linksLock(onOpenSettings: () -> Unit): GuideCueSpec = GuideCueSpec(
        id = GuideStepId.LINKS_LOCK,
        targetId = "account-chip",
        priority = 22,
        delayMs = 420L,
        padDp = 6f,
        title = "Lock links on this phone",
        body = "Turn on Biometric lock in Settings to require fingerprint, face, or screen lock before opening Your Links.",
        actionLabel = "Open settings",
        onAction = onOpenSettings,
        dismissLabel = "Not now",
    )

    fun deliverSelf(hasProDirectDelivery: Boolean): GuideCueSpec = GuideCueSpec(
        id = GuideStepId.DELIVER_SELF,
        targetId = "deliver-inbox",
        priority = 12,
        delayMs = 450L,
        padDp = 6f,
        title = "Send straight to your inbox",
        body = if (hasProDirectDelivery) {
            "Choose My devices and the link also lands, sealed, on your other phones, browsers and computers. With Pro it can go to other people's @handles too."
        } else {
            "Choose My devices and the link also lands, sealed, on your other phones, browsers and computers. Nothing to paste into a chat."
        },
    )

    fun deliverOthers(maxRecipients: Int): GuideCueSpec = GuideCueSpec(
        id = GuideStepId.DELIVER_OTHERS,
        targetId = "deliver-inbox",
        priority = 12,
        delayMs = 450L,
        padDp = 6f,
        title = "Deliver straight to any inbox",
        body = "Add up to $maxRecipients Buraq @handles or My devices and the sealed link lands right in their Inbox alongside the share link.",
    )

    fun inboxPrivacy(): GuideCueSpec = GuideCueSpec(
        id = GuideStepId.INBOX_PRIVACY,
        targetId = "inbox-privacy",
        priority = 15,
        delayMs = 420L,
        padDp = 8f,
        title = "You decide who lands here",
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
        title = if (unlimitedDownloads) "Longer links, no download limit" else "All your Pro limits are open",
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
        title = "Keep links open longer, for free",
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
            title = if (nearCap) "Need more room?" else "Pro pays for the servers",
            body = "Pro keeps Buraq free and ad-free, and opens transfers up to ${Formatters.bytes(pro.maxTransferBytes.toLong())}, links up to ${Formatters.ttlMinutes(pro.maxTtlMinutes.toInt())}$extras.",
            actionLabel = "Explore Pro",
            onAction = onExplore,
            dismissLabel = "Not now",
        )
    }
}

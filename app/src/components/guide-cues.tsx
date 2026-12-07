// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
// Curated copy and trigger metadata for every event- and tier-triggered walkthrough cue across web and desktop.

import { downloadsCount, isUnlimited } from '../lib/downloads';
import { gbText, type Terms } from '../lib/plans';
import type { GuideCueSpec } from './Guide';

export function liveLinkCue(): GuideCueSpec {
  return {
    id: 'live-link',
    target: '[data-tour="live-share"]',
    priority: 15,
    delayMs: 1400,
    pad: { x: 14, y: 12 },
    side: 'bottom',
    eyebrow: 'Live handoff',
    title: (
      <>
        Share it <em>before</em> it finishes.
      </>
    ),
    body: 'Your link is already live and copied. Anyone who opens it starts downloading as each encrypted piece arrives, without waiting for 100%.',
    completeAfterVisibleMs: 1200,
  };
}

export function savedLinksCue(kind: 'web' | 'desktop', onOpen: () => void): GuideCueSpec {
  return {
    id: 'saved-links',
    target: kind === 'web' ? '[data-tour="transfers-button"]' : '[data-tour="links-tab"]',
    priority: 20,
    delayMs: 450,
    pad: 8,
    side: 'bottom',
    eyebrow: kind === 'web' ? 'Saved in this browser' : 'Saved on this computer',
    title: (
      <>
        Your active links live <em>here.</em>
      </>
    ),
    body:
      kind === 'web'
        ? 'Buraq never stores your links on a server. Open this drawer anytime to copy a link, show its QR code, or close it early.'
        : 'Buraq never stores your links on a server. Open Links anytime to copy a link, check downloads left, resume an upload, or close it early.',
    action: {
      label: kind === 'web' ? 'Open transfers' : 'Open Links',
      run: onOpen,
    },
    completeOnTargetClick: true,
  };
}

export function linksBackupCue(): GuideCueSpec {
  return {
    id: 'links-backup',
    target: '[data-tour="links-backup"]',
    priority: 25,
    delayMs: 380,
    pad: { x: 14, y: 12 },
    side: 'left',
    eyebrow: 'Keep a copy',
    title: (
      <>
        Back up your <em>links.</em>
      </>
    ),
    body: 'Because these links stay only in this browser, clearing site data wipes them. Save a passphrase-locked .buraq file to move them to another computer or keep them safe.',
  };
}

export function linksLockCue(): GuideCueSpec {
  return {
    id: 'links-lock',
    target: '[data-tour="links-lock"]',
    priority: 25,
    delayMs: 360,
    pad: 10,
    side: 'top',
    eyebrow: 'Local privacy',
    title: (
      <>
        Lock links on this <em>computer.</em>
      </>
    ),
    body: 'On a shared machine, guard saved links with a passphrase. They lock again as soon as you leave this tab, while new sends still save normally.',
  };
}

export function nearbyCodeCue(): GuideCueSpec {
  return {
    id: 'nearby-code',
    target: '[data-tour="nearby-code"]',
    priority: 10,
    delayMs: 450,
    pad: 10,
    side: 'top',
    eyebrow: 'Same Wi-Fi',
    title: (
      <>
        Skip the internet with <em>Nearby.</em>
      </>
    ),
    body: 'Anyone on your Wi-Fi can type these six words into Buraq to pull the file straight from this computer, encrypted end-to-end and without using a download.',
  };
}

/** Shown once someone has a Free account: introduces sending directly to their own devices. */
export function deliverSelfCue(proInboxCount: number): GuideCueSpec {
  return {
    id: 'deliver-self',
    target: '[data-tour="deliver-inbox"]',
    priority: 12,
    delayMs: 450,
    pad: { x: 16, y: 12 },
    side: 'top',
    eyebrow: 'Your devices',
    title: (
      <>
        Send straight to your <em>inbox.</em>
      </>
    ),
    body:
      proInboxCount > 0
        ? 'Choose My devices to beam this sealed link to your other signed-in browsers or computers. With Pro, you can deliver directly to other people’s @handles too.'
        : 'Choose My devices to beam this sealed link to your other signed-in browsers or computers. No link to paste into a chat.',
  };
}

/** Delayed until the user has Pro: introduces direct encrypted delivery to other people's handles. */
export function deliverOthersCue(maxRecipients: number): GuideCueSpec {
  return {
    id: 'deliver-others',
    target: '[data-tour="deliver-inbox"]',
    priority: 12,
    delayMs: 450,
    pad: { x: 16, y: 12 },
    side: 'top',
    eyebrow: 'Pro · Direct delivery',
    title: (
      <>
        Deliver straight to any <em>inbox.</em>
      </>
    ),
    body: `Add up to ${maxRecipients} Buraq @handles or My devices and the sealed link lands right in their Inbox, alongside the share link.`,
  };
}

/** Delayed until the user is signed in and opens their Inbox for the first time. */
export function inboxPrivacyCue(): GuideCueSpec {
  return {
    id: 'inbox-privacy',
    target: '[data-tour="inbox-privacy"]',
    priority: 15,
    delayMs: 420,
    pad: 8,
    side: 'bottom',
    eyebrow: 'Inbox privacy',
    title: (
      <>
        You decide who <em>lands here.</em>
      </>
    ),
    body: 'First-time senders wait quietly in Requests without alerting you. Open Privacy & devices to change who can reach you, verify safety numbers, or revoke a device.',
    completeOnTargetClick: true,
  };
}

/** Delayed until the user is on Pro: highlights their unlocked transfer size, expiry, and unlimited downloads. */
export function proControlsCue({
  maxSizeText,
  maxTtlText,
  unlimitedDownloads,
}: {
  maxSizeText: string;
  maxTtlText: string;
  unlimitedDownloads: boolean;
}): GuideCueSpec {
  return {
    id: 'pro-controls',
    target: '[data-tour="ticket-fields"]',
    priority: 9,
    delayMs: 480,
    pad: { x: 18, y: 14 },
    side: 'bottom',
    eyebrow: 'Unlocked with Pro',
    title: unlimitedDownloads ? (
      <>
        Longer links, <em>no download cap.</em>
      </>
    ) : (
      <>
        All Pro limits <em>open.</em>
      </>
    ),
    body: unlimitedDownloads
      ? `Your Pro plan opens transfers up to ${maxSizeText}, links lasting up to ${maxTtlText}, and No limit in Admits whenever you need it.`
      : `Your Pro plan opens transfers up to ${maxSizeText} and links lasting up to ${maxTtlText} right from these controls.`,
  };
}

/** Shown to returning Guests once they have already sent a link: introduces a passkey-only Free account. */
export function guestAccountCue({
  kind,
  free,
  onOpen,
}: {
  kind: 'web' | 'desktop';
  free: Terms;
  onOpen: () => void;
}): GuideCueSpec {
  const days = `${free.days} day${free.days === 1 ? '' : 's'}`;
  const downloads = downloadsCount(free.downloads).toLowerCase();
  return {
    id: 'guest-account',
    target: kind === 'web' ? '[data-tour="account-button"]' : '[data-tour="account-tab"]',
    priority: 11,
    delayMs: 480,
    pad: 8,
    side: 'bottom',
    eyebrow: 'Free account',
    title: (
      <>
        Keep links open longer, <em className="lean">for free.</em>
      </>
    ),
    body: `Create a passkey account (no email or password) for links up to ${days}, ${downloads} downloads per link, and your own encrypted Buraq inbox.`,
    action: {
      label: kind === 'web' ? 'Create account' : 'Open Account',
      run: onOpen,
    },
    dismissLabel: 'Not now',
    completeOnTargetClick: true,
  };
}

/** Shown once to people not on Pro when selecting a transfer near their limit or after a couple of sends. */
export function proOverviewCue({
  pro,
  nearCap,
  onExplore,
}: {
  pro: Terms;
  nearCap: boolean;
  onExplore: () => void;
}): GuideCueSpec {
  const extras: string[] = [];
  if (isUnlimited(pro.downloads)) extras.push('unlimited downloads');
  if (pro.inbox > 0) extras.push(`direct delivery to up to ${pro.inbox} inboxes`);
  const tail = extras.length ? ', ' + extras.join(' and ') : '';
  return {
    id: 'pro-overview',
    target: '[data-tour="pro-button"]',
    priority: nearCap ? 14 : 8,
    delayMs: 480,
    pad: 8,
    side: 'bottom',
    eyebrow: 'Buraq Pro',
    title: nearCap ? (
      <>
        Need more room to <em>send?</em>
      </>
    ) : (
      <>
        Pro pays for the <em>servers.</em>
      </>
    ),
    body: `Pro keeps Buraq free and ad-free, and opens transfers up to ${gbText(pro.size)}, links up to ${pro.days} days${tail}.`,
    action: {
      label: 'Explore Pro',
      run: onExplore,
    },
    dismissLabel: 'Not now',
    completeOnTargetClick: true,
  };
}

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.

/**
 * A message in the sender's own mail app with the link filled in. Buraq never sees who it goes
 * to: the address is typed there, not here.
 */
export function mailHref(link: string, locked: boolean): string {
  const body = [
    'I sent you something with Buraq. Open this link to download it:',
    '',
    link,
    '',
    locked
      ? 'It also needs a passphrase. I’ll send you that separately.'
      : 'It’s encrypted end to end, so only this link opens it.',
  ].join('\n');
  return `mailto:?subject=${encodeURIComponent('A file for you')}&body=${encodeURIComponent(body)}`;
}

/** Shown on the button, because the mail provider keeps a copy of the link it carries. */
export function mailHint(locked: boolean): string {
  return locked
    ? 'Email the link. Send the passphrase another way, like a message or a call.'
    : 'Email the link. Your mail provider keeps a copy, so for anything private, add a passphrase and send it another way.';
}

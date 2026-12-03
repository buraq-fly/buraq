// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { useState } from 'react';
import { MonitorSmartphone, X } from 'lucide-react';
import { type AccountProfile } from '../lib/api';
import { logout } from '../lib/logout';

/**
 * Buraq on someone's computer (desktop app or command line) opened this page for its account,
 * and passed the account's name in the address fragment, which never leaves the browser. If this
 * browser is signed in as someone else, or not at all, say so before anything is changed in the
 * wrong account.
 */
export function readExpectedAccount(): string | null {
  const match = /(?:^#|&)for=([a-z0-9._-]{3,32})(?:&|$)/i.exec(location.hash);
  if (!match) return null;
  // Take it out of the address, so a reload or a shared address does not carry it along.
  history.replaceState(history.state, '', location.pathname + location.search);
  return match[1].toLowerCase();
}

export function OtherAccount({
  expected,
  profile,
  onSignedOut,
  onDismiss,
}: {
  expected: string;
  profile: AccountProfile | null;
  onSignedOut: () => void;
  onDismiss: () => void;
}) {
  const [busy, setBusy] = useState(false);
  if (profile && profile.username.toLowerCase() === expected) return null;
  return (
    <div className="other-account" role="alert">
      <MonitorSmartphone size={20} aria-hidden="true" />
      <p>
        {profile ? (
          <>
            This browser is signed in as <strong>{profile.username}</strong>, but Buraq on your computer uses{' '}
            <strong>{expected}</strong>. Anything you change here applies to <strong>{profile.username}</strong>.
          </>
        ) : (
          <>
            Buraq on your computer uses <strong>{expected}</strong>. Sign in here as <strong>{expected}</strong> to
            manage that account.
          </>
        )}
      </p>
      {profile && (
        <button
          type="button"
          className="plain"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            try {
              await logout();
              onSignedOut();
            } finally {
              setBusy(false);
            }
          }}
        >
          {busy ? 'Signing out…' : `Sign out to use ${expected}`}
        </button>
      )}
      <button type="button" className="icon-button" aria-label="Dismiss" onClick={onDismiss}>
        <X size={17} />
      </button>
    </div>
  );
}

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { useMemo } from 'react';
import { Inbox } from '../inbox/Inbox';
import { deliveryReach } from '../inbox/model';
import { useInboxEvents } from '../inbox/queries';
import { desktopSource } from './inbox-source';
import type { Account } from './api';

/** The Inbox tab: the shared inbox, fed by the native side. */
export function InboxPane({
  account,
  active,
  settings,
  onSettings,
  onAccount,
  onReceive,
  onCount,
  onSendToSelf,
}: {
  account: Account | null;
  active: boolean;
  settings: boolean;
  onSettings: (open: boolean) => void;
  onAccount: () => void;
  onReceive: (link: string) => void;
  onCount: (n: number) => void;
  onSendToSelf: () => void;
}) {
  const handle = account?.username;
  const source = useMemo(() => (handle ? desktopSource(handle, onReceive) : null), [handle, onReceive]);
  useInboxEvents(source);
  return (
    <div className="d-inbox">
      <Inbox
        source={source}
        active={active}
        handle={account?.username}
        settings={settings}
        onSettings={onSettings}
        onCount={onCount}
        onSignIn={onAccount}
        onSendToSelf={deliveryReach(account).max > 0 ? onSendToSelf : undefined}
      />
    </div>
  );
}

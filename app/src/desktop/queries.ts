// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { queryOptions } from '@tanstack/react-query';
import { desktop } from './api';

export const desktopAccount = queryOptions({ queryKey: ['desktop', 'session'], queryFn: desktop.account });
export const desktopUpdate = queryOptions({ queryKey: ['desktop', 'update'], queryFn: desktop.checkUpdate });
export const desktopLinkCount = queryOptions({ queryKey: ['desktop', 'link-count'], queryFn: desktop.linkCount });
// The native command owns the unlocked key. Finish any change to its access before reading it.
let savedLinksAccess = Promise.resolve();
export function changeSavedLinksAccess(change: () => Promise<void>) {
  const next = savedLinksAccess.then(change);
  savedLinksAccess = next.catch(() => {});
  return next;
}

export const desktopLinks = queryOptions({
  queryKey: ['desktop', 'links'],
  queryFn: async () => {
    await savedLinksAccess;
    return desktop.links();
  },
  gcTime: 0,
});

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { QueryClient } from '@tanstack/react-query';

export function createQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        // The web transport already retries dropped connections. Native commands and local
        // reads must still run when the WebView reports that it is offline.
        retry: false,
        networkMode: 'always',
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
      },
      mutations: {
        retry: false,
        networkMode: 'always',
        gcTime: 0,
      },
    },
  });
}

// Account-bound data is memory-only and must not outlive a change of session.
export const accountQueries = ['account-data'] as const;

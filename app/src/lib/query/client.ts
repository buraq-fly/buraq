// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
// The one cache for everything the server (or, in the desktop window, the native side) owns.
// Written against @tanstack/react-query 5.108.7; see docs/framework/react/guides at that tag.
import { MutationCache, QueryCache, QueryClient, focusManager } from '@tanstack/react-query';
import { ApiClientError, temporary } from '../api';

declare module '@tanstack/react-query' {
  interface Register {
    // Errors come from fetch (ApiClientError), from the desktop's Rust side (a plain Problem
    // object) or from code that throws strings. Nothing pretends they are all `Error`.
    defaultError: unknown;
  }
}

/** Two more tries for a busy or restarting server. `request` already retries dropped connections. */
const MAX_RETRIES = 2;

/**
 * Retried: a busy server, rate limiting or a gateway being restarted. Not retried: anything the
 * person has to act on (signed out, not found, invalid), a dropped connection (already retried by
 * `request`, and better answered by refetching when the browser says it is back online) and every
 * desktop Problem, which Rust already retried where it made sense.
 */
export function shouldRetry(failureCount: number, error: unknown): boolean {
  return failureCount < MAX_RETRIES && temporary(error) && (error as ApiClientError).status !== 0;
}

/** Honours `Retry-After` when the server sends one, else backs off: 1 s, 2 s, at most 30 s. */
export function retryDelay(failureCount: number, error: unknown): number {
  if (error instanceof ApiClientError && error.retryAfter) return Math.min(error.retryAfter * 1000, 30_000);
  return Math.min(1000 * 2 ** failureCount, 30_000);
}

export function createQueryClient({ desktop = false }: { desktop?: boolean } = {}) {
  return new QueryClient({
    queryCache: new QueryCache(),
    mutationCache: new MutationCache(),
    defaultOptions: {
      queries: {
        retry: shouldRetry,
        retryDelay,
        // Run the first attempt even when the browser reports offline: `request` fails fast with a
        // clear "Couldn't reach Buraq" error, so screens show an offline state instead of a spinner
        // that waits forever. Retries still pause offline and the query refetches on reconnect.
        networkMode: 'offlineFirst',
        // Short enough that coming back to the window shows fresh data, long enough that several
        // screens mounting at once share one request.
        staleTime: 5_000,
        // The desktop window refetches when it is focused again, as it always did. The web app
        // only refetches what each query opts into below, so a tab switch costs no requests.
        refetchOnWindowFocus: desktop,
      },
      mutations: {
        // A mutation is something the person did. It runs now or fails now with a message;
        // it never waits silently for the network or repeats on its own.
        networkMode: 'always',
        retry: 0,
      },
    },
  });
}

/**
 * The desktop window rarely changes visibility, but it gains and loses focus all the time, which is
 * when a sign-in in the browser or a plan change shows up. Listen to both.
 * See guides/window-focus-refetching.md, "focusManager.setEventListener".
 */
export function followWindowFocus() {
  focusManager.setEventListener((handleFocus) => {
    const visibility = () => handleFocus(document.visibilityState === 'visible');
    const focus = () => handleFocus(true);
    const blur = () => handleFocus(false);
    window.addEventListener('visibilitychange', visibility, false);
    window.addEventListener('focus', focus, false);
    window.addEventListener('blur', blur, false);
    return () => {
      window.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('focus', focus);
      window.removeEventListener('blur', blur);
    };
  });
}

/** A message people can read, whatever was thrown. */
export function errorText(error: unknown, fallback = 'Something went wrong. Check your connection and try again.'): string {
  if (error instanceof Error && error.message) return error.message;
  if (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string' && error.message) {
    return error.message;
  }
  if (typeof error === 'string' && error) return error;
  return fallback;
}

/** True when the request never reached the server: offline, DNS, a dropped connection, a timeout. */
export function unreachable(error: unknown): boolean {
  return error instanceof ApiClientError && error.status === 0;
}

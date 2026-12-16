// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
// The one cache for everything the server (or, in the desktop window, the native side) owns.
// Written against @tanstack/react-query 5.108.7; see docs/framework/react/guides at that tag.
import { MutationCache, QueryCache, QueryClient, focusManager, onlineManager } from '@tanstack/react-query';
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
 * Longest wait before a retry. Screens wait on a retrying query as if it were still loading, so a
 * server asking for a longer pause gets an error the person can act on (Try again) instead of a
 * loading screen that lasts as long as the server says.
 */
const MAX_RETRY_DELAY_MS = 5_000;

/**
 * Retried: a busy server, rate limiting or a gateway being restarted. Not retried: anything the
 * person has to act on (signed out, not found, invalid), a dropped connection (already retried by
 * `request`, and better answered by refetching when the browser says it is back online) and every
 * desktop Problem, which Rust already retried where it made sense.
 */
export function shouldRetry(failureCount: number, error: unknown): boolean {
  if (failureCount >= MAX_RETRIES || !temporary(error) || (error as ApiClientError).status === 0) return false;
  // A server that asks for a longer pause than we are willing to hold a screen for is not asked
  // again early: that would only add load while it is struggling.
  return !(error instanceof ApiClientError && error.retryAfter && error.retryAfter * 1000 > MAX_RETRY_DELAY_MS);
}

/** Honours `Retry-After` when the server sends one, else backs off: 1 s, then 2 s. */
export function retryDelay(failureCount: number, error: unknown): number {
  if (error instanceof ApiClientError && error.retryAfter) return Math.min(error.retryAfter * 1000, MAX_RETRY_DELAY_MS);
  return Math.min(1000 * 2 ** failureCount, MAX_RETRY_DELAY_MS);
}

export function createQueryClient() {
  // React Query assumes it starts online and only reacts to a change. A page opened with no
  // connection gets no 'offline' event, so its later 'online' event would not count as a change
  // and nothing would refetch. Start from what the browser actually reports.
  // See packages/query-core/src/onlineManager.ts at 5.108.7.
  if (typeof navigator !== 'undefined') onlineManager.setOnline(navigator.onLine);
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
        // Nothing refetches on focus unless its query opts in. The web app and the desktop window
        // each opt in exactly the data they refreshed on focus before React Query, so switching
        // windows costs the backend no more than it did.
        refetchOnWindowFocus: false,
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
 * The desktop window rarely changes visibility, but it gains focus all the time, which is when a
 * sign-in in the browser or a plan change shows up, so a window focus counts as a focus event too.
 * Losing focus is deliberately not reported: React Query pauses refetchInterval polling while
 * unfocused, and a visible Buraq window behind another app must keep polling (link downloads), as
 * it did before. Calling handleFocus() with no argument re-reads document visibility and notifies,
 * so only a hidden window counts as unfocused.
 * See guides/window-focus-refetching.md, "focusManager.setEventListener", and focusManager.ts.
 */
export function followWindowFocus() {
  focusManager.setEventListener((handleFocus) => {
    const listener = () => handleFocus();
    window.addEventListener('visibilitychange', listener, false);
    window.addEventListener('focus', listener, false);
    return () => {
      window.removeEventListener('visibilitychange', listener);
      window.removeEventListener('focus', listener);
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

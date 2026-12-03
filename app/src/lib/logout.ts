// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { request } from './api';

/**
 * Signs this browser out. Its inbox key stays on this browser, so signing back in opens the same
 * inbox: earlier messages still open and people who verified this device still reach it. Removing
 * the browser from the inbox's device list is what deletes the key.
 */
export function logout(): Promise<void> {
  return request('/v1/auth/logout', { method: 'POST' });
}

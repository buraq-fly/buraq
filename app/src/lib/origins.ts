// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
const local =
  location.hostname === 'localhost' ||
  location.hostname === '127.0.0.1' ||
  location.hostname.endsWith('.localhost');
const base = local ? 'buraq.localhost' : location.hostname.replace(/^(app|s)\./, '');
const scheme = local ? 'http:' : 'https:';
export const senderOrigin = import.meta.env.VITE_APP_URL || `${scheme}//app.${base}`;
export const receiveOrigin = import.meta.env.VITE_RECEIVE_URL || `${scheme}//s.${base}`;
export const apiOrigin = import.meta.env.VITE_API_BASE || `${scheme}//api.${base}`;
export const marketingOrigin = import.meta.env.VITE_MARKETING_URL || `${scheme}//${base}`;
/** Where this build's source is published. A modified build serving people must point at its own. */
export const sourceUrl = import.meta.env.VITE_SOURCE_URL || 'https://github.com/buraq-fly/buraq';
export const receiving =
  location.hostname === new URL(receiveOrigin).hostname || location.hostname === 's.localhost';

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.

/**
 * Whether what someone typed reads as words rather than a link: a nearby code. Only a shape
 * check for what to show; the apps check the words themselves.
 */
export function looksLikeCode(text: string): boolean {
  return /^\s*[a-z]+(?:[\s\-.,]+[a-z]+){2,}\s*$/i.test(text);
}

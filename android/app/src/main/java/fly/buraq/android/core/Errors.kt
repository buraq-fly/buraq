// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.core

import uniffi.buraq_mobile.MobileException

/**
 * What to show a person when something fails. The generated exception's own `message` lists every
 * field of the error ("detail=…, hint=…"), so it must never reach the screen. Neither may the text
 * of an [Error], such as a missing library, which is written for developers.
 */
fun Throwable.readable(fallback: String): String = when (this) {
    is MobileException.Problem -> detail.ifBlank { fallback }
    is Error -> fallback
    else -> message?.takeIf { it.isNotBlank() } ?: fallback
}

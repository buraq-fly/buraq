// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.core

import java.net.URI

/** Whether [link] opens a transfer on the receiving site at [receiveUrl], such as `https://s.example`. */
fun isReceivingLink(link: String, receiveUrl: String): Boolean {
    val site = runCatching { URI(receiveUrl) }.getOrNull() ?: return false
    val uri = runCatching { URI(link) }.getOrNull() ?: return false
    return uri.scheme.equals(site.scheme, ignoreCase = true) &&
        site.host != null &&
        uri.host.equals(site.host, ignoreCase = true) &&
        uri.port == site.port &&
        uri.rawUserInfo == null &&
        uri.rawPath.orEmpty().startsWith("/t/")
}

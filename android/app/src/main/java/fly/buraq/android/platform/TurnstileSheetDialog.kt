// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.platform

import android.annotation.SuppressLint
import android.graphics.Color
import android.net.Uri
import android.view.ViewGroup
import android.webkit.JavascriptInterface
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import fly.buraq.android.BuildConfig
import fly.buraq.android.ui.theme.BuraqThemeTokens

/**
 * Isolated, ephemeral native Android WebView bottom sheet for Cloudflare Turnstile.
 * Loads only our dedicated top-level HTTPS integration page (never mixed into the Compose UI),
 * destroys the WebView immediately on token receipt or dismissal, and offers a browser fallback.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun TurnstileBottomSheet(
    action: String,
    darkTheme: Boolean,
    onToken: (String) -> Unit,
    onFallbackBrowser: () -> Unit,
    onDismiss: () -> Unit,
) {
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    var loadFailed by remember { mutableStateOf(false) }
    var settled by remember { mutableStateOf(false) }
    var webViewRef by remember { mutableStateOf<WebView?>(null) }

    fun finishToken(token: String) {
        if (settled) return
        settled = true
        onToken(token)
    }

    fun finishFallback() {
        if (settled) return
        settled = true
        onFallbackBrowser()
    }

    fun finishDismiss() {
        if (settled) return
        settled = true
        onDismiss()
    }

    val targetUrl = remember(action, darkTheme) {
        val base = BuildConfig.BURAQ_MARKETING_URL.trimEnd('/')
        Uri.parse("$base/integrations/human-app")
            .buildUpon()
            .appendQueryParameter("action", action)
            .appendQueryParameter("theme", if (darkTheme) "dark" else "light")
            .build()
            .toString()
    }
    val allowedHost = remember { Uri.parse(BuildConfig.BURAQ_MARKETING_URL).host.orEmpty() }

    DisposableEffect(Unit) {
        onDispose {
            webViewRef?.let { wv ->
                wv.removeJavascriptInterface("BuraqHumanBridge")
                wv.stopLoading()
                wv.loadUrl("about:blank")
                wv.clearHistory()
                wv.destroy()
            }
            webViewRef = null
            if (!settled) {
                settled = true
                onDismiss()
            }
        }
    }

    ModalBottomSheet(
        onDismissRequest = ::finishDismiss,
        sheetState = sheetState,
        containerColor = BuraqThemeTokens.colors.surface,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .padding(horizontal = 20.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text(
                text = "Quick human check",
                style = MaterialTheme.typography.titleLarge,
                color = BuraqThemeTokens.colors.ink,
            )
            Text(
                text = "Confirm you are a person to create this link. Signed-in accounts skip this after their first week.",
                style = MaterialTheme.typography.bodyMedium,
                color = BuraqThemeTokens.colors.muted,
            )

            AndroidView(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(110.dp),
                factory = { ctx ->
                    createIsolatedTurnstileWebView(
                        context = ctx,
                        url = targetUrl,
                        allowedHost = allowedHost,
                        dark = darkTheme,
                        onToken = ::finishToken,
                        onError = { loadFailed = true },
                    ).also { webViewRef = it }
                },
            )

            if (loadFailed) {
                Text(
                    text = "Verification could not finish inside the app. Use your browser instead.",
                    style = MaterialTheme.typography.bodySmall,
                    color = BuraqThemeTokens.colors.error,
                )
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                TextButton(onClick = ::finishFallback) {
                    Text("Verify in browser instead", maxLines = 1, softWrap = false)
                }
                TextButton(onClick = ::finishDismiss) {
                    Text("Cancel", maxLines = 1, softWrap = false)
                }
            }
            Spacer(Modifier.height(8.dp))
        }
    }
}

@SuppressLint("SetJavaScriptEnabled")
private fun createIsolatedTurnstileWebView(
    context: android.content.Context,
    url: String,
    allowedHost: String,
    dark: Boolean,
    onToken: (String) -> Unit,
    onError: () -> Unit,
): WebView {
    val wv = WebView(context).apply {
        layoutParams = ViewGroup.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT,
        )
        setBackgroundColor(Color.TRANSPARENT)
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        settings.allowFileAccess = false
        settings.allowContentAccess = false
        settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        settings.javaScriptCanOpenWindowsAutomatically = false
    }

    val bridge = object {
        @JavascriptInterface
        fun onToken(token: String) {
            if (token.isNotBlank() && token.length <= 2048) {
                wv.post { onToken(token) }
            }
        }

        @JavascriptInterface
        fun onFailed() {
            wv.post { onError() }
        }
    }
    wv.addJavascriptInterface(bridge, "BuraqHumanBridge")
    wv.webViewClient = object : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
            val host = request?.url?.host ?: return true
            return host != allowedHost && !host.endsWith(".cloudflare.com")
        }

        override fun onReceivedError(
            view: WebView?,
            request: WebResourceRequest?,
            error: WebResourceError?,
        ) {
            if (request?.isForMainFrame == true) {
                view?.post { onError() }
            }
        }
    }
    wv.loadUrl(url)
    return wv
}

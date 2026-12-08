// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.platform

import android.annotation.SuppressLint
import android.graphics.Color
import android.net.Uri
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import fly.buraq.android.BuildConfig
import fly.buraq.android.ui.components.ProblemBanner
import fly.buraq.android.ui.components.SmoothSpinner
import fly.buraq.android.ui.theme.BuraqThemeTokens

/**
 * Isolated, ephemeral native Android WebView bottom sheet hosting Paddle's inline one-page
 * checkout via Buraq's dedicated top-level `/integrations/checkout-app` page.
 * The WebView is destroyed immediately on completion or dismissal.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun PaddleCheckoutBottomSheet(
    title: String,
    subtitle: String,
    environment: String,
    clientToken: String,
    transactionId: String,
    darkTheme: Boolean,
    onCompleted: () -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = BuraqThemeTokens.colors
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    var loaded by remember { mutableStateOf(false) }
    var loadFailed by remember { mutableStateOf(false) }
    var settled by remember { mutableStateOf(false) }
    var frameHeightDp by remember { mutableIntStateOf(540) }
    var webViewRef by remember { mutableStateOf<WebView?>(null) }

    fun finishCompleted() {
        if (settled) return
        settled = true
        onCompleted()
    }

    fun finishDismiss() {
        if (settled) return
        settled = true
        onDismiss()
    }

    val targetUrl = remember(environment, clientToken, transactionId, darkTheme) {
        val base = BuildConfig.BURAQ_MARKETING_URL.trimEnd('/')
        Uri.parse("$base/integrations/checkout-app")
            .buildUpon()
            .appendQueryParameter("env", environment)
            .appendQueryParameter("token", clientToken)
            .appendQueryParameter("txn", transactionId)
            .appendQueryParameter("theme", if (darkTheme) "dark" else "light")
            .build()
            .toString()
    }
    val allowedHost = remember { Uri.parse(BuildConfig.BURAQ_MARKETING_URL).host.orEmpty() }

    DisposableEffect(Unit) {
        onDispose {
            webViewRef?.let { wv ->
                wv.removeJavascriptInterface("BuraqCheckoutBridge")
                wv.stopLoading()
                wv.loadUrl("about:blank")
                wv.clearHistory()
                wv.destroy()
            }
            webViewRef = null
        }
    }

    ModalBottomSheet(
        onDismissRequest = ::finishDismiss,
        sheetState = sheetState,
        containerColor = colors.surface,
        dragHandle = null,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .imePadding(),
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(start = 18.dp, end = 8.dp, top = 12.dp, bottom = 10.dp),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Row(
                    modifier = Modifier.weight(1f),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Icon(
                        imageVector = Icons.Outlined.Lock,
                        contentDescription = null,
                        tint = colors.accent,
                        modifier = Modifier.size(18.dp),
                    )
                    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text(
                            text = title,
                            style = MaterialTheme.typography.titleMedium,
                            color = colors.ink,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Text(
                            text = subtitle,
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.muted,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
                IconButton(onClick = ::finishDismiss) {
                    Icon(Icons.Outlined.Close, contentDescription = "Close checkout", tint = colors.muted)
                }
            }
            HorizontalDivider(color = colors.line)

            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState()),
            ) {
                if (loadFailed) {
                    Spacer(Modifier.height(14.dp))
                    ProblemBanner(
                        message = "Checkout could not load right now.",
                        hint = "Check your connection and try again.",
                    )
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 18.dp, vertical = 10.dp),
                        horizontalArrangement = Arrangement.End,
                    ) {
                        TextButton(onClick = ::finishDismiss) {
                            Text("Close", maxLines = 1, softWrap = false)
                        }
                    }
                } else {
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(frameHeightDp.dp),
                    ) {
                        AndroidView(
                            modifier = Modifier
                                .fillMaxWidth()
                                .height(frameHeightDp.dp),
                            factory = { ctx ->
                                createIsolatedCheckoutWebView(
                                    context = ctx,
                                    url = targetUrl,
                                    allowedHost = allowedHost,
                                    onLoaded = { loaded = true },
                                    onHeight = { pxHeight ->
                                        val clamped = pxHeight.coerceIn(480, 1400)
                                        if (clamped != frameHeightDp) {
                                            frameHeightDp = clamped
                                        }
                                    },
                                    onCompleted = ::finishCompleted,
                                    onClosed = ::finishDismiss,
                                    onFailed = { loadFailed = true },
                                ).also { webViewRef = it }
                            },
                        )

                        androidx.compose.animation.AnimatedVisibility(
                            visible = !loaded,
                            enter = fadeIn(),
                            exit = fadeOut(),
                            modifier = Modifier.align(Alignment.Center),
                        ) {
                            Column(
                                horizontalAlignment = Alignment.CenterHorizontally,
                                verticalArrangement = Arrangement.spacedBy(12.dp),
                                modifier = Modifier.padding(24.dp),
                            ) {
                                SmoothSpinner(size = 28.dp, strokeWidth = 2.6.dp, color = colors.accent)
                                Text(
                                    text = "Opening secure checkout",
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = colors.muted,
                                )
                            }
                        }
                    }
                }
                Spacer(Modifier.height(12.dp))
            }
        }
    }
}

@SuppressLint("SetJavaScriptEnabled")
private fun createIsolatedCheckoutWebView(
    context: android.content.Context,
    url: String,
    allowedHost: String,
    onLoaded: () -> Unit,
    onHeight: (Int) -> Unit,
    onCompleted: () -> Unit,
    onClosed: () -> Unit,
    onFailed: () -> Unit,
): WebView {
    val wv = WebView(context).apply {
        layoutParams = ViewGroup.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT,
        )
        setBackgroundColor(Color.TRANSPARENT)
        isVerticalScrollBarEnabled = false
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        settings.allowFileAccess = false
        settings.allowContentAccess = false
        settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        settings.javaScriptCanOpenWindowsAutomatically = false
    }
    CookieManager.getInstance().setAcceptCookie(true)
    CookieManager.getInstance().setAcceptThirdPartyCookies(wv, true)

    val bridge = object {
        @JavascriptInterface
        fun onLoaded() {
            wv.post { onLoaded() }
        }

        @JavascriptInterface
        fun onTotals(json: String) {
            // Live totals handled inside the Paddle checkout UI.
        }

        @JavascriptInterface
        fun onHeight(heightCssPx: Int) {
            if (heightCssPx > 0) {
                wv.post { onHeight(heightCssPx + 24) }
            }
        }

        @JavascriptInterface
        fun onCompleted() {
            wv.post { onCompleted() }
        }

        @JavascriptInterface
        fun onClosed() {
            wv.post { onClosed() }
        }

        @JavascriptInterface
        fun onFailed() {
            wv.post { onFailed() }
        }
    }
    wv.addJavascriptInterface(bridge, "BuraqCheckoutBridge")
    wv.webChromeClient = WebChromeClient()
    wv.webViewClient = object : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
            val uri = request?.url ?: return true
            if (uri.scheme != "https") return true
            val host = uri.host.orEmpty()
            val isAllowedTopLevel = host == allowedHost ||
                host == "paddle.com" ||
                host.endsWith(".paddle.com")
            if (isAllowedTopLevel) return false
            // External links (terms, tax receipts, bank help) open cleanly in Custom Tabs instead of hijacking checkout.
            CustomTabsHelper.open(context, uri.toString(), dark = false)
            return true
        }

        override fun onReceivedError(
            view: WebView?,
            request: WebResourceRequest?,
            error: WebResourceError?,
        ) {
            if (request?.isForMainFrame == true) {
                view?.post { onFailed() }
            }
        }
    }
    wv.loadUrl(url)
    return wv
}

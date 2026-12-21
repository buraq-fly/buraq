// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android

import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.widget.Toast
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Spacer
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import fly.buraq.android.core.BuraqRepository
import fly.buraq.android.core.SendPhase
import fly.buraq.android.platform.TransferForegroundService
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.unit.dp
import androidx.core.content.FileProvider
import androidx.fragment.app.FragmentActivity
import android.content.ContentResolver
import android.content.pm.PackageManager
import android.os.Process
import fly.buraq.android.platform.TurnstileBottomSheet
import fly.buraq.android.ui.components.Lanternwing
import fly.buraq.android.ui.screens.SendScreen
import fly.buraq.android.ui.theme.BuraqTheme
import fly.buraq.android.ui.theme.BuraqThemeTokens
import uniffi.buraq_mobile.InputKind
import java.io.File

/**
 * Translucent bottom-sheet overlay launched when the user taps "Send with Buraq" from Android's
 * Share Sheet in Gallery, Files, or any other app. If text matching a Buraq link or Nearby code is
 * shared, routes cleanly into MainActivity's Receive flow; other shared text is packaged as a
 * UTF-8 .txt note ready to send.
 */
class ShareActivity : FragmentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        TransferForegroundService.appVisible()

        val repo = (application as BuraqApp).repository
        // Rotating or changing the theme recreates this screen. Its transfer, chosen or already
        // sent, lives in the repository, so only files that were just shared start a new one.
        val restored = savedInstanceState?.getBoolean(STATE_TAKEN) == true && !newShare
        newShare = false
        if (restored && repo.send.value.phase != SendPhase.IDLE) {
            val busy = savedInstanceState?.getBoolean(STATE_BUSY) == true
            this.busy = busy
            showSheet(repo, busy)
            return
        }
        var uris = extractUris(intent)
        if (uris.isEmpty()) {
            val sharedText = intent.getStringExtra(Intent.EXTRA_TEXT)?.trim()
            if (!sharedText.isNullOrBlank()) {
                val kind = runCatching { repo.classifyInput(sharedText) }.getOrDefault(InputKind.UNKNOWN)
                if (kind == InputKind.LINK || kind == InputKind.NEARBY_CODE) {
                    startActivity(
                        Intent(this, MainActivity::class.java).apply {
                            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
                            putExtra(MainActivity.EXTRA_RECEIVE_LINK, sharedText)
                        },
                    )
                    finish()
                    return
                }
                val noteUri = createSharedTextUri(sharedText, intent.getStringExtra(Intent.EXTRA_SUBJECT))
                if (noteUri != null) {
                    uris = listOf(noteUri)
                }
            }
            if (uris.isEmpty()) {
                // Closing without a word would look like a crash.
                Toast.makeText(this, "Buraq couldn’t open what was shared. Try choosing it inside Buraq.", Toast.LENGTH_LONG).show()
                finish()
                return
            }
        }

        // Never replace an upload that is still running: its link may already be shared.
        val busy = repo.send.value.phase.let { it == SendPhase.PREPARING || it == SendPhase.UPLOADING }
        if (!busy) repo.selectUris(uris, append = false)
        this.busy = busy
        showSheet(repo, busy)
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putBoolean(STATE_TAKEN, true)
        outState.putBoolean(STATE_BUSY, busy)
    }

    override fun onDestroy() {
        // Leaving while the files are still being read abandons them; a rotation doesn't.
        if (isFinishing) {
            val repo = (application as BuraqApp).repository
            if (!busy && repo.send.value.phase == SendPhase.INSPECTING) repo.resetSend()
        }
        super.onDestroy()
    }

    private var busy = false

    private fun showSheet(repo: BuraqRepository, busy: Boolean) {
        setContent {
            val themeMode by repo.prefs.theme.collectAsState()
            val turnstile by repo.turnstile.collectAsState()
            val sendState by repo.send.collectAsState()
            val message by repo.snackbar.collectAsState()
            val snackbars = remember { SnackbarHostState() }
            LaunchedEffect(message) {
                message?.let {
                    snackbars.showSnackbar(it)
                    repo.clearSnackbar()
                }
            }
            var sheetVisible by remember { mutableStateOf(false) }
            val scope = rememberCoroutineScope()

            LaunchedEffect(Unit) {
                sheetVisible = true
            }

            // Slide the sheet away before the activity goes, rather than cutting it off.
            fun dismiss() {
                if (!sheetVisible) return
                sheetVisible = false
                scope.launch {
                    delay(220L)
                    finish()
                }
            }
            BackHandler { dismiss() }

            BuraqTheme(themeMode = themeMode) {
                val colors = BuraqThemeTokens.colors
                val activeBrowserVerify = sendState.browserVerify
                LaunchedEffect(activeBrowserVerify?.browserUrl) {
                    activeBrowserVerify?.let { prompt ->
                        fly.buraq.android.platform.CustomTabsHelper.open(this@ShareActivity, prompt.browserUrl, colors.isDark)
                    }
                }
                val scrimAlpha by animateFloatAsState(
                    targetValue = if (sheetVisible) 0.44f else 0f,
                    animationSpec = tween(durationMillis = 240, easing = FastOutSlowInEasing),
                    label = "share-scrim",
                )
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .background(Color.Black.copy(alpha = scrimAlpha))
                        .clickable(
                            interactionSource = remember { MutableInteractionSource() },
                            indication = null,
                            onClick = { dismiss() },
                        ),
                    contentAlignment = Alignment.BottomCenter,
                ) {
                    AnimatedVisibility(
                        visible = sheetVisible,
                        enter = slideInVertically(tween(260, easing = FastOutSlowInEasing)) { it / 2 } + fadeIn(tween(200)),
                        exit = slideOutVertically(tween(200)) { it / 2 } + fadeOut(tween(150)),
                    ) {
                        Surface(
                            modifier = Modifier
                                .fillMaxWidth()
                                .heightIn(max = 660.dp)
                                .clickable(
                                    interactionSource = remember { MutableInteractionSource() },
                                    indication = null,
                                    onClick = {},
                                ),
                            shape = RoundedCornerShape(topStart = 28.dp, topEnd = 28.dp),
                            color = colors.page,
                            shadowElevation = 16.dp,
                        ) {
                            Column(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .navigationBarsPadding(),
                            ) {
                                Box(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(top = 10.dp),
                                    contentAlignment = Alignment.Center,
                                ) {
                                    Box(
                                        modifier = Modifier
                                            .width(36.dp)
                                            .height(4.dp)
                                            .clip(RoundedCornerShape(999.dp))
                                            .background(colors.line),
                                    )
                                }
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(start = 20.dp, end = 8.dp, top = 8.dp, bottom = 4.dp),
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Row(
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                                    ) {
                                        Lanternwing(size = 24.dp, animated = false, withGlow = false)
                                        Text(
                                            text = "Send with Buraq",
                                            style = MaterialTheme.typography.headlineMedium.copy(fontStyle = FontStyle.Italic),
                                            color = colors.brand,
                                        )
                                    }
                                    IconButton(onClick = { dismiss() }) {
                                        Icon(Icons.Outlined.Close, contentDescription = "Close", tint = colors.muted)
                                    }
                                }

                                if (busy) {
                                    UploadInProgress(
                                        onOpen = {
                                            startActivity(
                                                Intent(this@ShareActivity, MainActivity::class.java).apply {
                                                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
                                                    putExtra(MainActivity.EXTRA_OPEN_TAB, TransferForegroundService.TARGET_SEND)
                                                },
                                            )
                                            finish()
                                        },
                                        onClose = { dismiss() },
                                    )
                                } else {
                                    SendScreen(
                                        repo = repo,
                                        compactOverlay = true,
                                        onContinueInBackground = { dismiss() },
                                    )
                                }
                            }
                        }
                    }
                }

                Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.BottomCenter) {
                    SnackbarHost(snackbars, modifier = Modifier.navigationBarsPadding())
                }

                turnstile?.let { prompt ->
                    TurnstileBottomSheet(
                        action = prompt.action,
                        darkTheme = colors.isDark,
                        onToken = { token -> repo.completeTurnstile(token) },
                        onFallbackBrowser = { repo.completeTurnstile(null) },
                        onDismiss = { repo.completeTurnstile(null) },
                    )
                }

                activeBrowserVerify?.let { prompt ->
                    androidx.compose.material3.AlertDialog(
                        onDismissRequest = { repo.dismissBrowserVerification(prompt) },
                        title = { Text(prompt.title) },
                        text = {
                            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                                Text(
                                    "Enter this confirmation code in the tab that just opened:",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = colors.muted,
                                )
                                Surface(
                                    shape = RoundedCornerShape(12.dp),
                                    color = colors.soft,
                                    modifier = Modifier.fillMaxWidth(),
                                ) {
                                    Text(
                                        text = prompt.code,
                                        style = MaterialTheme.typography.headlineSmall.copy(
                                            fontFamily = androidx.compose.ui.text.font.FontFamily.Monospace,
                                        ),
                                        color = colors.brand,
                                        modifier = Modifier.padding(14.dp),
                                    )
                                }
                            }
                        },
                        confirmButton = {
                            androidx.compose.material3.Button(
                                onClick = {
                                    fly.buraq.android.platform.CustomTabsHelper.open(
                                        this@ShareActivity,
                                        prompt.browserUrl,
                                        colors.isDark,
                                    )
                                },
                            ) {
                                Text("Open tab again", maxLines = 1, softWrap = false)
                            }
                        },
                        dismissButton = {
                            androidx.compose.material3.TextButton(
                                onClick = { repo.dismissBrowserVerification(prompt) },
                            ) {
                                Text("Cancel", maxLines = 1, softWrap = false)
                            }
                        },
                    )
                }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        // A second share while this sheet is open starts over with the new files.
        setIntent(intent)
        newShare = true
        recreate()
    }

    private companion object {
        const val STATE_TAKEN = "taken"
        const val STATE_BUSY = "busy"

        /** Set while the sheet restarts for a second share, so its saved state is not reused. */
        var newShare = false
    }

    private fun extractUris(intent: Intent?): List<Uri> {
        if (intent == null || intent.action !in listOf(Intent.ACTION_SEND, Intent.ACTION_SEND_MULTIPLE) ||
            intent.flags and Intent.FLAG_GRANT_READ_URI_PERMISSION == 0
        ) return emptyList()
        val out = linkedSetOf<Uri>()
        when (intent.action) {
            Intent.ACTION_SEND -> {
                val single = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
                } else {
                    @Suppress("DEPRECATION")
                    intent.getParcelableExtra(Intent.EXTRA_STREAM)
                }
                single?.let(out::add)
            }

            Intent.ACTION_SEND_MULTIPLE -> {
                val many = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java)
                } else {
                    @Suppress("DEPRECATION")
                    intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM)
                }
                many?.forEach(out::add)
            }
        }
        intent.clipData?.let { clip ->
            for (i in 0 until clip.itemCount) {
                clip.getItemAt(i).uri?.let(out::add)
            }
        }
        return out.filter { uri ->
            val authority = uri.authority ?: return@filter false
            if (uri.scheme != ContentResolver.SCHEME_CONTENT ||
                uri.userInfo != null ||
                authority == "${BuildConfig.APPLICATION_ID}.fileprovider" ||
                checkUriPermission(
                    uri, Process.myPid(), Process.myUid(), Intent.FLAG_GRANT_READ_URI_PERMISSION,
                ) != PackageManager.PERMISSION_GRANTED
            ) return@filter false
            val provider = packageManager.resolveContentProvider(authority, 0)
                ?: return@filter false
            provider.applicationInfo.uid != Process.myUid()
        }
    }

    private fun createSharedTextUri(text: String, subject: String?): Uri? = runCatching {
        val dir = File(cacheDir, "shared").apply { mkdirs() }
        val base = subject
            ?.trim()
            ?.replace(Regex("[^A-Za-z0-9._-]+"), "-")
            ?.trim('-', '.')
            ?.take(48)
            ?.takeIf { it.isNotBlank() }
            ?: "note"
        val file = File(dir, if (base.endsWith(".txt", ignoreCase = true)) base else "$base.txt")
        file.writeText(text, Charsets.UTF_8)
        FileProvider.getUriForFile(this, "${BuildConfig.APPLICATION_ID}.fileprovider", file)
    }.getOrNull()
}

@Composable
private fun UploadInProgress(onOpen: () -> Unit, onClose: () -> Unit) {
    val colors = BuraqThemeTokens.colors
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 20.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Text(
            text = "An upload is still running",
            style = MaterialTheme.typography.titleMedium,
            color = colors.ink,
        )
        Text(
            text = "Buraq sends one transfer at a time. Let this one finish, or stop it, then share again.",
            style = MaterialTheme.typography.bodyMedium,
            color = colors.muted,
        )
        Button(
            onClick = onOpen,
            modifier = Modifier
                .fillMaxWidth()
                .height(50.dp),
            shape = RoundedCornerShape(14.dp),
            colors = ButtonDefaults.buttonColors(containerColor = colors.button, contentColor = colors.buttonInk),
        ) {
            Text("Show the upload", maxLines = 1, softWrap = false)
        }
        TextButton(onClick = onClose, modifier = Modifier.align(Alignment.CenterHorizontally)) {
            Text("Close", maxLines = 1, softWrap = false)
        }
        Spacer(Modifier.height(4.dp))
    }
}

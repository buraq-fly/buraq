// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.ui.screens

import androidx.activity.compose.LocalActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Backup
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.Fingerprint
import androidx.compose.material.icons.outlined.QrCode2
import androidx.compose.material.icons.outlined.Restore
import androidx.compose.material.icons.outlined.Share
import androidx.compose.material3.Button
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.fragment.app.FragmentActivity
import fly.buraq.android.core.BuraqRepository
import fly.buraq.android.core.Formatters
import fly.buraq.android.core.GuideCues
import fly.buraq.android.core.readable
import fly.buraq.android.platform.BiometricGate
import fly.buraq.android.platform.CustomTabsHelper
import fly.buraq.android.platform.readLinksBackup
import fly.buraq.android.ui.components.PassphraseVisibilityToggle
import fly.buraq.android.ui.components.QrScanPassSheet
import fly.buraq.android.ui.fold.DeskAsk
import fly.buraq.android.ui.fold.DeskButton
import fly.buraq.android.ui.fold.DeskDrawer
import fly.buraq.android.ui.fold.DeskFact
import fly.buraq.android.ui.fold.DeskField
import fly.buraq.android.ui.fold.DeskLink
import fly.buraq.android.ui.fold.DeskMeter
import fly.buraq.android.ui.fold.DeskPage
import fly.buraq.android.ui.fold.DeskProblem
import fly.buraq.android.ui.fold.DeskRow
import fly.buraq.android.ui.fold.DeskSheet
import fly.buraq.android.ui.fold.DeskTitle
import fly.buraq.android.ui.fold.DeskWait
import fly.buraq.android.ui.fold.EmptyPlace
import fly.buraq.android.ui.fold.LinkPaper
import fly.buraq.android.ui.fold.landing
import fly.buraq.android.ui.guide.RegisterGuideCue
import fly.buraq.android.ui.guide.guideTarget
import fly.buraq.android.ui.theme.BuraqThemeTokens
import fly.buraq.android.ui.theme.PaperTheme
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import uniffi.buraq_mobile.LinkListInfo
import uniffi.buraq_mobile.LinkRowInfo
import uniffi.buraq_mobile.RestoreOutcome

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun LinksScreen(
    repo: BuraqRepository,
    onOpenAccount: () -> Unit = {},
) {
    val colors = BuraqThemeTokens.colors
    val context = LocalContext.current
    val activity = LocalActivity.current as? FragmentActivity
    val biometricEnabled by repo.prefs.biometricLock.collectAsState()
    val session = remember(activity, biometricEnabled) { repo.SavedLinksSession() }
    DisposableEffect(session) { onDispose { session.end() } }
    val scope = rememberCoroutineScope()
    var listInfo by remember(session) { mutableStateOf<LinkListInfo?>(null) }
    var linksError by remember(session) { mutableStateOf<String?>(null) }
    var unlocked by remember(session) { mutableStateOf(!biometricEnabled) }
    var refreshing by remember(session) { mutableStateOf(false) }
    var selectedRowId by remember(session) { mutableStateOf<String?>(null) }
    var qrRowId by remember(session) { mutableStateOf<String?>(null) }
    var burnRow by remember(session) { mutableStateOf<LinkRowInfo?>(null) }
    var backupMode by remember(session) { mutableStateOf<String?>(null) }
    var pendingBackupBytes by remember(session) { mutableStateOf<ByteArray?>(null) }

    val currentRows = listInfo?.rows.orEmpty()
    val selectedRow = selectedRowId?.let { id -> currentRows.firstOrNull { it.id == id } }
    val qrRow = qrRowId?.let { id ->
        currentRows.firstOrNull { it.id == id && !it.exhausted && it.state != "exhausted" && it.state != "closing" }
    }
    LaunchedEffect(currentRows, qrRowId, selectedRowId) {
        if (qrRowId != null && qrRow == null) qrRowId = null
        if (selectedRowId != null && selectedRow == null) selectedRowId = null
    }

    suspend fun refresh() {
        // What this phone knows comes first, so the list is there at once and without internet.
        if (listInfo == null) runCatching { session.list(check = false) }.onSuccess { listInfo = it }
        val result = runCatching { session.list(check = true) }
        kotlinx.coroutines.currentCoroutineContext().ensureActive()
        result.onSuccess {
            listInfo = it
            linksError = null
        }.onFailure { linksError = it.readable("Could not read saved links.") }
    }

    val saveBackupLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.CreateDocument("application/octet-stream"),
    ) { uri ->
        val data = pendingBackupBytes
        pendingBackupBytes = null
        if (uri != null && (data == null || !unlocked)) {
            repo.showMessage("The backup was not saved. Export it again.")
        }
        if (uri != null && data != null && unlocked) {
            scope.launch {
                val result = runCatching {
                    withContext(Dispatchers.IO) {
                        requireNotNull(context.contentResolver.openOutputStream(uri)).use { it.write(data) }
                    }
                }
                ensureActive()
                repo.showMessage(if (result.isSuccess) "Encrypted backup saved" else "Could not save backup file")
            }
        }
    }

    val openBackupLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.OpenDocument(),
    ) { uri ->
        if (uri != null && unlocked) {
            scope.launch {
                val result = runCatching { context.contentResolver.readLinksBackup(uri) }
                ensureActive()
                result.onSuccess {
                    pendingBackupBytes = it
                    backupMode = "import"
                }.onFailure { repo.showMessage(it.readable("Could not read backup file.")) }
            }
        }
    }

    LaunchedEffect(session, unlocked) {
        if (unlocked) refresh()
    }

    if (!unlocked) {
        DeskPage("Your links") {
            DeskSheet {
                Text("Your links are locked", style = MaterialTheme.typography.headlineSmall, color = BuraqThemeTokens.colors.ink)
                Text(
                    text = "They open with your fingerprint, face or screen lock.",
                    style = MaterialTheme.typography.bodyLarge,
                    color = BuraqThemeTokens.colors.muted,
                    modifier = Modifier.padding(top = 8.dp, bottom = 22.dp),
                )
                DeskButton(
                    text = "Unlock",
                    onClick = { session.unlock(activity) { unlocked = true } },
                    modifier = Modifier.fillMaxWidth(),
                    icon = Icons.Outlined.Fingerprint,
                )
            }
        }
        return
    }

    PullToRefreshBox(
        isRefreshing = refreshing,
        onRefresh = {
            scope.launch {
                refreshing = true
                try { refresh() } finally { refreshing = false }
            }
        },
        modifier = Modifier.fillMaxSize(),
    ) {
        val rows = listInfo?.rows.orEmpty()
        val canBiometric = remember(context) { BiometricGate.isAvailable(context) }

        RegisterGuideCue(
            if (rows.isNotEmpty() && selectedRow == null && qrRow == null && burnRow == null && backupMode == null) {
                GuideCues.linksBackup()
            } else {
                null
            },
        )
        RegisterGuideCue(
            if (rows.isNotEmpty() && canBiometric && !biometricEnabled &&
                selectedRow == null && qrRow == null && burnRow == null && backupMode == null
            ) {
                GuideCues.linksLock(onOpenSettings = onOpenAccount)
            } else {
                null
            },
        )

        LazyColumn(
            modifier = Modifier.fillMaxSize(),
            contentPadding = PaddingValues(bottom = 28.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            item(key = "title") {
                DeskTitle(title = "Your links", note = "Kept only on this phone") {
                    IconButton(onClick = { backupMode = "export" }, modifier = Modifier.guideTarget("links-backup")) {
                        Icon(Icons.Outlined.Backup, contentDescription = "Back up links", tint = colors.ink)
                    }
                    IconButton(onClick = { openBackupLauncher.launch(arrayOf("*/*")) }) {
                        Icon(Icons.Outlined.Restore, contentDescription = "Restore backup", tint = colors.ink)
                    }
                }
            }

            linksError?.let { err ->
                item(key = "problem") { Column(Modifier.padding(horizontal = 18.dp)) { DeskProblem(err, null) } }
            }

            listInfo?.storageIssue?.let { issue ->
                item(key = "storage") {
                    Text(
                        text = issue,
                        style = MaterialTheme.typography.bodyMedium,
                        color = colors.accent,
                        modifier = Modifier.padding(horizontal = 18.dp),
                    )
                }
            }

            if (listInfo == null) {
                // Still reading, or the error above says why there is nothing: never claim it is empty.
                if (linksError == null) item(key = "wait") { DeskWait("Reading your links") }
            } else if (rows.isEmpty()) {
                item(key = "empty") {
                    EmptyPlace(Modifier.padding(horizontal = 18.dp, vertical = 10.dp)) {
                        Text("No open links", style = MaterialTheme.typography.headlineSmall, color = colors.ink)
                        Text(
                            "Links you send stay here while they are open, so you can share them again, show their code, or burn them early.",
                            style = MaterialTheme.typography.bodyLarge,
                            color = colors.muted,
                        )
                    }
                }
            } else {
                itemsIndexed(rows, key = { _, it -> it.id }) { i, row ->
                    LinkRow(row, Modifier.animateItem().landing(i)) { selectedRowId = row.id }
                }
            }
        }
    }

    selectedRow?.let { row ->
        val shareDisabled = row.exhausted || row.state == "exhausted" || row.state == "closing"
        DeskDrawer(title = row.name, about = standing(row), onDismiss = { selectedRowId = null }) {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                if (row.state != "recovered") {
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(16.dp)) {
                        DeskFact(
                            value = if (row.expires > 0u) Formatters.timeLeft(row.expires.toLong()).removeSuffix(" left") else "Unknown",
                            label = "Time left",
                            modifier = Modifier.weight(1f),
                        )
                        DeskFact(taken(row), "Downloaded", Modifier.weight(1f))
                    }
                    Row(Modifier.fillMaxWidth().padding(bottom = 6.dp), horizontalArrangement = Arrangement.spacedBy(16.dp)) {
                        DeskFact(Formatters.bytes(row.size.toLong()), "Size", Modifier.weight(1f))
                        DeskFact(
                            value = if (row.created > 0u) Formatters.relativeTime(row.created.toLong()) else "Just now",
                            label = "Sent",
                            modifier = Modifier.weight(1f),
                        )
                    }
                }
                if (!shareDisabled) row.link?.let { link ->
                    LinkPaper(link) { repo.copyCredentialToClipboard("Buraq link", link, "Link copied") }
                    DeskButton(
                        text = "Share link",
                        onClick = {
                            selectedRowId = null
                            CustomTabsHelper.shareText(context, link, "Share Buraq link")
                        },
                        modifier = Modifier.fillMaxWidth().padding(top = 8.dp),
                        icon = Icons.Outlined.Share,
                    )
                    DeskRow {
                        DeskButton(
                            text = "Copy",
                            onClick = {
                                repo.copyCredentialToClipboard("Buraq link", link, "Link copied")
                                selectedRowId = null
                            },
                            modifier = Modifier.weight(1f),
                            icon = Icons.Outlined.ContentCopy,
                            quiet = true,
                        )
                        DeskButton(
                            text = "Show code",
                            onClick = {
                                qrRowId = row.id
                                selectedRowId = null
                            },
                            modifier = Modifier.weight(1f),
                            icon = Icons.Outlined.QrCode2,
                            quiet = true,
                        )
                    }
                }
                DeskLink(
                    text = if (row.state == "recovered") "Remove from this phone" else "Burn this link now",
                    onClick = {
                        burnRow = row
                        selectedRowId = null
                    },
                    danger = true,
                )
            }
        }
    }

    qrRow?.let { row ->
        val link = row.link
        val matrix = remember(link) { link?.let { repo.generateQr(it) } }
        if (link != null && matrix != null) {
            QrScanPassSheet(
                title = row.name,
                subtitle = if (row.state == "recovered") "Restored from a backup" else Formatters.bytes(row.size.toLong()),
                matrix = matrix,
                locked = row.locked,
                onCopy = { repo.copyCredentialToClipboard("Buraq link", link, "Link copied") },
                onShare = { CustomTabsHelper.shareText(context, link) },
                onDismiss = { qrRowId = null },
            )
        }
    }

    burnRow?.let { row ->
        val recovered = row.state == "recovered"
        DeskAsk(
            title = if (recovered) "Remove this link?" else "Burn ${row.name}?",
            text = if (recovered) "This removes the copy saved on this phone." else "The link stops working at once and its encrypted files are deleted.",
            confirm = if (recovered) "Remove" else "Burn it",
            onConfirm = {
                scope.launch {
                    val result = runCatching { session.remove(row.id) }
                    ensureActive()
                    result.onSuccess {
                        repo.showMessage(if (recovered) "Link removed" else "Link burned and its files deleted")
                        refresh()
                    }.onFailure { repo.showMessage(it.readable("Could not remove link.")) }
                }
            },
            onClose = { burnRow = null },
        )
    }

    backupMode?.let { mode ->
        var pass by remember { mutableStateOf("") }
        var passVisible by remember { mutableStateOf(false) }
        var backupBusy by remember { mutableStateOf(false) }
        // The file can be guessed at offline, so a new one needs more. Older ones still open.
        val longEnough = pass.length >= if (mode == "export") 8 else 1
        fun go() {
            if (backupBusy || !longEnough) return
            backupBusy = true
            scope.launch {
                try {
                    if (mode == "export") {
                        pendingBackupBytes = session.export(pass)
                        backupMode = null
                        saveBackupLauncher.launch("buraq-links.buraq")
                    } else {
                        val data = pendingBackupBytes ?: return@launch
                        val outcomes = session.restore(data, pass)
                        val restored = outcomes.count { it == RestoreOutcome.RESTORED }
                        val existing = outcomes.count { it == RestoreOutcome.EXISTING }
                        val skipped = outcomes.size - restored - existing
                        repo.showMessage("$restored restored, $existing already here, $skipped skipped")
                        pendingBackupBytes = null
                        backupMode = null
                        refresh()
                    }
                } catch (e: kotlinx.coroutines.CancellationException) {
                    throw e
                } catch (e: Exception) {
                    repo.showMessage(e.readable("Backup operation failed."))
                } finally {
                    backupBusy = false
                }
            }
        }
        DeskDrawer(
            title = if (mode == "export") "Back up your links" else "Restore a backup",
            about = if (mode == "export") {
                "Choose a passphrase to lock the file with. Without it nobody can open the backup, not even you."
            } else {
                "Enter the passphrase it was locked with. Backups move between Android, web and desktop."
            },
            onDismiss = {
                if (!backupBusy) {
                    backupMode = null
                    pendingBackupBytes = null
                }
            },
        ) {
            DeskField(
                value = pass,
                onValue = { pass = it },
                label = if (mode == "export") "Passphrase, 8 characters or more" else "Backup passphrase",
                enabled = !backupBusy,
                secret = !passVisible,
                keyboard = KeyboardOptions(
                    keyboardType = KeyboardType.Password,
                    autoCorrectEnabled = false,
                    imeAction = ImeAction.Done,
                ),
                onDone = ::go,
                trailing = { PassphraseVisibilityToggle(passVisible) { passVisible = it } },
            )
            DeskButton(
                text = if (mode == "export") "Save backup" else "Restore links",
                onClick = ::go,
                modifier = Modifier.fillMaxWidth().padding(top = 22.dp),
                enabled = longEnough,
                busy = backupBusy,
            )
        }
    }
}

private val LinkRowInfo.last get() = exhausted || state == "exhausted"

/** How many times it has been downloaded, out of how many. */
private fun taken(row: LinkRowInfo): String {
    val taken = row.downloads
    val most = row.maxDownloads
    return when {
        row.last -> "Last one now"
        row.state == "offline" || taken == null || most == null -> "Not checked"
        most.toInt() >= Formatters.UNLIMITED_DOWNLOADS -> "$taken so far"
        else -> "$taken of $most"
    }
}

/** What state a link is in, when that is worth saying. */
private fun standing(row: LinkRowInfo): String {
    val state = when {
        row.state == "uploading" -> "Still uploading"
        row.state == "closing" -> "Closes when you are back online"
        row.state == "checking" -> "Checking"
        row.state == "offline" -> "Could not be checked while offline"
        row.last -> "The last download is running"
        row.state == "recovered" -> "Restored from a backup"
        else -> "Open"
    }
    return if (row.locked) "$state, locked with a passphrase" else state
}

/** A saved link on its own strip of paper. The bird's trail under it gets shorter as its time runs out. */
@Composable
private fun LinkRow(row: LinkRowInfo, modifier: Modifier, onClick: () -> Unit) = PaperTheme {
    val colors = BuraqThemeTokens.colors
    val life = remember(row.expires, row.created) {
        val whole = row.expires.toLong() - row.created.toLong()
        if (row.expires == 0uL || row.created == 0uL || whole <= 0L) null
        else (row.expires.toLong() - System.currentTimeMillis() / 1000L).toFloat() / whole
    }
    Column(
        modifier = modifier
            .padding(horizontal = 18.dp)
            .fillMaxWidth()
            .background(colors.page)
            .clickable(role = Role.Button, onClick = onClick),
    ) {
        Column(
            modifier = Modifier.padding(start = 18.dp, end = 18.dp, top = 15.dp, bottom = 13.dp),
            verticalArrangement = Arrangement.spacedBy(3.dp),
        ) {
            Text(row.name, style = MaterialTheme.typography.titleLarge, color = colors.ink, maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (row.state != "recovered") {
                Text(
                    text = listOfNotNull(
                        if (row.expires > 0u) Formatters.timeLeft(row.expires.toLong()) else null,
                        if (row.state == "active" && !row.last) taken(row).let { if (it.endsWith("far")) "${row.downloads} downloads" else "$it downloads" } else null,
                        Formatters.bytes(row.size.toLong()),
                    ).joinToString(", "),
                    style = MaterialTheme.typography.bodyMedium,
                    color = colors.muted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            // A link still being looked up says nothing extra, so the row does not jump when the answer comes.
            val plain = !row.last && (row.state == "active" || row.state == "checking")
            if (!plain || row.locked) {
                Text(
                    text = if (plain) "Locked with a passphrase" else standing(row),
                    style = MaterialTheme.typography.bodyMedium,
                    color = colors.accent,
                )
            }
        }
        if (life != null) DeskMeter(life)
    }
}

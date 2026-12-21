// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.ui.screens

import androidx.activity.compose.LocalActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.KeyboardArrowRight
import androidx.compose.material.icons.outlined.Backup
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.DeleteOutline
import androidx.compose.material.icons.outlined.Fingerprint
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material.icons.outlined.QrCode2
import androidx.compose.material.icons.outlined.Restore
import androidx.compose.material.icons.outlined.Share
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.fragment.app.FragmentActivity
import fly.buraq.android.core.BuraqRepository
import fly.buraq.android.core.Formatters
import fly.buraq.android.core.readable
import fly.buraq.android.core.GuideCues
import fly.buraq.android.platform.BiometricGate
import fly.buraq.android.platform.CustomTabsHelper
import fly.buraq.android.ui.components.ButtonLeadingIcon
import fly.buraq.android.ui.components.PassphraseVisibilityToggle
import fly.buraq.android.ui.components.SmoothSpinner
import fly.buraq.android.ui.components.ProblemBanner
import fly.buraq.android.ui.components.QrScanPassSheet
import fly.buraq.android.ui.components.SurfaceCard
import fly.buraq.android.ui.components.TransferProgressBar
import fly.buraq.android.ui.guide.RegisterGuideCue
import fly.buraq.android.ui.guide.guideTarget
import fly.buraq.android.ui.theme.BuraqThemeTokens
import fly.buraq.android.platform.readLinksBackup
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
        val result = runCatching { session.list() }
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
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            Text(
                text = "Your links",
                style = MaterialTheme.typography.displaySmall.copy(fontStyle = FontStyle.Italic),
                color = colors.brand,
                modifier = Modifier.padding(horizontal = 18.dp),
            )
            SurfaceCard {
                Icon(Icons.Outlined.Fingerprint, contentDescription = null, tint = colors.accent, modifier = Modifier.size(34.dp))
                Text("Saved links are locked", style = MaterialTheme.typography.titleLarge, color = colors.ink)
                Text(
                    "Links created on this phone stay locked until you verify.",
                    style = MaterialTheme.typography.bodyMedium,
                    color = colors.muted,
                )
                Button(
                    onClick = { session.unlock(activity) { unlocked = true } },
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(14.dp),
                    colors = ButtonDefaults.buttonColors(
                        containerColor = colors.button,
                        contentColor = colors.buttonInk,
                    ),
                ) {
                    Text("Unlock", maxLines = 1, softWrap = false)
                }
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
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            item {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(start = 18.dp, end = 8.dp, top = 12.dp, bottom = 4.dp),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Column(modifier = Modifier.weight(1f)) {
                        Text(
                            text = "Your links",
                            style = MaterialTheme.typography.displaySmall.copy(fontStyle = FontStyle.Italic),
                            color = colors.brand,
                        )
                        Text(
                            text = "Tap any link for full details, QR, or burn.",
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.muted,
                        )
                    }
                    Row {
                        IconButton(
                            onClick = { backupMode = "export" },
                            modifier = Modifier.guideTarget("links-backup"),
                        ) {
                            Icon(Icons.Outlined.Backup, contentDescription = "Back up links", tint = colors.ink)
                        }
                        IconButton(onClick = { openBackupLauncher.launch(arrayOf("*/*")) }) {
                            Icon(Icons.Outlined.Restore, contentDescription = "Restore backup", tint = colors.ink)
                        }
                    }
                }
            }

            linksError?.let { err ->
                item {
                    ProblemBanner(message = err)
                }
            }

            listInfo?.storageIssue?.let { issue ->
                item {
                    Surface(
                        shape = RoundedCornerShape(14.dp),
                        color = colors.lit,
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 16.dp),
                    ) {
                        Text(
                            text = issue,
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.ink,
                            modifier = Modifier.padding(12.dp),
                        )
                    }
                }
            }

            if (listInfo == null) {
                // Still reading, or the error above says why there is nothing: never claim it is empty.
                if (linksError == null) {
                    item {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(24.dp),
                            horizontalArrangement = Arrangement.Center,
                        ) {
                            SmoothSpinner(size = 22.dp, color = colors.accent)
                        }
                    }
                }
            } else if (rows.isEmpty()) {
                item {
                    SurfaceCard {
                        Text("No open links", style = MaterialTheme.typography.titleMedium, color = colors.ink)
                        Text(
                            "Links you send from this phone appear here so you can copy, share, show a QR code, or burn them early.",
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.muted,
                        )
                    }
                }
            } else {
                items(rows, key = { it.id }) { row ->
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .animateItem()
                            .background(colors.surface)
                            .clickable { selectedRowId = row.id },
                    ) {
                        HorizontalDivider(thickness = 1.dp, color = colors.line)
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 18.dp, vertical = 15.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    Text(
                                        text = row.name,
                                        style = MaterialTheme.typography.titleMedium,
                                        color = colors.ink,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                        modifier = Modifier.weight(1f, fill = false),
                                    )
                                    val rowBadge = when {
                                        row.state == "uploading" -> "UPLOADING"
                                        row.state == "closing" -> "CLOSING"
                                        row.state == "offline" -> "OFFLINE"
                                        row.exhausted || row.state == "exhausted" -> "LAST DOWNLOAD"
                                        else -> null
                                    }
                                    if (rowBadge != null) {
                                        Surface(shape = RoundedCornerShape(6.dp), color = colors.lit) {
                                            Text(
                                                text = rowBadge,
                                                style = MaterialTheme.typography.labelSmall,
                                                color = colors.accent,
                                                modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
                                            )
                                        }
                                    }
                                }
                                if (row.state != "recovered") Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    Text(
                                        text = Formatters.bytes(row.size.toLong()),
                                        style = MaterialTheme.typography.bodySmall,
                                        color = colors.muted,
                                    )
                                    val dl = row.downloads
                                    val maxDl = row.maxDownloads
                                    if (row.exhausted || row.state == "exhausted") {
                                        Text(
                                            text = "· Last download in progress",
                                            style = MaterialTheme.typography.bodySmall,
                                            color = colors.subtle,
                                        )
                                    } else if (row.state == "offline") {
                                        Text(
                                            text = "· Could not check offline",
                                            style = MaterialTheme.typography.bodySmall,
                                            color = colors.subtle,
                                        )
                                    } else if (dl != null && maxDl != null) {
                                        val maxTxt = if (maxDl.toInt() >= Formatters.UNLIMITED_DOWNLOADS) "∞" else maxDl.toString()
                                        Text(
                                            text = "· $dl/$maxTxt downloads",
                                            style = MaterialTheme.typography.bodySmall,
                                            color = colors.subtle,
                                        )
                                    }
                                    if (row.expires > 0u) {
                                        Text(
                                            text = "· ${Formatters.timeLeft(row.expires.toLong())}",
                                            style = MaterialTheme.typography.bodySmall,
                                            color = colors.subtle,
                                        )
                                    }
                                }
                            }
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(4.dp),
                            ) {
                                if (row.locked) {
                                    Icon(Icons.Outlined.Lock, contentDescription = "Passphrase", tint = colors.muted, modifier = Modifier.size(16.dp))
                                }
                                Icon(
                                    imageVector = Icons.AutoMirrored.Outlined.KeyboardArrowRight,
                                    contentDescription = "Details",
                                    tint = colors.subtle,
                                    modifier = Modifier.size(20.dp),
                                )
                            }
                        }
                        HorizontalDivider(thickness = 1.dp, color = colors.line)
                    }
                }
            }

            item { Spacer(Modifier.height(16.dp)) }
        }
    }

    selectedRow?.let { row ->
        val shareDisabled = row.exhausted || row.state == "exhausted" || row.state == "closing"
        ModalBottomSheet(
            onDismissRequest = { selectedRowId = null },
            sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
            containerColor = colors.surface,
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .navigationBarsPadding()
                    .padding(horizontal = 20.dp, vertical = 8.dp),
                verticalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    val statusLabel = when {
                        row.state == "uploading" -> "UPLOADING"
                        row.state == "closing" -> "CLOSING WHEN ONLINE"
                        row.state == "offline" -> "OFFLINE · UNCHECKED"
                        row.exhausted || row.state == "exhausted" -> "LAST DOWNLOAD IN PROGRESS"
                        row.state == "active" -> "LIVE"
                        else -> "SAVED"
                    }
                    Surface(shape = RoundedCornerShape(8.dp), color = colors.lit) {
                        Text(
                            text = statusLabel,
                            style = MaterialTheme.typography.labelSmall,
                            color = colors.accent,
                            modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp),
                        )
                    }
                    if (row.locked) {
                        Surface(shape = RoundedCornerShape(8.dp), color = colors.soft) {
                            Row(
                                modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(4.dp),
                            ) {
                                Icon(Icons.Outlined.Lock, contentDescription = null, tint = colors.muted, modifier = Modifier.size(12.dp))
                                Text("PASSPHRASE", style = MaterialTheme.typography.labelSmall, color = colors.muted)
                            }
                        }
                    }
                }

                Text(row.name, style = MaterialTheme.typography.titleLarge, color = colors.ink)

                if (row.state != "recovered") Surface(
                    shape = RoundedCornerShape(14.dp),
                    color = colors.soft,
                    border = BorderStroke(1.dp, colors.line),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Column(
                        modifier = Modifier.padding(14.dp),
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Row(modifier = Modifier.fillMaxWidth()) {
                            LinkDetailStat(
                                label = "File size",
                                value = Formatters.bytes(row.size.toLong()),
                                modifier = Modifier.weight(1f),
                            )
                            val dl = row.downloads
                            val maxDl = row.maxDownloads
                            val dlText = when {
                                row.exhausted || row.state == "exhausted" -> "Last download in progress"
                                row.state == "offline" -> "Offline"
                                dl == null || maxDl == null -> "Checking"
                                maxDl.toInt() >= Formatters.UNLIMITED_DOWNLOADS -> "$dl · Unlimited"
                                else -> "$dl of $maxDl"
                            }
                            LinkDetailStat(
                                label = "Downloads",
                                value = dlText,
                                modifier = Modifier.weight(1f),
                            )
                        }
                        Row(modifier = Modifier.fillMaxWidth()) {
                            LinkDetailStat(
                                label = "Expires",
                                value = if (row.expires > 0u) Formatters.timeLeft(row.expires.toLong()) else "Unknown",
                                modifier = Modifier.weight(1f),
                            )
                            LinkDetailStat(
                                label = "Created",
                                value = if (row.created > 0u) Formatters.relativeTime(row.created.toLong()) else "Just now",
                                modifier = Modifier.weight(1f),
                            )
                        }
                        val dl = row.downloads
                        val maxDl = row.maxDownloads
                        if (dl != null && maxDl != null && maxDl > 0u && maxDl.toInt() < Formatters.UNLIMITED_DOWNLOADS) {
                            TransferProgressBar(progress = (dl.toFloat() / maxDl.toFloat()).coerceIn(0f, 1f), label = "Downloads used")
                        }
                    }
                }

                if (!shareDisabled) row.link?.let { link ->
                    Surface(
                        shape = RoundedCornerShape(12.dp),
                        color = colors.zone,
                        border = BorderStroke(1.dp, colors.line),
                        modifier = Modifier
                            .fillMaxWidth()
                            .clickable {
                                repo.copyCredentialToClipboard("Buraq link", link, "Link copied")
                            },
                    ) {
                        Row(
                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Text(
                                text = link,
                                style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
                                color = colors.muted,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.weight(1f),
                            )
                            Icon(
                                imageVector = Icons.Outlined.ContentCopy,
                                contentDescription = "Copy link",
                                tint = colors.accent,
                                modifier = Modifier.size(16.dp),
                            )
                        }
                    }

                    Button(
                        onClick = {
                            selectedRowId = null
                            CustomTabsHelper.shareText(context, link, "Share Buraq link")
                        },
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(50.dp),
                        shape = RoundedCornerShape(14.dp),
                        colors = ButtonDefaults.buttonColors(
                            containerColor = colors.button,
                            contentColor = colors.buttonInk,
                        ),
                    ) {
                        Icon(Icons.Outlined.Share, contentDescription = null, modifier = Modifier.size(18.dp))
                        Spacer(Modifier.size(8.dp))
                        Text("Share link", maxLines = 1, softWrap = false)
                    }
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        OutlinedButton(
                            onClick = {
                                repo.copyCredentialToClipboard("Buraq link", link, "Link copied")
                                selectedRowId = null
                            },
                            modifier = Modifier.weight(1f),
                            shape = RoundedCornerShape(14.dp),
                            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
                        ) {
                            Icon(Icons.Outlined.ContentCopy, contentDescription = null, modifier = Modifier.size(17.dp))
                            Spacer(Modifier.size(6.dp))
                            Text("Copy", maxLines = 1, softWrap = false)
                        }
                        OutlinedButton(
                            onClick = {
                                qrRowId = row.id
                                selectedRowId = null
                            },
                            modifier = Modifier.weight(1f),
                            shape = RoundedCornerShape(14.dp),
                            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
                        ) {
                            Icon(Icons.Outlined.QrCode2, contentDescription = null, modifier = Modifier.size(17.dp))
                            Spacer(Modifier.size(6.dp))
                            Text("Show QR", maxLines = 1, softWrap = false)
                        }
                    }
                }
                TextButton(
                    onClick = {
                        burnRow = row
                        selectedRowId = null
                    },
                ) {
                    Icon(Icons.Outlined.DeleteOutline, contentDescription = null, tint = colors.error, modifier = Modifier.size(18.dp))
                    Spacer(Modifier.size(6.dp))
                    Text(if (row.state == "recovered") "Remove recovered link" else "Burn link now", color = colors.error, maxLines = 1, softWrap = false)
                }
                Spacer(Modifier.height(8.dp))
            }
        }
    }

    qrRow?.let { row ->
        val link = row.link
        val matrix = remember(link) { link?.let { repo.generateQr(it) } }
        if (link != null && matrix != null) {
            QrScanPassSheet(
                title = row.name,
                subtitle = if (row.state == "recovered") "Recovered from backup · Needs internet" else "${Formatters.bytes(row.size.toLong())} · Needs internet",
                value = link,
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
        AlertDialog(
            onDismissRequest = { burnRow = null },
            title = { Text(if (recovered) "Remove this recovered link?" else "Burn ${row.name}?") },
            text = { Text(if (recovered) "This removes the copy saved on this phone." else "The link stops working immediately and its encrypted files are deleted.") },
            confirmButton = {
                TextButton(
                    onClick = {
                        burnRow = null
                        scope.launch {
                            val result = runCatching { session.remove(row.id) }
                            ensureActive()
                            result.onSuccess {
                                repo.showMessage(if (recovered) "Recovered link removed" else "Link burned and deleted")
                                refresh()
                            }.onFailure { repo.showMessage(it.readable("Could not remove link.")) }
                        }
                    },
                ) {
                    Text(if (recovered) "Remove" else "Burn now", color = colors.error, maxLines = 1, softWrap = false)
                }
            },
            dismissButton = {
                TextButton(onClick = { burnRow = null }) { Text("Cancel", maxLines = 1, softWrap = false) }
            },
        )
    }

    backupMode?.let { mode ->
        var pass by remember { mutableStateOf("") }
        var passVisible by remember { mutableStateOf(false) }
        var backupBusy by remember { mutableStateOf(false) }
        ModalBottomSheet(
            onDismissRequest = {
                if (!backupBusy) {
                    backupMode = null
                    pendingBackupBytes = null
                }
            },
            sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
            containerColor = colors.surface,
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .navigationBarsPadding()
                    .imePadding()
                    .padding(horizontal = 20.dp, vertical = 8.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Text(
                    text = if (mode == "export") "Back up links (.buraq)" else "Restore backup",
                    style = MaterialTheme.typography.titleLarge,
                    color = colors.ink,
                )
                Text(
                    text = if (mode == "export") {
                        "Choose a passphrase to lock this backup. Without it nobody can open the file, not even you."
                    } else {
                        "Enter the passphrase this backup was locked with. Backups move between Android, Web, and Desktop."
                    },
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.muted,
                )
                OutlinedTextField(
                    value = pass,
                    onValueChange = { pass = it },
                    label = { Text("Backup passphrase") },
                    visualTransformation = if (passVisible) VisualTransformation.None else PasswordVisualTransformation(),
                    trailingIcon = { PassphraseVisibilityToggle(passVisible) { passVisible = it } },
                    keyboardOptions = KeyboardOptions(
                        keyboardType = KeyboardType.Password,
                        autoCorrectEnabled = false,
                        imeAction = ImeAction.Done,
                    ),
                    singleLine = true,
                    enabled = !backupBusy,
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(14.dp),
                )
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    TextButton(onClick = { backupMode = null }, enabled = !backupBusy) {
                        Text("Cancel", maxLines = 1, softWrap = false)
                    }
                    Button(
                        onClick = {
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
                                        repo.showMessage("Restored $restored · Already saved $existing · Skipped $skipped")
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
                        },
                        enabled = !backupBusy && pass.length >= 4,
                        shape = RoundedCornerShape(12.dp),
                        colors = ButtonDefaults.buttonColors(
                            containerColor = colors.button,
                            contentColor = colors.buttonInk,
                            disabledContainerColor = colors.button.copy(alpha = 0.62f),
                            disabledContentColor = colors.buttonInk.copy(alpha = 0.85f),
                        ),
                    ) {
                        if (backupBusy) {
                            ButtonLeadingIcon(loading = true, tint = colors.buttonInk, size = 16.dp)
                            Spacer(Modifier.size(8.dp))
                        }
                        Text(if (mode == "export") "Export" else "Restore", maxLines = 1, softWrap = false)
                    }
                }
                Spacer(Modifier.height(8.dp))
            }
        }
    }
}

@Composable
private fun LinkDetailStat(
    label: String,
    value: String,
    modifier: Modifier = Modifier,
) {
    val colors = BuraqThemeTokens.colors
    Column(modifier = modifier, verticalArrangement = Arrangement.spacedBy(2.dp)) {
        Text(label, style = MaterialTheme.typography.bodySmall, color = colors.subtle)
        Text(value, style = MaterialTheme.typography.titleSmall, color = colors.ink)
    }
}

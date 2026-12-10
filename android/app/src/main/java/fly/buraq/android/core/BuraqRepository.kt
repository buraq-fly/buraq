// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.core

import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.net.Uri
import android.os.Build
import androidx.fragment.app.FragmentActivity
import fly.buraq.android.platform.BiometricGate
import fly.buraq.android.platform.copyCredential
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.ensureActive
import fly.buraq.android.BuildConfig
import fly.buraq.android.platform.ApkUpdater
import fly.buraq.android.platform.ContentStreamOpener
import fly.buraq.android.platform.MediaStorePublisher
import fly.buraq.android.platform.PasskeyManager
import fly.buraq.android.platform.PasskeyOutcome
import fly.buraq.android.platform.PickedUri
import fly.buraq.android.platform.PublishedDownload
import fly.buraq.android.platform.TransferForegroundService
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import uniffi.buraq_mobile.AccountInfo
import uniffi.buraq_mobile.BillingStatusInfo
import uniffi.buraq_mobile.BrowserAuthCallbacks
import uniffi.buraq_mobile.BuraqEngine
import uniffi.buraq_mobile.FileDetailsInfo
import uniffi.buraq_mobile.FoundLinkInfo
import uniffi.buraq_mobile.GiftCheckInfo
import uniffi.buraq_mobile.GiftRefreshInfo
import uniffi.buraq_mobile.GiftStartInfo
import uniffi.buraq_mobile.InboxDeviceInfo
import uniffi.buraq_mobile.InboxSnapshot
import uniffi.buraq_mobile.InputKind
import uniffi.buraq_mobile.MobileException
import uniffi.buraq_mobile.NearbyFindCallbacks
import uniffi.buraq_mobile.PlansInfo
import uniffi.buraq_mobile.ProblemInfo
import uniffi.buraq_mobile.QrMatrixInfo
import uniffi.buraq_mobile.ReceiveCallbacks
import uniffi.buraq_mobile.RecipientCheckInfo
import uniffi.buraq_mobile.SelectionInfo
import uniffi.buraq_mobile.SendCallbacks
import uniffi.buraq_mobile.SendChoice
import uniffi.buraq_mobile.SentInfo
import uniffi.buraq_mobile.SupportInfo
import uniffi.buraq_mobile.TransferOptionsInfo
import uniffi.buraq_mobile.UpdateInfo
import uniffi.buraq_mobile.UpdateProgressCallback
import java.io.File
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicBoolean

data class TurnstilePrompt(
    val action: String,
    val deferred: CompletableDeferred<String?>,
)

data class BrowserAuthPrompt(
    val code: String,
    val browserUrl: String,
    val deviceUrl: String,
    val title: String,
)

data class SendUiState(
    val picked: List<PickedUri> = emptyList(),
    val selection: SelectionInfo? = null,
    val jobId: ULong? = null,
    val phase: SendPhase = SendPhase.IDLE,
    val link: String? = null,
    val sent: SentInfo? = null,
    val activityLabel: String? = null,
    val done: Long = 0L,
    val total: Long = 0L,
    val bytesPerSec: Long = 0L,
    val nearbyCode: String? = null,
    val nearbyReceiving: Int = 0,
    val nearbyReceived: Int = 0,
    val nearbyOnly: Boolean = false,
    val browserVerify: BrowserAuthPrompt? = null,
    val warning: String? = null,
    val problem: ProblemInfo? = null,
)

enum class SendPhase { IDLE, SELECTED, PREPARING, UPLOADING, DONE, FAILED }

/**
 * The link settings for the next send. Kept here rather than in the Send screen, so switching
 * tabs, rotating or opening the share sheet never silently drops a passphrase or recipient the
 * person already chose. [touched] stops server defaults from overwriting their choices.
 */
data class SendDraft(
    val ttlMinutes: Int = 12 * 60,
    val downloads: Int = 5,
    val passphrase: String = "",
    val recipients: List<String> = emptyList(),
    val autoUnlockInbox: Boolean = false,
    val touched: Boolean = false,
)

data class ReceiveUiState(
    val input: String = "",
    val jobId: ULong? = null,
    val phase: ReceivePhase = ReceivePhase.IDLE,
    val found: FoundLinkInfo? = null,
    val file: FileDetailsInfo? = null,
    val nearbyOffer: NearbyOfferInfo? = null,
    val activityLabel: String? = null,
    val done: Long = 0L,
    val total: Long = 0L,
    val bytesPerSec: Long = 0L,
    val senderDone: Long = 0L,
    val senderReady: Long = 0L,
    val senderNextLeft: Long? = null,
    val senderBytesPerSec: Long = 0L,
    val viaNearby: Boolean = false,
    val published: PublishedDownload? = null,
    val problem: ProblemInfo? = null,
    val unlockedWithPassphrase: Boolean = false,
    val unlocking: Boolean = false,
)

data class NearbyOfferInfo(
    val searchId: ULong,
    val name: String,
    val size: Long,
    val archive: Boolean,
    val files: Long,
)

enum class ReceivePhase {
    IDLE,
    LOOKING_UP,
    LOCKED,
    READY,
    NEARBY_OFFER,
    DOWNLOADING,
    DONE,
    FAILED,
}

data class UpdateDownloadState(
    val downloading: Boolean = false,
    val done: Long = 0L,
    val total: Long = 0L,
    val error: String? = null,
)

/**
 * Application-scoped state holder bridging Jetpack Compose UI, Android Foreground Service,
 * Credential Manager, MediaStore, and the shared Rust BuraqEngine.
 */
/** Longest the launch screen waits for the account and transfer options before showing the app. */
private const val BOOT_WAIT_MS = 2500L

/** Shortest link lifetime the app offers. */
const val MIN_TTL_MINUTES = 5

class BuraqRepository(private val context: Context) {
    val prefs = Prefs(context)
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val opener = ContentStreamOpener(context)
    private val activeSendJobId = AtomicLong(0L)
    private val activeReceiveJobId = AtomicLong(0L)

    val platformHooks = PlatformHooks(context) { busy ->
        if (!busy) {
            TransferForegroundService.stop(context)
        }
    }

    private val engine: BuraqEngine by lazy {
        val stateDir = File(context.noBackupFilesDir, "buraq-android")
        BuraqEngine(
            stateDir = stateDir.absolutePath,
            serverOrigin = BuildConfig.BURAQ_DEFAULT_SERVER,
            appVersion = BuildConfig.VERSION_NAME.substringBefore("-debug"),
            releaseKey = BuildConfig.BURAQ_RELEASE_KEY.takeIf { it.isNotBlank() },
            platform = platformHooks,
        )
    }

    private val _bootReady = MutableStateFlow(false)
    val bootReady: StateFlow<Boolean> = _bootReady.asStateFlow()

    private val _account = MutableStateFlow<AccountInfo?>(null)
    val account: StateFlow<AccountInfo?> = _account.asStateFlow()

    private val _accountLoaded = MutableStateFlow(false)
    val accountLoaded: StateFlow<Boolean> = _accountLoaded.asStateFlow()

    private val _plans = MutableStateFlow<PlansInfo?>(null)
    val plans: StateFlow<PlansInfo?> = _plans.asStateFlow()

    private val _support = MutableStateFlow<SupportInfo?>(null)
    val support: StateFlow<SupportInfo?> = _support.asStateFlow()

    private val _billing = MutableStateFlow<BillingStatusInfo?>(null)
    val billing: StateFlow<BillingStatusInfo?> = _billing.asStateFlow()

    private val _transferOptions = MutableStateFlow<TransferOptionsInfo?>(null)
    val transferOptions: StateFlow<TransferOptionsInfo?> = _transferOptions.asStateFlow()

    private val _send = MutableStateFlow(SendUiState())
    val send: StateFlow<SendUiState> = _send.asStateFlow()

    private val _draft = MutableStateFlow(SendDraft())
    val draft: StateFlow<SendDraft> = _draft.asStateFlow()

    private val _receive = MutableStateFlow(ReceiveUiState())
    val receive: StateFlow<ReceiveUiState> = _receive.asStateFlow()


    private val _linkCount = MutableStateFlow(0)
    val linkCount: StateFlow<Int> = _linkCount.asStateFlow()

    private val _inbox = MutableStateFlow<InboxSnapshot?>(null)
    val inbox: StateFlow<InboxSnapshot?> = _inbox.asStateFlow()

    private val _inboxDevices = MutableStateFlow<List<InboxDeviceInfo>>(emptyList())
    val inboxDevices: StateFlow<List<InboxDeviceInfo>> = _inboxDevices.asStateFlow()

    private val _inboxEnrolling = MutableStateFlow(false)
    val inboxEnrolling: StateFlow<Boolean> = _inboxEnrolling.asStateFlow()

    private val _nearbyEnabled = MutableStateFlow(true)
    val nearbyEnabled: StateFlow<Boolean> = _nearbyEnabled.asStateFlow()

    private val _update = MutableStateFlow<UpdateInfo?>(null)
    val update: StateFlow<UpdateInfo?> = _update.asStateFlow()

    private val _updateDownload = MutableStateFlow(UpdateDownloadState())
    val updateDownload: StateFlow<UpdateDownloadState> = _updateDownload.asStateFlow()

    private val _turnstile = MutableStateFlow<TurnstilePrompt?>(null)
    val turnstile: StateFlow<TurnstilePrompt?> = _turnstile.asStateFlow()

    private val _browserAuth = MutableStateFlow<BrowserAuthPrompt?>(null)
    val browserAuth: StateFlow<BrowserAuthPrompt?> = _browserAuth.asStateFlow()

    private val _authError = MutableStateFlow<String?>(null)
    val authError: StateFlow<String?> = _authError.asStateFlow()

    private val _authBusy = MutableStateFlow(false)
    val authBusy: StateFlow<Boolean> = _authBusy.asStateFlow()

    private val _snackbar = MutableStateFlow<String?>(null)
    val snackbar: StateFlow<String?> = _snackbar.asStateFlow()

    /**
     * Loads what the first screen needs. The launch screen waits only for the local settings and
     * for the account and its transfer options, and for at most [BOOT_WAIT_MS]: everything else
     * fills in once the app is showing. Loads that outlast the wait keep running instead of
     * being cancelled, so a slow network never leaves the plans or options empty for the session.
     */
    fun bootstrap() {
        scope.launch {
            val local = launch {
                runCatching { engine.nearbySetting() }.onSuccess { _nearbyEnabled.value = it }
                runCatching { engine.linksCount().toInt() }.onSuccess { _linkCount.value = it }
            }
            launch { runCatching { engine.plans() }.onSuccess { _plans.value = it } }
            launch { runCatching { engine.supportInfo() }.onSuccess { _support.value = it } }
            val essentials = launch {
                val acc = runCatching { engine.account() }.getOrNull()
                _account.value = acc
                _accountLoaded.value = true
                if (acc != null) {
                    refreshInbox()
                } else {
                    _inbox.value = null
                    _inboxDevices.value = emptyList()
                }
                runCatching { engine.transferOptions(acc != null) }.onSuccess { setTransferOptions(it) }
            }
            withTimeoutOrNull(BOOT_WAIT_MS) {
                local.join()
                essentials.join()
            }
            _bootReady.value = true
            checkUpdate()
        }
    }

    fun clearSnackbar() {
        _snackbar.value = null
    }

    fun showMessage(msg: String) {
        _snackbar.value = msg
    }

    fun copyToClipboard(label: String, text: String, toastMessage: String = "Copied to clipboard") {
        val cm = context.getSystemService(ClipboardManager::class.java)
        cm?.setPrimaryClip(ClipData.newPlainText(label, text))
        showMessage(toastMessage)
    }

    fun copyCredentialToClipboard(label: String, text: String, message: String) {
        copyCredential(context, label, text)
        showMessage(message)
    }

    fun refreshAccount() {
        scope.launch {
            val acc = runCatching { engine.account() }.getOrNull()
            _account.value = acc
            _accountLoaded.value = true
            refreshTransferOptions(acc != null)
            if (acc != null) {
                refreshInbox()
            } else {
                _inbox.value = null
                _inboxDevices.value = emptyList()
            }
        }
    }

    fun refreshPlans() {
        scope.launch {
            runCatching { engine.plans() }.onSuccess { _plans.value = it }
        }
    }

    fun refreshTransferOptions(signedIn: Boolean = _account.value != null) {
        scope.launch {
            runCatching { engine.transferOptions(signedIn) }.onSuccess { setTransferOptions(it) }
        }
    }

    /** Stores new options, adopting their defaults for a draft nobody has changed yet. */
    private fun setTransferOptions(options: TransferOptionsInfo?) {
        _transferOptions.value = options
        if (options == null) return
        _draft.update { d ->
            val minTtl = MIN_TTL_MINUTES
            val maxTtl = options.maxTtlMinutes.toInt().coerceAtLeast(minTtl)
            val maxDl = if (options.unlimitedDownloads) Int.MAX_VALUE else options.maxDownloads.toInt().coerceAtLeast(1)
            val base = if (d.touched) {
                d
            } else {
                d.copy(ttlMinutes = options.defaultTtlMinutes.toInt(), downloads = options.defaultMaxDownloads.toInt())
            }
            base.copy(
                ttlMinutes = base.ttlMinutes.coerceIn(minTtl, maxTtl),
                downloads = base.downloads.coerceIn(1, maxDl),
            )
        }
    }

    fun updateDraft(change: (SendDraft) -> SendDraft) {
        _draft.update { change(it).copy(touched = true) }
    }

    /** Clears the passphrase and recipients for the next send; expiry and limits are kept. */
    fun clearDraftSecrets() {
        _draft.update { it.copy(passphrase = "", recipients = emptyList(), autoUnlockInbox = false) }
    }

    fun refreshLinkCount() {
        scope.launch {
            runCatching { engine.linksCount().toInt() }.onSuccess { _linkCount.value = it }
        }
    }

    fun refreshInbox() {
        if (_account.value == null) return
        scope.launch { refreshInboxNow() }
    }

    /** Refreshes the inbox and returns once it has, for pull-to-refresh. */
    suspend fun refreshInboxNow() {
        if (_account.value == null) return
        withContext(Dispatchers.IO) {
            runCatching { engine.inboxList() }.onSuccess { _inbox.value = it }
            runCatching { engine.inboxDevices() }.onSuccess { _inboxDevices.value = it }
        }
    }

    fun checkUpdate() {
        scope.launch {
            val ver = BuildConfig.VERSION_NAME.substringBefore("-debug")
            runCatching { engine.checkUpdate(ver) }.onSuccess { _update.value = it }
        }
    }

    fun acknowledgeGift(giftId: Long) {
        scope.launch {
            runCatching { engine.acknowledgeGift(giftId) }
            refreshAccount()
        }
    }

    fun setNearbyEnabled(enabled: Boolean) {
        scope.launch {
            runCatching { engine.setNearbySetting(enabled) }.onSuccess {
                _nearbyEnabled.value = enabled
            }
        }
    }

    // --- Turnstile ---

    fun completeTurnstile(token: String?) {
        val current = _turnstile.value ?: return
        _turnstile.value = null
        current.deferred.complete(token)
    }

    private suspend fun requestTurnstileToken(action: String): String? {
        _turnstile.value?.deferred?.complete(null)
        val deferred = CompletableDeferred<String?>()
        _turnstile.value = TurnstilePrompt(action = action, deferred = deferred)
        val result = withTimeoutOrNull(180_000L) { deferred.await() }
        if (_turnstile.value?.deferred === deferred) {
            _turnstile.value = null
        }
        return result
    }

    // --- Auth (Native Credential Manager + Custom Tabs fallback) ---

    fun clearAuthError() {
        _authError.value = null
    }

    fun signInWithPasskey(activity: Activity, username: String? = null) {
        scope.launch {
            _authError.value = null
            _authBusy.value = true
            try {
                val challenge = engine.passkeyLoginStart(username?.trim()?.takeIf { it.isNotEmpty() })
                val outcome = withContext(Dispatchers.Main) {
                    PasskeyManager.signIn(activity, challenge.requestJson)
                }
                when (outcome) {
                    is PasskeyOutcome.Success -> {
                        val acc = engine.passkeyLoginFinish(challenge.ceremony, outcome.responseJson)
                        _account.value = acc
                        _accountLoaded.value = true
                        refreshTransferOptions(true)
                        refreshInbox()
                        refreshBilling()
                        showMessage("Signed in as @${acc.username}")
                    }

                    PasskeyOutcome.Cancelled -> Unit
                    is PasskeyOutcome.FallbackNeeded -> {
                        _authError.value = "${outcome.reason} You can also sign in with your browser below."
                    }
                }
            } catch (e: Exception) {
                _authError.value = e.message ?: "Could not sign in with passkey."
            } finally {
                _authBusy.value = false
            }
        }
    }

    fun registerWithPasskey(activity: Activity, username: String) {
        scope.launch {
            _authError.value = null
            _authBusy.value = true
            try {
                val ts = requestTurnstileToken("register")
                if (ts == null) {
                    _authBusy.value = false
                    startBrowserAuth(create = true)
                    return@launch
                }
                val challenge = engine.passkeyRegisterStart(username.trim(), ts)
                val outcome = withContext(Dispatchers.Main) {
                    PasskeyManager.register(activity, challenge.requestJson)
                }
                when (outcome) {
                    is PasskeyOutcome.Success -> {
                        val acc = engine.passkeyRegisterFinish(challenge.ceremony, outcome.responseJson)
                        _account.value = acc
                        _accountLoaded.value = true
                        refreshTransferOptions(true)
                        refreshInbox()
                        refreshBilling()
                        showMessage("Welcome, @${acc.username}")
                    }

                    PasskeyOutcome.Cancelled -> Unit
                    is PasskeyOutcome.FallbackNeeded -> {
                        _authError.value = "${outcome.reason} Use Create in browser below instead."
                    }
                }
            } catch (e: Exception) {
                _authError.value = e.message ?: "Could not create account."
            } finally {
                _authBusy.value = false
            }
        }
    }

    fun startBrowserAuth(create: Boolean) {
        _authError.value = null
        _authBusy.value = true
        scope.launch {
            runCatching {
                engine.browserSignInStart(
                    create = create,
                    callbacks = object : BrowserAuthCallbacks {
                        override fun onCode(
                            code: String,
                            browserUrl: String,
                            deviceUrl: String,
                            expiresIn: ULong,
                        ) {
                            _browserAuth.value = BrowserAuthPrompt(
                                code = code,
                                browserUrl = browserUrl,
                                deviceUrl = deviceUrl,
                                title = if (create) "Create your Buraq account" else "Sign in to Buraq",
                            )
                        }

                        override fun onSignedIn(account: AccountInfo) {
                            _browserAuth.value = null
                            _authBusy.value = false
                            _account.value = account
                            _accountLoaded.value = true
                            refreshTransferOptions(true)
                            refreshInbox()
                            refreshBilling()
                            showMessage("Signed in as @${account.username}")
                        }

                        override fun onFailed(problem: ProblemInfo) {
                            _browserAuth.value = null
                            _authBusy.value = false
                            if (!problem.cancelled) {
                                _authError.value = problem.message
                            }
                        }
                    },
                )
            }.onFailure { e ->
                _authBusy.value = false
                _authError.value = e.message ?: "Could not start browser sign-in."
            }
        }
    }

    fun cancelBrowserAuth() {
        engine.browserSignInCancel()
        _browserAuth.value = null
        _authBusy.value = false
    }

    fun signOut() {
        scope.launch {
            runCatching { engine.signOut() }
            _account.value = null
            _inbox.value = null
            _inboxDevices.value = emptyList()
            _billing.value = null
            refreshTransferOptions(false)
            showMessage("Signed out")
        }
    }

    // --- Sending ---

    private var selectionJob: Job? = null

    fun classifyInput(text: String): InputKind = engine.classifyInput(text)

    fun selectUris(uris: List<Uri>, append: Boolean = false, selectionScope: CoroutineScope = scope) {
        if (uris.isEmpty()) return
        selectionJob?.cancel()
        val existing = if (append) _send.value.picked else emptyList()
        selectionJob = selectionScope.launch(Dispatchers.IO) {
            try {
                val mergedUris = (existing.map { it.uri } + uris).distinct()
                val inspected = opener.inspect(mergedUris)
                val selection = engine.prepareSelection(opener.toDescriptors(inspected), opener)
                ensureActive()
                _send.update {
                    SendUiState(
                        picked = inspected,
                        selection = selection,
                        phase = SendPhase.SELECTED,
                    )
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                ensureActive()
                _send.update {
                    it.copy(
                        phase = SendPhase.FAILED,
                        problem = ProblemInfo(
                            message = e.message ?: "Could not read selected files.",
                            hint = null,
                            cancelled = false,
                            passphrase = false,
                            missing = false,
                            outdated = false,
                        ),
                    )
                }
            }
        }
    }

    fun removePickedUri(uri: Uri) {
        val remaining = _send.value.picked.filterNot { it.uri == uri }.map { it.uri }
        if (remaining.isEmpty()) {
            resetSend()
        } else {
            selectUris(remaining, append = false)
        }
    }

    fun resetSend() {
        selectionJob?.cancel()
        completeTurnstile(null)
        _send.value.jobId?.let { id ->
            runCatching { engine.cancelJob(id) }
            runCatching { engine.stopNearbyShare(id) }
        }
        activeSendJobId.set(0L)
        TransferForegroundService.stop(context)
        _send.value = SendUiState()
    }

    fun startSend(choice: SendChoice) {
        val sel = _send.value.selection ?: return
        _send.value.jobId?.let { prevId ->
            runCatching { engine.cancelJob(prevId) }
        }
        completeTurnstile(null)
        _send.update {
            it.copy(
                phase = SendPhase.PREPARING,
                activityLabel = "Preparing transfer",
                problem = null,
                browserVerify = null,
                nearbyOnly = false,
                done = 0L,
                total = sel.size.toLong(),
                bytesPerSec = 0L,
            )
        }
        TransferForegroundService.updateProgress(
            context = context,
            title = "Sending ${sel.name}",
            done = 0L,
            total = sel.size.toLong(),
            bytesPerSec = 0L,
            jobId = -1L,
            statusOverride = "Preparing transfer",
            targetTab = TransferForegroundService.TARGET_SEND,
        )
        scope.launch {
            try {
                val jobId = engine.startSend(
                    selectionId = sel.id,
                    choice = choice,
                    callbacks = object : SendCallbacks {
                        private fun isCurrent(id: ULong): Boolean {
                            val active = activeSendJobId.get()
                            return active == 0L || active == id.toLong()
                        }

                        override fun onLink(jobId: ULong, link: String, sent: SentInfo) {
                            if (!isCurrent(jobId)) return
                            activeSendJobId.set(jobId.toLong())
                            _send.update {
                                it.copy(
                                    jobId = jobId,
                                    phase = SendPhase.UPLOADING,
                                    link = link,
                                    sent = sent,
                                    total = sent.size.toLong(),
                                    activityLabel = "Uploading",
                                    browserVerify = null,
                                )
                            }
                            TransferForegroundService.updateProgress(
                                context = context,
                                title = "Sending ${sent.name}",
                                done = 0L,
                                total = sent.size.toLong(),
                                bytesPerSec = 0L,
                                jobId = jobId.toLong(),
                                link = link,
                                targetTab = TransferForegroundService.TARGET_SEND,
                            )
                            refreshLinkCount()
                        }

                        override fun onTurnstileNeeded(jobId: ULong, action: String): String? {
                            if (!isCurrent(jobId)) return null
                            return runBlocking { requestTurnstileToken(action) }
                        }

                        override fun onBrowserVerify(
                            jobId: ULong,
                            code: String,
                            browserUrl: String,
                            deviceUrl: String,
                        ) {
                            if (!isCurrent(jobId)) return
                            _send.update {
                                it.copy(
                                    browserVerify = BrowserAuthPrompt(
                                        code = code,
                                        browserUrl = browserUrl,
                                        deviceUrl = deviceUrl,
                                        title = "Confirm you are a person",
                                    ),
                                )
                            }
                        }

                        override fun onVerified(jobId: ULong) {
                            if (!isCurrent(jobId)) return
                            _send.update { it.copy(browserVerify = null) }
                        }

                        override fun onActivity(jobId: ULong, label: String) {
                            if (!isCurrent(jobId)) return
                            _send.update { it.copy(activityLabel = label) }
                        }

                        override fun onProgress(
                            jobId: ULong,
                            done: ULong,
                            total: ULong,
                            bytesPerSec: ULong,
                        ) {
                            if (!isCurrent(jobId)) return
                            val d = done.toLong()
                            val t = total.toLong()
                            val bps = bytesPerSec.toLong()
                            _send.update {
                                it.copy(done = d, total = t, bytesPerSec = bps)
                            }
                            val st = _send.value
                            TransferForegroundService.updateProgress(
                                context = context,
                                title = "Sending ${st.sent?.name ?: sel.name}",
                                done = d,
                                total = t,
                                bytesPerSec = bps,
                                jobId = jobId.toLong(),
                                link = st.link,
                                targetTab = TransferForegroundService.TARGET_SEND,
                            )
                        }

                        override fun onNearby(
                            jobId: ULong,
                            code: String?,
                            receiving: UInt,
                            received: UInt,
                        ) {
                            if (!isCurrent(jobId)) return
                            _send.update {
                                it.copy(
                                    nearbyCode = code,
                                    nearbyReceiving = receiving.toInt(),
                                    nearbyReceived = received.toInt(),
                                )
                            }
                        }

                        override fun onLinkWarning(jobId: ULong, message: String) {
                            if (!isCurrent(jobId)) return
                            _send.update { it.copy(warning = message) }
                        }

                        override fun onDone(jobId: ULong) {
                            if (!isCurrent(jobId)) return
                            activeSendJobId.compareAndSet(jobId.toLong(), 0L)
                            val st = _send.value
                            _send.update {
                                it.copy(
                                    phase = SendPhase.DONE,
                                    done = it.total,
                                    activityLabel = "Uploaded",
                                )
                            }
                            TransferForegroundService.stop(context)
                            TransferForegroundService.notifyComplete(
                                context = context,
                                title = "Upload complete",
                                body = "${st.sent?.name ?: sel.name} is ready for download.",
                                targetTab = TransferForegroundService.TARGET_SEND,
                            )
                            prefs.recordGuideSend()
                            clearDraftSecrets()
                            refreshLinkCount()
                        }

                        override fun onFailed(jobId: ULong, problem: ProblemInfo) {
                            if (!isCurrent(jobId)) return
                            activeSendJobId.compareAndSet(jobId.toLong(), 0L)
                            TransferForegroundService.stop(context)
                            _send.update {
                                it.copy(
                                    phase = if (problem.cancelled) SendPhase.SELECTED else SendPhase.FAILED,
                                    problem = if (problem.cancelled) null else problem,
                                    browserVerify = null,
                                )
                            }
                            refreshLinkCount()
                        }
                    },
                )
                activeSendJobId.set(jobId.toLong())
                _send.update { it.copy(jobId = jobId) }
            } catch (e: Exception) {
                TransferForegroundService.stop(context)
                _send.update {
                    it.copy(
                        phase = SendPhase.FAILED,
                        problem = problemFromThrowable(e),
                    )
                }
            }
        }
    }

    fun startNearbyOnlySend() {
        val sel = _send.value.selection ?: return
        _send.value.jobId?.let { prevId ->
            runCatching { engine.cancelJob(prevId) }
        }
        _send.update {
            it.copy(
                phase = SendPhase.PREPARING,
                nearbyOnly = true,
                problem = null,
                activityLabel = "Starting Wi-Fi share",
            )
        }
        TransferForegroundService.updateProgress(
            context = context,
            title = "Nearby: ${sel.name}",
            done = 0L,
            total = 0L,
            bytesPerSec = 0L,
            jobId = -1L,
            statusOverride = "Starting Wi-Fi share",
            targetTab = TransferForegroundService.TARGET_SEND,
        )
        scope.launch {
            try {
                val jobId = engine.startNearbySend(
                    selectionId = sel.id,
                    callbacks = object : SendCallbacks {
                        private fun isCurrent(id: ULong): Boolean {
                            val active = activeSendJobId.get()
                            return active == 0L || active == id.toLong()
                        }

                        override fun onLink(jobId: ULong, link: String, sent: SentInfo) = Unit
                        override fun onTurnstileNeeded(jobId: ULong, action: String): String? = null
                        override fun onBrowserVerify(
                            jobId: ULong,
                            code: String,
                            browserUrl: String,
                            deviceUrl: String,
                        ) = Unit

                        override fun onVerified(jobId: ULong) = Unit
                        override fun onActivity(jobId: ULong, label: String) = Unit
                        override fun onProgress(jobId: ULong, done: ULong, total: ULong, bytesPerSec: ULong) = Unit
                        override fun onNearby(jobId: ULong, code: String?, receiving: UInt, received: UInt) {
                            if (!isCurrent(jobId)) return
                            activeSendJobId.set(jobId.toLong())
                            _send.update {
                                it.copy(
                                    jobId = jobId,
                                    phase = SendPhase.UPLOADING,
                                    nearbyOnly = true,
                                    nearbyCode = code,
                                    nearbyReceiving = receiving.toInt(),
                                    nearbyReceived = received.toInt(),
                                    activityLabel = "Sharing on this Wi-Fi",
                                )
                            }
                            TransferForegroundService.updateProgress(
                                context = context,
                                title = "Nearby: ${sel.name}",
                                done = 0L,
                                total = 0L,
                                bytesPerSec = 0L,
                                jobId = jobId.toLong(),
                                statusOverride = if (receiving > 0u) "Sending to nearby device" else "Waiting for receiver on Wi-Fi",
                                targetTab = TransferForegroundService.TARGET_SEND,
                            )
                        }

                        override fun onLinkWarning(jobId: ULong, message: String) = Unit
                        override fun onDone(jobId: ULong) = Unit
                        override fun onFailed(jobId: ULong, problem: ProblemInfo) {
                            if (!isCurrent(jobId)) return
                            activeSendJobId.compareAndSet(jobId.toLong(), 0L)
                            TransferForegroundService.stop(context)
                            _send.update { it.copy(phase = SendPhase.FAILED, problem = problem) }
                        }
                    },
                )
                activeSendJobId.set(jobId.toLong())
                _send.update { it.copy(jobId = jobId, nearbyOnly = true, phase = SendPhase.UPLOADING) }
            } catch (e: Exception) {
                TransferForegroundService.stop(context)
                _send.update { it.copy(phase = SendPhase.FAILED, problem = problemFromThrowable(e)) }
            }
        }
    }

    fun cancelJob(jobId: ULong) {
        completeTurnstile(null)
        runCatching { engine.cancelJob(jobId) }
        TransferForegroundService.stop(context)
        if (_send.value.jobId == jobId) {
            activeSendJobId.compareAndSet(jobId.toLong(), 0L)
            // The engine deletes a cancelled upload's link on the server, so forget it here too.
            _send.update {
                it.copy(
                    phase = SendPhase.SELECTED,
                    jobId = null,
                    nearbyCode = null,
                    nearbyOnly = false,
                    link = null,
                    sent = null,
                    warning = null,
                    done = 0L,
                    bytesPerSec = 0L,
                )
            }
        }
        if (_receive.value.jobId == jobId) {
            activeReceiveJobId.compareAndSet(jobId.toLong(), 0L)
            _receive.update { it.copy(phase = ReceivePhase.IDLE, jobId = null) }
        }
    }

    // --- Receiving ---

    fun setReceiveInput(text: String) {
        _receive.update { it.copy(input = text, problem = null) }
    }

    private var lookupJob: Job? = null

    fun resetReceive() {
        lookupJob?.cancel()
        lookupJob = null
        _receive.value.jobId?.let { runCatching { engine.cancelJob(it) } }
        activeReceiveJobId.set(0L)
        TransferForegroundService.stop(context)
        _receive.value = ReceiveUiState()
    }

    fun lookupInput(raw: String) {
        val text = raw.trim()
        if (text.isEmpty()) return
        lookupJob?.cancel()
        _receive.value.jobId?.let { runCatching { engine.cancelJob(it) } }
        activeReceiveJobId.set(0L)
        _receive.value = ReceiveUiState(input = text, phase = ReceivePhase.LOOKING_UP)
        lookupJob = scope.launch {
            when (engine.classifyInput(text)) {
                InputKind.LINK -> {
                    try {
                        val found = engine.findLink(text)
                        // Cancelled while the server answered: the person has moved on.
                        ensureActive()
                        _receive.update {
                            it.copy(
                                found = found,
                                file = found.file,
                                phase = if (found.locked) ReceivePhase.LOCKED else ReceivePhase.READY,
                            )
                        }
                    } catch (e: CancellationException) {
                        throw e
                    } catch (e: Exception) {
                        ensureActive()
                        _receive.update {
                            it.copy(phase = ReceivePhase.FAILED, problem = problemFromThrowable(e))
                        }
                    }
                }

                InputKind.NEARBY_CODE -> startNearbyReceiveLookup(text)
                InputKind.UNKNOWN -> {
                    _receive.update {
                        it.copy(
                            phase = ReceivePhase.FAILED,
                            problem = ProblemInfo(
                                message = "Paste a full Buraq link (including the # key) or a 6-word Nearby code.",
                                hint = null,
                                cancelled = false,
                                passphrase = false,
                                missing = false,
                                outdated = false,
                            ),
                        )
                    }
                }
            }
        }
    }

    fun unlockFoundLink(passphrase: String) {
        val found = _receive.value.found ?: return
        if (_receive.value.unlocking) return
        // Stay on the locked ticket with a spinner; Argon2id can take a moment on a phone.
        _receive.update { it.copy(unlocking = true, problem = null) }
        lookupJob = scope.launch {
            try {
                val file = engine.unlockLink(found.id, passphrase)
                ensureActive()
                _receive.update {
                    it.copy(
                        file = file,
                        phase = ReceivePhase.READY,
                        unlockedWithPassphrase = true,
                        unlocking = false,
                    )
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                ensureActive()
                _receive.update {
                    it.copy(phase = ReceivePhase.LOCKED, problem = problemFromThrowable(e), unlocking = false)
                }
            }
        }
    }

    fun startReceiveDownload() {
        val st = _receive.value
        val found = st.found ?: return
        val file = st.file ?: return
        st.jobId?.let { prevId -> runCatching { engine.cancelJob(prevId) } }
        val stagingDir = File(context.noBackupFilesDir, "downloads-staging").apply { mkdirs() }
        _receive.update {
            it.copy(
                phase = ReceivePhase.DOWNLOADING,
                total = file.size.toLong(),
                done = 0L,
                bytesPerSec = 0L,
                activityLabel = "Connecting",
                problem = null,
            )
        }
        TransferForegroundService.updateProgress(
            context = context,
            title = "Receiving ${file.name}",
            done = 0L,
            total = file.size.toLong(),
            bytesPerSec = 0L,
            jobId = -1L,
            statusOverride = "Connecting",
            targetTab = TransferForegroundService.TARGET_RECEIVE,
        )
        scope.launch {
            try {
                val jobId = engine.startReceive(
                    foundId = found.id,
                    stagingDir = stagingDir.absolutePath,
                    useNearby = _nearbyEnabled.value,
                    callbacks = object : ReceiveCallbacks {
                        private fun isCurrent(id: ULong): Boolean {
                            val active = activeReceiveJobId.get()
                            return active == 0L || active == id.toLong()
                        }

                        override fun onActivity(jobId: ULong, label: String) {
                            if (!isCurrent(jobId)) return
                            _receive.update { it.copy(activityLabel = label) }
                        }

                        override fun onSenderEdge(
                            jobId: ULong,
                            done: ULong,
                            total: ULong,
                            ready: ULong,
                            nextLeft: ULong?,
                            bytesPerSec: ULong,
                        ) {
                            if (!isCurrent(jobId)) return
                            _receive.update {
                                it.copy(
                                    senderDone = done.toLong(),
                                    senderReady = ready.toLong(),
                                    senderNextLeft = nextLeft?.toLong(),
                                    senderBytesPerSec = bytesPerSec.toLong(),
                                )
                            }
                        }

                        override fun onProgress(
                            jobId: ULong,
                            done: ULong,
                            total: ULong,
                            bytesPerSec: ULong,
                        ) {
                            if (!isCurrent(jobId)) return
                            val d = done.toLong()
                            val t = total.toLong()
                            val bps = bytesPerSec.toLong()
                            _receive.update { it.copy(done = d, total = t, bytesPerSec = bps) }
                            TransferForegroundService.updateProgress(
                                context = context,
                                title = "Receiving ${file.name}",
                                done = d,
                                total = t,
                                bytesPerSec = bps,
                                jobId = jobId.toLong(),
                                targetTab = TransferForegroundService.TARGET_RECEIVE,
                            )
                        }

                        override fun onDone(
                            jobId: ULong,
                            stagedPath: String,
                            displayName: String,
                            mimeType: String,
                            viaNearby: Boolean,
                        ) {
                            if (!isCurrent(jobId)) return
                            activeReceiveJobId.compareAndSet(jobId.toLong(), 0L)
                            try {
                                val published = MediaStorePublisher.publish(
                                    context = context,
                                    stagedFile = File(stagedPath),
                                    displayName = displayName,
                                    mimeType = mimeType,
                                )
                                TransferForegroundService.stop(context)
                                TransferForegroundService.notifyComplete(
                                    context = context,
                                    title = "Saved to Downloads",
                                    body = published.displayName,
                                    targetTab = TransferForegroundService.TARGET_RECEIVE,
                                )
                                _receive.update {
                                    it.copy(
                                        phase = ReceivePhase.DONE,
                                        done = it.total,
                                        viaNearby = viaNearby,
                                        published = published,
                                        activityLabel = "Saved in Downloads",
                                    )
                                }
                            } catch (e: Exception) {
                                TransferForegroundService.stop(context)
                                _receive.update {
                                    it.copy(
                                        phase = ReceivePhase.FAILED,
                                        problem = problemFromThrowable(e),
                                    )
                                }
                            }
                        }

                        override fun onFailed(jobId: ULong, problem: ProblemInfo) {
                            if (!isCurrent(jobId)) return
                            activeReceiveJobId.compareAndSet(jobId.toLong(), 0L)
                            TransferForegroundService.stop(context)
                            // Keep the ticket either way, so trying again is one tap away.
                            _receive.update {
                                it.copy(
                                    phase = ReceivePhase.READY,
                                    problem = if (problem.cancelled) null else problem,
                                    done = 0L,
                                    bytesPerSec = 0L,
                                )
                            }
                        }
                    },
                )
                activeReceiveJobId.set(jobId.toLong())
                _receive.update { it.copy(jobId = jobId) }
            } catch (e: Exception) {
                TransferForegroundService.stop(context)
                _receive.update { it.copy(phase = ReceivePhase.READY, problem = problemFromThrowable(e)) }
            }
        }
    }

    private fun startNearbyReceiveLookup(code: String) {
        val stagingDir = File(context.noBackupFilesDir, "downloads-staging").apply { mkdirs() }
        scope.launch {
            try {
                val searchId = engine.startNearbyFind(
                    code = code,
                    stagingDir = stagingDir.absolutePath,
                    callbacks = object : NearbyFindCallbacks {
                        private fun isCurrent(id: ULong): Boolean {
                            val active = activeReceiveJobId.get()
                            return active == 0L || active == id.toLong()
                        }

                        override fun onOffer(
                            searchId: ULong,
                            name: String,
                            size: ULong,
                            archive: Boolean,
                            files: ULong,
                        ) {
                            if (!isCurrent(searchId)) return
                            activeReceiveJobId.set(searchId.toLong())
                            _receive.update {
                                it.copy(
                                    jobId = searchId,
                                    phase = ReceivePhase.NEARBY_OFFER,
                                    nearbyOffer = NearbyOfferInfo(
                                        searchId = searchId,
                                        name = name,
                                        size = size.toLong(),
                                        archive = archive,
                                        files = files.toLong(),
                                    ),
                                    total = size.toLong(),
                                )
                            }
                        }

                        override fun onProgress(searchId: ULong, done: ULong, total: ULong) {
                            if (!isCurrent(searchId)) return
                            _receive.update {
                                it.copy(
                                    phase = ReceivePhase.DOWNLOADING,
                                    viaNearby = true,
                                    done = done.toLong(),
                                    total = total.toLong(),
                                    activityLabel = "Receiving over Wi-Fi",
                                )
                            }
                            TransferForegroundService.updateProgress(
                                context = context,
                                title = "Receiving nearby",
                                done = done.toLong(),
                                total = total.toLong(),
                                bytesPerSec = 0L,
                                jobId = searchId.toLong(),
                                targetTab = TransferForegroundService.TARGET_RECEIVE,
                            )
                        }

                        override fun onDone(
                            searchId: ULong,
                            stagedPath: String,
                            displayName: String,
                            mimeType: String,
                        ) {
                            if (!isCurrent(searchId)) return
                            activeReceiveJobId.compareAndSet(searchId.toLong(), 0L)
                            try {
                                val published = MediaStorePublisher.publish(
                                    context = context,
                                    stagedFile = File(stagedPath),
                                    displayName = displayName,
                                    mimeType = mimeType,
                                )
                                TransferForegroundService.stop(context)
                                TransferForegroundService.notifyComplete(
                                    context = context,
                                    title = "Saved to Downloads",
                                    body = published.displayName,
                                    targetTab = TransferForegroundService.TARGET_RECEIVE,
                                )
                                _receive.update {
                                    it.copy(
                                        phase = ReceivePhase.DONE,
                                        viaNearby = true,
                                        published = published,
                                        done = it.total,
                                    )
                                }
                            } catch (e: Exception) {
                                TransferForegroundService.stop(context)
                                _receive.update {
                                    it.copy(phase = ReceivePhase.FAILED, problem = problemFromThrowable(e))
                                }
                            }
                        }

                        override fun onFailed(searchId: ULong, problem: ProblemInfo) {
                            if (!isCurrent(searchId)) return
                            activeReceiveJobId.compareAndSet(searchId.toLong(), 0L)
                            TransferForegroundService.stop(context)
                            _receive.update {
                                it.copy(
                                    phase = if (problem.cancelled) ReceivePhase.IDLE else ReceivePhase.FAILED,
                                    problem = if (problem.cancelled) null else problem,
                                )
                            }
                        }
                    },
                )
                activeReceiveJobId.set(searchId.toLong())
                _receive.update { it.copy(jobId = searchId, activityLabel = "Looking on this Wi-Fi") }
            } catch (e: Exception) {
                _receive.update { it.copy(phase = ReceivePhase.FAILED, problem = problemFromThrowable(e)) }
            }
        }
    }

    fun acceptNearbyOffer() {
        val offer = _receive.value.nearbyOffer ?: return
        TransferForegroundService.updateProgress(
            context = context,
            title = "Receiving ${offer.name}",
            done = 0L,
            total = offer.size,
            bytesPerSec = 0L,
            jobId = offer.searchId.toLong(),
            statusOverride = "Receiving over Wi-Fi",
            targetTab = TransferForegroundService.TARGET_RECEIVE,
        )
        scope.launch {
            runCatching { engine.acceptNearbyOffer(offer.searchId) }
            _receive.update { it.copy(phase = ReceivePhase.DOWNLOADING, viaNearby = true) }
        }
    }

    fun declineNearbyOffer() {
        val offer = _receive.value.nearbyOffer ?: return
        engine.declineNearbyOffer(offer.searchId)
        activeReceiveJobId.set(0L)
        _receive.value = ReceiveUiState()
    }

    fun submitReport(
        reason: String,
        note: String,
        includeKey: Boolean,
        includePassphrase: Boolean,
        onDone: (Result<Unit>) -> Unit,
    ) {
        val found = _receive.value.found ?: return
        scope.launch {
            val res = runCatching {
                engine.reportTransfer(found.id, reason, note, includeKey, includePassphrase)
            }
            withContext(Dispatchers.Main) { onDone(res) }
        }
    }

    // --- Saved links & backups ---

    fun closeLink(id: String) {
        scope.launch {
            runCatching { engine.closeLink(id) }
                .onSuccess {
                    showMessage("Link burned and deleted")
                    refreshLinkCount()
                }
                .onFailure { showMessage(it.message ?: "Could not burn link.") }
        }
    }

    fun setSavedLinksLock(enabled: Boolean, activity: FragmentActivity?) {
        if (enabled == prefs.biometricLock.value) return
        if (enabled) {
            prefs.setBiometricLock(true)
        } else {
            BiometricGate.authenticate(
                activity = activity,
                title = "Turn off saved-links lock",
                subtitle = "Confirm it is you to change this setting.",
                onSuccess = { prefs.setBiometricLock(false) },
                onError = ::showMessage,
            )
        }
    }

    inner class SavedLinksSession internal constructor() {
        private val closed = AtomicBoolean(false)
        private val authenticated = AtomicBoolean(false)

        fun unlock(activity: FragmentActivity?, onSuccess: () -> Unit) {
            BiometricGate.authenticate(activity, onSuccess = {
                if (!closed.get()) {
                    authenticated.set(true)
                    onSuccess()
                }
            }, onError = ::showMessage)
        }

        fun end() {
            closed.set(true)
            authenticated.set(false)
        }

        private fun requireAccess() {
            check(!closed.get() && (!prefs.biometricLock.value || authenticated.get())) {
                "Unlock saved links to continue."
            }
        }

        private suspend fun <T> access(operation: () -> T): T = withContext(Dispatchers.IO) {
            requireAccess()
            val value = operation()
            requireAccess()
            value
        }

        suspend fun list() = access { engine.linksList() }.also { _linkCount.value = it.rows.size }

        suspend fun export(passphrase: String) = access { engine.exportLinksBackup(passphrase) }

        suspend fun restore(bytes: ByteArray, passphrase: String) =
            access { engine.importLinksBackup(bytes, passphrase) }

        suspend fun remove(id: String) = access { engine.closeLink(id) }
    }

    // --- Inbox ---

    fun enrollInboxNative(activity: Activity) {
        if (_inboxEnrolling.value) return
        val label = "${Build.MANUFACTURER} ${Build.MODEL}".trim().ifBlank { "Android phone" }
        _inboxEnrolling.value = true
        scope.launch {
            try {
                val challenge = engine.inboxEnrollNativeStart(label)
                if (challenge == null) {
                    refreshInbox()
                    showMessage("Inbox ready on this phone")
                    return@launch
                }
                val outcome = withContext(Dispatchers.Main) {
                    PasskeyManager.signIn(activity, challenge.requestJson)
                }
                when (outcome) {
                    is PasskeyOutcome.Success -> {
                        engine.inboxEnrollNativeFinish(challenge.ceremony, outcome.responseJson)
                        refreshInbox()
                        showMessage("Inbox ready on this phone")
                    }

                    PasskeyOutcome.Cancelled -> Unit
                    is PasskeyOutcome.FallbackNeeded -> {
                        showMessage("${outcome.reason} Try approving in browser below.")
                    }
                }
            } catch (e: Exception) {
                showMessage(problemFromThrowable(e).message)
            } finally {
                _inboxEnrolling.value = false
            }
        }
    }

    fun enrollInboxBrowserFallback() {
        val label = "${Build.MANUFACTURER} ${Build.MODEL}".trim().ifBlank { "Android phone" }
        scope.launch {
            runCatching {
                engine.inboxEnrollBrowser(
                    deviceLabel = label,
                    callbacks = object : BrowserAuthCallbacks {
                        override fun onCode(
                            code: String,
                            browserUrl: String,
                            deviceUrl: String,
                            expiresIn: ULong,
                        ) {
                            _browserAuth.value = BrowserAuthPrompt(
                                code = code,
                                browserUrl = browserUrl,
                                deviceUrl = deviceUrl,
                                title = "Approve this phone for Inbox",
                            )
                        }

                        override fun onSignedIn(account: AccountInfo) {
                            _browserAuth.value = null
                            refreshInbox()
                            showMessage("Inbox ready on this phone")
                        }

                        override fun onFailed(problem: ProblemInfo) {
                            _browserAuth.value = null
                            if (!problem.cancelled) showMessage(problem.message)
                        }
                    },
                )
            }
        }
    }

    fun checkRecipients(handles: List<String>, onResult: (List<RecipientCheckInfo>) -> Unit) {
        scope.launch {
            val res = runCatching { engine.inboxCheckRecipients(handles) }.getOrDefault(emptyList())
            withContext(Dispatchers.Main) { onResult(res) }
        }
    }

    fun markInboxRead(deliveryId: String) {
        scope.launch {
            runCatching { engine.inboxMarkRead(deliveryId) }
            refreshInbox()
        }
    }

    fun acceptInboxSender(deliveryId: String) {
        scope.launch {
            runCatching { engine.inboxAcceptSender(deliveryId) }.onSuccess {
                showMessage("Sender approved")
                refreshInbox()
            }
        }
    }

    fun blockInboxSender(handle: String) {
        scope.launch {
            runCatching { engine.inboxBlockSender(handle) }.onSuccess {
                showMessage("Blocked @$handle")
                refreshInbox()
            }
        }
    }

    fun dismissInboxItem(deliveryId: String) {
        scope.launch {
            runCatching { engine.inboxDismiss(deliveryId) }.onSuccess {
                refreshInbox()
            }
        }
    }

    fun setInboxPolicy(policy: String) {
        scope.launch {
            runCatching { engine.inboxSetPolicy(policy) }.onSuccess {
                refreshInbox()
            }
        }
    }

    fun revokeInboxDevice(deviceId: String) {
        scope.launch {
            runCatching { engine.inboxRevokeDevice(deviceId) }.onSuccess {
                showMessage("Device removed")
                refreshInbox()
            }
        }
    }

    // --- Support & In-App Billing ---

    fun refreshSupport() {
        scope.launch {
            runCatching { engine.supportInfo() }.onSuccess { _support.value = it }
        }
    }

    fun refreshBilling() {
        scope.launch {
            runCatching { engine.billingStatus() }.onSuccess { _billing.value = it }
        }
    }

    fun startCheckout(period: String, onReady: (Result<String?>) -> Unit) {
        scope.launch {
            val res = runCatching {
                val status = _billing.value ?: engine.billingStatus().also { _billing.value = it }
                if (!status.enabled || status.clientToken.isNullOrBlank()) {
                    throw IllegalStateException("Pro subscriptions are not available on this server yet.")
                }
                engine.billingStartCheckout(period)
            }
            withContext(Dispatchers.Main) { onReady(res) }
        }
    }

    fun pollBillingUntilPro(onResult: (Result<Boolean>) -> Unit) {
        scope.launch {
            val res = runCatching {
                repeat(12) { attempt ->
                    if (attempt > 0) delay(1500L)
                    runCatching { engine.billingRefresh() }.onSuccess { _billing.value = it }
                    val acc = runCatching { engine.account() }.getOrNull()
                    if (acc != null) {
                        _account.value = acc
                        if (acc.tier == "pro") {
                            runCatching { engine.transferOptions(true) }.onSuccess { setTransferOptions(it) }
                            return@runCatching true
                        }
                    }
                }
                false
            }
            withContext(Dispatchers.Main) { onResult(res) }
        }
    }

    fun openBillingPortal(onUrl: (Result<String>) -> Unit) {
        scope.launch {
            val res = runCatching { engine.billingPortal() }
            withContext(Dispatchers.Main) { onUrl(res) }
        }
    }

    fun checkGiftHandle(handle: String, onResult: (Result<GiftCheckInfo>) -> Unit) {
        scope.launch {
            val res = runCatching {
                val clean = handle.trim().removePrefix("@")
                val token = if (_account.value == null) requestTurnstileToken("send") else null
                try {
                    engine.billingGiftCheck(clean, token)
                } catch (e: Exception) {
                    val msg = e.message.orEmpty()
                    if (token == null && msg.contains("person", ignoreCase = true)) {
                        val ts = requestTurnstileToken("send")
                            ?: throw IllegalStateException("Human check cancelled.")
                        engine.billingGiftCheck(clean, ts)
                    } else {
                        throw e
                    }
                }
            }
            withContext(Dispatchers.Main) { onResult(res) }
        }
    }

    fun startGiftCheckout(
        handle: String,
        period: String,
        note: String,
        showSender: Boolean,
        onReady: (Result<GiftStartInfo>) -> Unit,
    ) {
        scope.launch {
            val res = runCatching {
                val clean = handle.trim().removePrefix("@")
                val status = _billing.value ?: engine.billingStatus().also { _billing.value = it }
                if (!status.giftsEnabled || status.clientToken.isNullOrBlank()) {
                    throw IllegalStateException("Gifting Pro is not available on this server yet.")
                }
                val token = if (_account.value == null) requestTurnstileToken("send") else null
                engine.billingGiftStart(clean, period, note.trim(), showSender, token)
            }
            withContext(Dispatchers.Main) { onReady(res) }
        }
    }

    fun pollGiftUntilActive(
        transactionId: String,
        receiptToken: String?,
        onResult: (Result<GiftRefreshInfo>) -> Unit,
    ) {
        scope.launch {
            val res = runCatching {
                var last = GiftRefreshInfo(state = "checkout", paymentPending = true)
                repeat(12) { attempt ->
                    if (attempt > 0) delay(1500L)
                    last = engine.billingGiftRefresh(transactionId, receiptToken)
                    if (last.state == "active" || last.state == "delivered" || last.state == "completed") {
                        return@runCatching last
                    }
                }
                last
            }
            withContext(Dispatchers.Main) { onResult(res) }
        }
    }

    // --- QR & Verified Updates ---

    fun generateQr(text: String): QrMatrixInfo? = runCatching { engine.generateQr(text) }.getOrNull()

    fun downloadAndInstallUpdate(onInstallReady: (File) -> Unit) {
        val info = _update.value ?: return
        if (_updateDownload.value.downloading) return
        _updateDownload.value = UpdateDownloadState(downloading = true, done = 0L, total = info.size.toLong())
        scope.launch {
            val dest = ApkUpdater.stagingFile(context, info.version)
            val res = runCatching {
                engine.downloadVerifiedUpdate(
                    destPath = dest.absolutePath,
                    onProgress = object : UpdateProgressCallback {
                        override fun onProgress(done: ULong, total: ULong) {
                            _updateDownload.update {
                                it.copy(done = done.toLong(), total = total.toLong())
                            }
                        }
                    },
                )
            }
            res.onSuccess { path ->
                _updateDownload.value = UpdateDownloadState(downloading = false)
                withContext(Dispatchers.Main) { onInstallReady(File(path)) }
            }.onFailure { e ->
                _updateDownload.value = UpdateDownloadState(
                    downloading = false,
                    error = e.message ?: "Update verification failed.",
                )
            }
        }
    }

    private fun problemFromThrowable(e: Throwable): ProblemInfo {
        if (e is MobileException.Problem) {
            return ProblemInfo(
                message = e.detail,
                hint = e.hint,
                cancelled = e.cancelled,
                passphrase = e.passphrase,
                missing = e.missing,
                outdated = e.outdated,
            )
        }
        return ProblemInfo(
            message = e.message ?: "Something went wrong.",
            hint = null,
            cancelled = false,
            passphrase = false,
            missing = false,
            outdated = false,
        )
    }
}

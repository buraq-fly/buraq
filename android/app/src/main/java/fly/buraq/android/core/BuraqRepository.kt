// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.core

import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.net.Uri
import android.os.Build
import android.os.SystemClock
import androidx.fragment.app.FragmentActivity
import fly.buraq.android.BuildConfig
import fly.buraq.android.platform.ApkUpdater
import fly.buraq.android.platform.BiometricGate
import fly.buraq.android.platform.ContentStreamOpener
import fly.buraq.android.platform.MediaStorePublisher
import fly.buraq.android.platform.PasskeyManager
import fly.buraq.android.platform.PasskeyOutcome
import fly.buraq.android.platform.PendingExport
import fly.buraq.android.platform.PickedUri
import fly.buraq.android.platform.PublishedDownload
import fly.buraq.android.platform.TransferForegroundService
import fly.buraq.android.platform.copyCredential
import java.io.File
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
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
import uniffi.buraq_mobile.PendingUploadInfo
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

data class TurnstilePrompt(
    val action: String,
    val ownerSendGen: Long? = null,
    val deferred: CompletableDeferred<String?>,
)

data class BrowserAuthPrompt(
    val code: String,
    val browserUrl: String,
    val deviceUrl: String,
    val title: String,
    val ownerSendGen: Long? = null,
)

data class SendUiState(
    val attemptGen: Long = 0L,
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

enum class SendPhase { IDLE, INSPECTING, SELECTED, PREPARING, UPLOADING, DONE, FAILED }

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
    val pendingExport: PendingExport? = null,
    val queuedTarget: String? = null,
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
    SAVING,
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

/** Waits between attempts to load the account after the app opened without a connection. */
private val ACCOUNT_RETRY_MS = longArrayOf(3_000L, 10_000L, 30_000L, 60_000L)

/** Shortest link lifetime the app offers. */
const val MIN_TTL_MINUTES = 5

class BuraqRepository(private val context: Context) {
    val prefs = Prefs(context)
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val opener = ContentStreamOpener(context)
    private val sendGen = AtomicLong(0L)
    private val receiveGen = AtomicLong(0L)
    private val selectionRevision = AtomicLong(0L)
    private val accountRevision = AtomicLong(0L)
    private val sendJobLock = Any()
    private val receiveJobLock = Any()

    // Foreground service lifetime is driven strictly by per-job TransferForegroundService keys,
    // never by a global boolean hook that could kill another transfer or export.
    val platformHooks = PlatformHooks(context) { _ -> }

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

    private val _pendingUploads = MutableStateFlow<List<PendingUploadInfo>>(emptyList())
    val pendingUploads: StateFlow<List<PendingUploadInfo>> = _pendingUploads.asStateFlow()

    private val _draft = MutableStateFlow(SendDraft())
    val draft: StateFlow<SendDraft> = _draft.asStateFlow()

    private val _receive = MutableStateFlow(ReceiveUiState())
    val receive: StateFlow<ReceiveUiState> = _receive.asStateFlow()

    private val _pendingExports = MutableStateFlow<List<PendingExport>>(emptyList())
    val pendingExports: StateFlow<List<PendingExport>> = _pendingExports.asStateFlow()

    private val _linkCount = MutableStateFlow(0)
    val linkCount: StateFlow<Int> = _linkCount.asStateFlow()

    private val _inbox = MutableStateFlow<InboxSnapshot?>(null)
    val inbox: StateFlow<InboxSnapshot?> = _inbox.asStateFlow()

    private val _inboxError = MutableStateFlow<String?>(null)
    val inboxError: StateFlow<String?> = _inboxError.asStateFlow()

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
                runCatching { MediaStorePublisher.listPending(context) }.onSuccess { _pendingExports.value = it }
                runCatching { engine.listPendingUploads() }.onSuccess { _pendingUploads.value = it }
            }
            launch { runCatching { engine.plans() }.onSuccess { _plans.value = it } }
            launch { runCatching { engine.supportInfo() }.onSuccess { _support.value = it } }
            val essentials = launch {
                val known = loadAccount()
                val options = runCatching { engine.transferOptions(_account.value != null) }
                    .onSuccess { setTransferOptions(it) }
                if (!known || options.isFailure) retryAccountLater()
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
            loadAccount()
            refreshTransferOptions()
        }
    }

    /**
     * Asks the server who is signed in. A request that fails says nothing about that, so what the
     * app already knew stays: being offline for a moment must not show a signed-in person as a
     * guest or empty their inbox. Returns whether the server answered.
     */
    private fun loadAccount(): Boolean {
        val revision = accountRevision.get()
        val acc = runCatching { engine.account() }.getOrElse { return false }
        // Signing in or out while the request ran is newer than its answer.
        if (accountRevision.get() != revision) return true
        _account.value = acc
        prefs.setHandle(acc?.username)
        _accountLoaded.value = true
        if (acc != null) {
            refreshInbox()
        } else {
            _inbox.value = null
            _inboxError.value = null
            _inboxDevices.value = emptyList()
        }
        return true
    }

    private var accountRetry: Job? = null

    /** The app opened without a working connection: ask again as it is likely to have come back. */
    private fun retryAccountLater() {
        if (accountRetry?.isActive == true) return
        accountRetry = scope.launch {
            for (wait in ACCOUNT_RETRY_MS) {
                delay(wait)
                if (!loadAccount()) continue
                refreshTransferOptions()
                if (_plans.value == null) refreshPlans()
                if (_support.value == null) refreshSupport()
                return@launch
            }
        }
    }

    private fun signedIn(account: AccountInfo) {
        accountRevision.incrementAndGet()
        _account.value = account
        prefs.setHandle(account.username)
        _accountLoaded.value = true
        _inbox.value = null
        _inboxError.value = null
        refreshTransferOptions(true)
        refreshInbox()
        refreshBilling()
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
            runCatching { engine.listPendingUploads() }.onSuccess { _pendingUploads.value = it }
        }
    }

    fun refreshPendingUploads() {
        scope.launch {
            runCatching { engine.listPendingUploads() }.onSuccess { _pendingUploads.value = it }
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
            runCatching { engine.inboxList() }
                .onSuccess {
                    _inbox.value = it
                    _inboxError.value = null
                }
                .onFailure { e ->
                    _inboxError.value = problemFromThrowable(e).message
                }
            runCatching { engine.inboxDevices() }.onSuccess { _inboxDevices.value = it }
        }
    }

    /** Looks for a newer release. [announce] says so when there is none, for a check someone asked for. */
    fun checkUpdate(announce: Boolean = false) {
        scope.launch {
            val ver = BuildConfig.VERSION_NAME.substringBefore("-debug")
            runCatching { engine.checkUpdate(ver) }
                .onSuccess {
                    _update.value = it
                    if (announce && it == null) showMessage("You have the latest version")
                }
                .onFailure { if (announce) showMessage(it.readable("Could not check for updates.")) }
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
            runCatching { engine.setNearbySetting(enabled) }
                .onSuccess { _nearbyEnabled.value = enabled }
                .onFailure { showMessage(it.readable("Could not save this setting.")) }
        }
    }

    // --- Turnstile ---

    fun completeTurnstile(token: String?) {
        val current = _turnstile.value ?: return
        _turnstile.value = null
        current.deferred.complete(token)
    }

    private fun dismissTurnstileForSend(gen: Long? = null) {
        val current = _turnstile.value ?: return
        if (current.ownerSendGen != null && (gen == null || current.ownerSendGen == gen)) {
            _turnstile.value = null
            current.deferred.complete(null)
        }
    }

    private suspend fun requestTurnstileToken(action: String, ownerSendGen: Long? = null): String? {
        _turnstile.value?.deferred?.complete(null)
        val deferred = CompletableDeferred<String?>()
        _turnstile.value = TurnstilePrompt(action = action, ownerSendGen = ownerSendGen, deferred = deferred)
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
                        signedIn(acc)
                        showMessage("Signed in as @${acc.username}")
                    }

                    PasskeyOutcome.Cancelled -> Unit
                    is PasskeyOutcome.FallbackNeeded -> {
                        _authError.value = "${outcome.reason} You can also sign in with your browser below."
                    }
                }
            } catch (e: Exception) {
                _authError.value = e.readable("Could not sign in with passkey.")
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
                        signedIn(acc)
                        showMessage("Welcome, @${acc.username}")
                    }

                    PasskeyOutcome.Cancelled -> Unit
                    is PasskeyOutcome.FallbackNeeded -> {
                        _authError.value = "${outcome.reason} Use Create in browser below instead."
                    }
                }
            } catch (e: Exception) {
                _authError.value = e.readable("Could not create account.")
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
                                ownerSendGen = null,
                            )
                        }

                        override fun onSignedIn(account: AccountInfo) {
                            _browserAuth.value = null
                            _authBusy.value = false
                            signedIn(account)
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
                _authError.value = e.readable("Could not start browser sign-in.")
            }
        }
    }

    fun cancelBrowserAuth() {
        engine.browserSignInCancel()
        _browserAuth.value = null
        _authBusy.value = false
    }

    /** Routes dismissal of the shared browser verification dialog to its originating job. */
    fun dismissBrowserVerification(prompt: BrowserAuthPrompt) {
        val ownerGen = prompt.ownerSendGen
        if (ownerGen != null) {
            val st = _send.value
            if (st.attemptGen == ownerGen) {
                val job = st.jobId
                if (job != null) {
                    cancelJob(job)
                } else {
                    sendGen.incrementAndGet()
                    dismissTurnstileForSend(ownerGen)
                    TransferForegroundService.finishTransfer(context, "send:$ownerGen")
                    _send.update {
                        it.copy(
                            phase = if (it.selection != null) SendPhase.SELECTED else SendPhase.IDLE,
                            browserVerify = null,
                            problem = null,
                        )
                    }
                }
            }
        } else {
            cancelBrowserAuth()
        }
    }

    fun signOut() {
        scope.launch {
            runCatching { engine.signOut() }
                .onSuccess { res ->
                    accountRevision.incrementAndGet()
                    _account.value = null
                    prefs.setHandle(null)
                    _inbox.value = null
                    _inboxError.value = null
                    _inboxDevices.value = emptyList()
                    _billing.value = null
                    refreshTransferOptions(false)
                    if (res.remoteRevoked) {
                        showMessage("Signed out")
                    } else {
                        showMessage(
                            "Signed out on this phone. ${res.remoteNote ?: "Server revocation will finish when online."}",
                        )
                    }
                }
                .onFailure { e ->
                    showMessage(e.readable("Could not remove saved sign-in on this device."))
                }
        }
    }

    // --- Sending ---

    private var selectionJob: Job? = null

    fun classifyInput(text: String): InputKind = engine.classifyInput(text)

    fun selectUris(uris: List<Uri>, append: Boolean = false, selectionScope: CoroutineScope = scope) {
        if (uris.isEmpty()) return
        val curPhase = _send.value.phase
        if (curPhase == SendPhase.PREPARING || curPhase == SendPhase.UPLOADING) return
        selectionJob?.cancel()
        val rev = selectionRevision.incrementAndGet()
        val existing = if (append) _send.value.picked else emptyList()
        // Enter INSPECTING synchronously so Send is frozen until inspection finishes.
        _send.update {
            SendUiState(
                attemptGen = it.attemptGen,
                picked = existing,
                selection = null,
                phase = SendPhase.INSPECTING,
            )
        }
        selectionJob = selectionScope.launch(Dispatchers.IO) {
            try {
                val mergedUris = (existing.map { it.uri } + uris).distinct()
                val inspected = opener.inspect(mergedUris)
                val selection = engine.prepareSelection(opener.toDescriptors(inspected), opener)
                ensureActive()
                if (selectionRevision.get() != rev) return@launch
                if (_send.value.phase != SendPhase.INSPECTING) return@launch
                opener.cleanupStagedSources(inspected.mapNotNull { it.stagedPath }.toSet())
                _send.update { cur ->
                    if (selectionRevision.get() != rev || cur.phase != SendPhase.INSPECTING) {
                        cur
                    } else {
                        SendUiState(
                            attemptGen = cur.attemptGen,
                            picked = inspected,
                            selection = selection,
                            phase = SendPhase.SELECTED,
                        )
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                ensureActive()
                if (selectionRevision.get() != rev || _send.value.phase != SendPhase.INSPECTING) return@launch
                _send.update {
                    it.copy(
                        phase = SendPhase.FAILED,
                        problem = problemFromThrowable(e, "Could not read selected files."),
                    )
                }
            }
        }
    }

    fun removePickedUri(uri: Uri) {
        val curPhase = _send.value.phase
        if (curPhase == SendPhase.PREPARING || curPhase == SendPhase.UPLOADING) return
        val remaining = _send.value.picked.filterNot { it.uri == uri }.map { it.uri }
        if (remaining.isEmpty()) {
            resetSend()
        } else {
            selectUris(remaining, append = false)
        }
    }

    fun resetSend() {
        selectionRevision.incrementAndGet()
        selectionJob?.cancel()
        selectionJob = null
        val prevGen = sendGen.incrementAndGet() - 1L
        dismissTurnstileForSend()
        _send.value.jobId?.let { id ->
            runCatching { engine.cancelJob(id) }
            runCatching { engine.stopNearbyShare(id) }
        }
        TransferForegroundService.finishTransfer(context, "send:$prevGen")
        TransferForegroundService.finishTab(context, TransferForegroundService.TARGET_SEND)
        opener.cleanupStagedSources()
        _send.value = SendUiState(attemptGen = sendGen.get())
    }

    /** Stops a send that is still being prepared, even before the engine has given it an id. */
    fun cancelPreparingSend() {
        val st = _send.value
        if (st.phase != SendPhase.PREPARING) return
        st.jobId?.let { id ->
            cancelJob(id)
            return
        }
        val gen = sendGen.getAndIncrement()
        dismissTurnstileForSend(gen)
        TransferForegroundService.finishTransfer(context, "send:$gen")
        _send.update {
            SendUiState(
                attemptGen = sendGen.get(),
                picked = it.picked,
                selection = it.selection,
                phase = if (it.selection != null) SendPhase.SELECTED else SendPhase.IDLE,
            )
        }
        refreshLinkCount()
    }

    fun retrySendJob() {
        _send.value.jobId?.let { id -> runCatching { engine.retryJob(id) } }
    }

    private fun buildSendCallbacks(
        gen: Long,
        fallbackName: String,
        transferKey: String,
        finished: AtomicBoolean,
    ): SendCallbacks = object : SendCallbacks {
        private fun isCurrent(): Boolean = sendGen.get() == gen

        override fun onLink(jobId: ULong, link: String, sent: SentInfo) {
            if (!isCurrent()) return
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
                transferKey = transferKey,
            )
            refreshLinkCount()
        }

        override fun onTurnstileNeeded(jobId: ULong, action: String): String? {
            if (!isCurrent()) return null
            return runBlocking { requestTurnstileToken(action, ownerSendGen = gen) }
        }

        override fun onBrowserVerify(
            jobId: ULong,
            code: String,
            browserUrl: String,
            deviceUrl: String,
        ) {
            if (!isCurrent()) return
            _send.update {
                it.copy(
                    browserVerify = BrowserAuthPrompt(
                        code = code,
                        browserUrl = browserUrl,
                        deviceUrl = deviceUrl,
                        title = "Confirm you are a person",
                        ownerSendGen = gen,
                    ),
                )
            }
        }

        override fun onVerified(jobId: ULong) {
            if (!isCurrent()) return
            _send.update { it.copy(browserVerify = null) }
        }

        override fun onActivity(jobId: ULong, label: String) {
            if (!isCurrent()) return
            _send.update {
                it.copy(
                    activityLabel = label,
                    bytesPerSec = if (label == "Reconnecting") 0L else it.bytesPerSec,
                )
            }
        }

        override fun onProgress(
            jobId: ULong,
            done: ULong,
            total: ULong,
            bytesPerSec: ULong,
        ) {
            if (!isCurrent()) return
            val d = done.toLong()
            val t = total.toLong()
            _send.update {
                it.copy(done = d, total = t, bytesPerSec = Formatters.steadySpeed(it.bytesPerSec, bytesPerSec.toLong()))
            }
            val st = _send.value
            TransferForegroundService.updateProgress(
                context = context,
                title = "Sending ${st.sent?.name ?: fallbackName}",
                done = d,
                total = t,
                bytesPerSec = st.bytesPerSec,
                jobId = jobId.toLong(),
                link = st.link,
                targetTab = TransferForegroundService.TARGET_SEND,
                transferKey = transferKey,
            )
        }

        override fun onNearby(
            jobId: ULong,
            code: String?,
            receiving: UInt,
            received: UInt,
        ) {
            if (!isCurrent()) return
            _send.update {
                it.copy(
                    nearbyCode = code,
                    nearbyReceiving = receiving.toInt(),
                    nearbyReceived = received.toInt(),
                )
            }
        }

        override fun onLinkWarning(jobId: ULong, message: String) {
            if (!isCurrent()) return
            _send.update { it.copy(warning = message) }
        }

        override fun onDone(jobId: ULong) {
            synchronized(sendJobLock) {
                if (!isCurrent()) return
                finished.set(true)
            }
            val st = _send.value
            _send.update {
                it.copy(
                    phase = SendPhase.DONE,
                    done = it.total,
                    activityLabel = "Uploaded",
                    browserVerify = null,
                )
            }
            TransferForegroundService.finishTransfer(context, transferKey)
            TransferForegroundService.notifyComplete(
                context = context,
                title = "Upload complete",
                body = "${st.sent?.name ?: fallbackName} is ready for download.",
                targetTab = TransferForegroundService.TARGET_SEND,
            )
            prefs.recordGuideSend()
            clearDraftSecrets()
            refreshLinkCount()
        }

        override fun onFailed(jobId: ULong, problem: ProblemInfo) {
            synchronized(sendJobLock) {
                if (!isCurrent()) return
                finished.set(true)
            }
            TransferForegroundService.finishTransfer(context, transferKey)
            _send.update {
                it.copy(
                    jobId = null,
                    phase = if (problem.cancelled) SendPhase.SELECTED else SendPhase.FAILED,
                    problem = if (problem.cancelled) null else problem,
                    browserVerify = null,
                    link = if (problem.cancelled) null else it.link,
                    sent = if (problem.cancelled) null else it.sent,
                    nearbyCode = null,
                    nearbyReceiving = 0,
                    nearbyReceived = 0,
                )
            }
            refreshLinkCount()
        }
    }

    fun startSend(choice: SendChoice) {
        val cur = _send.value
        if (cur.phase == SendPhase.INSPECTING || cur.phase == SendPhase.PREPARING || cur.phase == SendPhase.UPLOADING) {
            return
        }
        val sel = cur.selection ?: return
        selectionRevision.incrementAndGet()
        selectionJob?.cancel()
        cur.jobId?.let { prevId -> runCatching { engine.cancelJob(prevId) } }
        dismissTurnstileForSend()
        val gen = sendGen.incrementAndGet()
        val transferKey = "send:$gen"
        val finished = AtomicBoolean(false)
        // Always start each attempt with fresh share state so prior cloud/nearby state never leaks.
        _send.update {
            SendUiState(
                attemptGen = gen,
                picked = it.picked,
                selection = sel,
                jobId = null,
                phase = SendPhase.PREPARING,
                link = null,
                sent = null,
                activityLabel = "Preparing transfer",
                done = 0L,
                total = sel.size.toLong(),
                bytesPerSec = 0L,
                nearbyCode = null,
                nearbyReceiving = 0,
                nearbyReceived = 0,
                nearbyOnly = false,
                browserVerify = null,
                warning = null,
                problem = null,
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
            transferKey = transferKey,
        )
        scope.launch {
            try {
                val jobId = engine.startSend(
                    selectionId = sel.id,
                    choice = choice,
                    callbacks = buildSendCallbacks(gen, sel.name, transferKey, finished),
                )
                var stale = false
                synchronized(sendJobLock) {
                    if (sendGen.get() != gen) {
                        stale = true
                    } else if (!finished.get()) {
                        _send.update { it.copy(jobId = jobId) }
                    }
                }
                if (stale) {
                    runCatching { engine.cancelJob(jobId) }
                    TransferForegroundService.finishTransfer(context, transferKey)
                }
            } catch (e: Exception) {
                if (sendGen.get() != gen) return@launch
                TransferForegroundService.finishTransfer(context, transferKey)
                _send.update {
                    it.copy(
                        phase = SendPhase.FAILED,
                        problem = problemFromThrowable(e),
                    )
                }
            }
        }
    }

    /**
     * Resumes an interrupted mobile upload by reopening its stored URIs (or reselected URIs if the
     * Android content permission expired) and verifying segment digests in Rust.
     */
    fun resumePendingUpload(pending: PendingUploadInfo, reselectedUris: List<Uri>? = null) {
        val curPhase = _send.value.phase
        if (curPhase == SendPhase.PREPARING || curPhase == SendPhase.UPLOADING) return
        val uris = reselectedUris?.takeIf { it.isNotEmpty() }
            ?: pending.sources.mapNotNull { raw -> runCatching { Uri.parse(raw) }.getOrNull() }
        if (uris.isEmpty()) {
            showMessage("Select the original file(s) to resume “${pending.name}”.")
            return
        }
        selectionRevision.incrementAndGet()
        selectionJob?.cancel()
        val gen = sendGen.incrementAndGet()
        val transferKey = "send:$gen"
        val finished = AtomicBoolean(false)
        _send.value = SendUiState(
            attemptGen = gen,
            phase = SendPhase.PREPARING,
            link = pending.link,
            activityLabel = "Checking original files",
            done = 0L,
            total = pending.size.toLong(),
            nearbyOnly = false,
        )
        TransferForegroundService.updateProgress(
            context = context,
            title = "Resuming ${pending.name}",
            done = 0L,
            total = pending.size.toLong(),
            bytesPerSec = 0L,
            jobId = -1L,
            link = pending.link,
            statusOverride = "Checking original files",
            targetTab = TransferForegroundService.TARGET_SEND,
            transferKey = transferKey,
        )
        scope.launch {
            try {
                val inspected = opener.inspect(uris)
                val selection = engine.prepareSelection(opener.toDescriptors(inspected), opener)
                if (sendGen.get() != gen) return@launch
                _send.update {
                    it.copy(
                        picked = inspected,
                        selection = selection,
                        total = selection.size.toLong(),
                        activityLabel = "Resuming upload",
                    )
                }
                val jobId = engine.resumeUploadWithSelection(
                    transferId = pending.id,
                    selectionId = selection.id,
                    callbacks = buildSendCallbacks(gen, pending.name, transferKey, finished),
                )
                var stale = false
                synchronized(sendJobLock) {
                    if (sendGen.get() != gen) {
                        stale = true
                    } else if (!finished.get()) {
                        _send.update { it.copy(jobId = jobId) }
                    }
                }
                if (stale) {
                    runCatching { engine.cancelJob(jobId) }
                    TransferForegroundService.finishTransfer(context, transferKey)
                }
            } catch (e: Exception) {
                if (sendGen.get() != gen) return@launch
                TransferForegroundService.finishTransfer(context, transferKey)
                _send.update {
                    it.copy(
                        phase = SendPhase.FAILED,
                        problem = problemFromThrowable(e),
                    )
                }
            }
        }
    }

    fun abandonPendingUpload(transferId: String) {
        scope.launch {
            runCatching { engine.abandonPendingUpload(transferId) }
                .onSuccess {
                    showMessage("Previous incomplete upload closed")
                    refreshLinkCount()
                }
                .onFailure { e ->
                    showMessage(e.readable("Could not close incomplete upload."))
                }
        }
    }

    fun startNearbyOnlySend() {
        val cur = _send.value
        if (cur.phase == SendPhase.INSPECTING || cur.phase == SendPhase.PREPARING || cur.phase == SendPhase.UPLOADING) {
            return
        }
        val sel = cur.selection ?: return
        selectionRevision.incrementAndGet()
        selectionJob?.cancel()
        cur.jobId?.let { prevId -> runCatching { engine.cancelJob(prevId) } }
        dismissTurnstileForSend()
        val gen = sendGen.incrementAndGet()
        val transferKey = "send:$gen"
        val finished = AtomicBoolean(false)
        // Fresh share state: never carry over a previous cloud URL or lock badge into NearbyOnly.
        _send.value = SendUiState(
            attemptGen = gen,
            picked = cur.picked,
            selection = sel,
            jobId = null,
            phase = SendPhase.PREPARING,
            link = null,
            sent = null,
            nearbyOnly = true,
            nearbyCode = null,
            nearbyReceiving = 0,
            nearbyReceived = 0,
            activityLabel = "Starting Wi-Fi share",
            done = 0L,
            total = sel.size.toLong(),
            bytesPerSec = 0L,
            browserVerify = null,
            warning = null,
            problem = null,
        )
        TransferForegroundService.updateProgress(
            context = context,
            title = "Nearby: ${sel.name}",
            done = 0L,
            total = 0L,
            bytesPerSec = 0L,
            jobId = -1L,
            statusOverride = "Starting Wi-Fi share",
            targetTab = TransferForegroundService.TARGET_SEND,
            transferKey = transferKey,
        )
        scope.launch {
            try {
                val jobId = engine.startNearbySend(
                    selectionId = sel.id,
                    callbacks = object : SendCallbacks {
                        private fun isCurrent(): Boolean = sendGen.get() == gen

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
                            if (!isCurrent()) return
                            _send.update {
                                it.copy(
                                    jobId = jobId,
                                    phase = SendPhase.UPLOADING,
                                    nearbyOnly = true,
                                    link = null,
                                    sent = null,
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
                                transferKey = transferKey,
                            )
                        }

                        override fun onLinkWarning(jobId: ULong, message: String) = Unit
                        override fun onDone(jobId: ULong) = Unit
                        override fun onFailed(jobId: ULong, problem: ProblemInfo) {
                            synchronized(sendJobLock) {
                                if (!isCurrent()) return
                                finished.set(true)
                            }
                            TransferForegroundService.finishTransfer(context, transferKey)
                            _send.update { it.copy(jobId = null, phase = SendPhase.FAILED, problem = problem) }
                        }
                    },
                )
                var stale = false
                synchronized(sendJobLock) {
                    if (sendGen.get() != gen) {
                        stale = true
                    } else if (!finished.get()) {
                        _send.update { it.copy(jobId = jobId, nearbyOnly = true, phase = SendPhase.UPLOADING) }
                    }
                }
                if (stale) {
                    runCatching { engine.cancelJob(jobId) }
                    TransferForegroundService.finishTransfer(context, transferKey)
                }
            } catch (e: Exception) {
                if (sendGen.get() != gen) return@launch
                TransferForegroundService.finishTransfer(context, transferKey)
                _send.update { it.copy(phase = SendPhase.FAILED, problem = problemFromThrowable(e)) }
            }
        }
    }

    fun cancelJob(jobId: ULong) {
        val sendState = _send.value
        val recvState = _receive.value
        val isSend = sendState.jobId == jobId
        val isReceive = recvState.jobId == jobId
        if (isSend) {
            val prevGen = sendState.attemptGen
            sendGen.incrementAndGet()
            // Only dismiss Turnstile if it belongs to this cancelled send job.
            dismissTurnstileForSend(prevGen)
            runCatching { engine.cancelJob(jobId) }
            TransferForegroundService.finishTransfer(context, "send:$prevGen")
            _send.update {
                it.copy(
                    attemptGen = sendGen.get(),
                    phase = if (it.selection != null) SendPhase.SELECTED else SendPhase.IDLE,
                    jobId = null,
                    nearbyCode = null,
                    nearbyReceiving = 0,
                    nearbyReceived = 0,
                    nearbyOnly = false,
                    link = null,
                    sent = null,
                    browserVerify = null,
                    warning = null,
                    done = 0L,
                    bytesPerSec = 0L,
                )
            }
            refreshLinkCount()
            return
        }
        if (isReceive) {
            val prevGen = receiveGen.getAndIncrement()
            runCatching { engine.cancelJob(jobId) }
            TransferForegroundService.finishTransfer(context, "receive:$prevGen")
            _receive.update {
                if (it.found != null && it.file != null) {
                    it.copy(
                        phase = ReceivePhase.READY,
                        jobId = null,
                        done = 0L,
                        bytesPerSec = 0L,
                        problem = null,
                    )
                } else {
                    ReceiveUiState(queuedTarget = it.queuedTarget)
                }
            }
            return
        }
        runCatching { engine.cancelJob(jobId) }
    }

    // --- Receiving ---

    fun setReceiveInput(text: String) {
        _receive.update { it.copy(input = text, problem = null) }
    }

    private var lookupJob: Job? = null

    fun resetReceive() {
        lookupJob?.cancel()
        lookupJob = null
        val prevGen = receiveGen.getAndIncrement()
        val cur = _receive.value
        cur.nearbyOffer?.let { runCatching { engine.declineNearbyOffer(it.searchId) } }
        cur.jobId?.let { runCatching { engine.cancelJob(it) } }
        TransferForegroundService.finishTransfer(context, "receive:$prevGen")
        TransferForegroundService.finishTab(context, TransferForegroundService.TARGET_RECEIVE)
        val waiting = cur.queuedTarget
        _receive.value = ReceiveUiState()
        if (!waiting.isNullOrBlank()) {
            lookupInput(waiting)
        }
    }

    /**
     * Handles deep links and Inbox taps safely: if a download or save is currently running, queue
     * the incoming link and ask the user before cancelling (cancelling a one-download transfer can
     * exhaust its final download).
     */
    fun openOrQueueReceiveInput(raw: String) {
        val text = raw.trim()
        if (text.isEmpty()) return
        val phase = _receive.value.phase
        if (phase == ReceivePhase.DOWNLOADING || phase == ReceivePhase.SAVING) {
            // Opening the link that is already coming in only brings its progress back.
            if (text != _receive.value.input) _receive.update { it.copy(queuedTarget = text) }
            return
        }
        setReceiveInput(text)
        lookupInput(text)
    }

    fun confirmReplaceReceiveWithQueued() {
        val next = _receive.value.queuedTarget ?: return
        _receive.update { it.copy(queuedTarget = null) }
        lookupInput(next)
    }

    fun dismissQueuedReceive() {
        _receive.update { it.copy(queuedTarget = null) }
    }

    fun lookupInput(raw: String) {
        val text = raw.trim()
        if (text.isEmpty()) return
        lookupJob?.cancel()
        val prevGen = receiveGen.getAndIncrement()
        val prev = _receive.value
        prev.nearbyOffer?.let { runCatching { engine.declineNearbyOffer(it.searchId) } }
        prev.jobId?.let { runCatching { engine.cancelJob(it) } }
        TransferForegroundService.finishTransfer(context, "receive:$prevGen")
        val gen = receiveGen.get()
        _receive.value = ReceiveUiState(input = text, phase = ReceivePhase.LOOKING_UP)
        lookupJob = scope.launch {
            when (engine.classifyInput(text)) {
                InputKind.LINK -> {
                    try {
                        val found = engine.findLink(text)
                        ensureActive()
                        if (receiveGen.get() != gen) return@launch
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
                        if (receiveGen.get() != gen) return@launch
                        _receive.update {
                            it.copy(phase = ReceivePhase.FAILED, problem = problemFromThrowable(e))
                        }
                    }
                }

                InputKind.NEARBY_CODE -> startNearbyReceiveLookup(text, gen)
                InputKind.UNKNOWN -> {
                    if (receiveGen.get() != gen) return@launch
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
        val gen = receiveGen.get()
        _receive.update { it.copy(unlocking = true, problem = null) }
        lookupJob = scope.launch {
            try {
                val file = engine.unlockLink(found.id, passphrase)
                ensureActive()
                if (receiveGen.get() != gen) return@launch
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
                if (receiveGen.get() != gen) return@launch
                _receive.update {
                    it.copy(phase = ReceivePhase.LOCKED, problem = problemFromThrowable(e), unlocking = false)
                }
            }
        }
    }

    /**
     * Publishes a verified staged file to MediaStore Downloads, persisting a pending manifest entry
     * before copying so failures (e.g. out of space or process death) can be retried cleanly without
     * consuming another server download session.
     */
    private fun publishVerifiedStagedFile(
        pending: PendingExport,
        receiveGeneration: Long?,
    ) {
        MediaStorePublisher.savePending(context, pending)
        _pendingExports.value = MediaStorePublisher.listPending(context)
        val exportKey = "export:${pending.id}"
        if (receiveGeneration == null || receiveGen.get() == receiveGeneration) {
            _receive.update {
                it.copy(
                    phase = ReceivePhase.SAVING,
                    pendingExport = pending,
                    viaNearby = pending.viaNearby,
                    activityLabel = "Saving to Downloads",
                    problem = null,
                )
            }
        }
        TransferForegroundService.updateProgress(
            context = context,
            title = "Saving ${pending.displayName}",
            done = pending.size,
            total = pending.size,
            bytesPerSec = 0L,
            jobId = -1L,
            statusOverride = "Saving to Downloads",
            targetTab = TransferForegroundService.TARGET_RECEIVE,
            transferKey = exportKey,
        )
        try {
            val published = MediaStorePublisher.publish(
                context = context,
                stagedFile = File(pending.stagedPath),
                displayName = pending.displayName,
                mimeType = pending.mimeType,
            )
            MediaStorePublisher.removePending(context, pending.id, deleteStaged = false)
            _pendingExports.value = MediaStorePublisher.listPending(context)
            TransferForegroundService.finishTransfer(context, exportKey)
            TransferForegroundService.notifyComplete(
                context = context,
                title = "Saved to Downloads",
                body = published.displayName,
                targetTab = TransferForegroundService.TARGET_RECEIVE,
            )
            if (receiveGeneration == null || receiveGen.get() == receiveGeneration) {
                _receive.update {
                    it.copy(
                        phase = ReceivePhase.DONE,
                        done = it.total.coerceAtLeast(pending.size),
                        total = it.total.coerceAtLeast(pending.size),
                        viaNearby = pending.viaNearby,
                        published = published,
                        pendingExport = null,
                        activityLabel = "Saved in Downloads",
                    )
                }
            }
        } catch (e: Exception) {
            _pendingExports.value = MediaStorePublisher.listPending(context)
            TransferForegroundService.finishTransfer(context, exportKey)
            if (receiveGeneration == null || receiveGen.get() == receiveGeneration) {
                _receive.update {
                    it.copy(
                        phase = ReceivePhase.FAILED,
                        pendingExport = pending,
                        problem = problemFromThrowable(e),
                    )
                }
            }
        }
    }

    private val exportsRunning = ConcurrentHashMap.newKeySet<String>()

    fun retryPendingExport(pending: PendingExport) {
        // A second tap while the copy runs would save the file twice.
        if (!exportsRunning.add(pending.id)) return
        scope.launch {
            try {
                publishVerifiedStagedFile(pending, receiveGeneration = null)
            } finally {
                exportsRunning.remove(pending.id)
            }
        }
    }

    fun discardPendingExport(pending: PendingExport) {
        scope.launch {
            MediaStorePublisher.removePending(context, pending.id, deleteStaged = true)
            _pendingExports.value = MediaStorePublisher.listPending(context)
            _receive.update { cur ->
                if (cur.pendingExport?.id == pending.id) ReceiveUiState(queuedTarget = cur.queuedTarget) else cur
            }
        }
    }

    fun startReceiveDownload() {
        val st = _receive.value
        val found = st.found ?: return
        val file = st.file ?: return
        st.jobId?.let { prevId -> runCatching { engine.cancelJob(prevId) } }
        val gen = receiveGen.incrementAndGet()
        val transferKey = "receive:$gen"
        val finished = AtomicBoolean(false)
        val stagingDir = File(context.noBackupFilesDir, "downloads-staging").apply { mkdirs() }
        _receive.update {
            it.copy(
                jobId = null,
                phase = ReceivePhase.DOWNLOADING,
                total = file.size.toLong(),
                done = 0L,
                bytesPerSec = 0L,
                viaNearby = false,
                activityLabel = "Connecting",
                pendingExport = null,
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
            transferKey = transferKey,
        )
        scope.launch {
            try {
                val jobId = engine.startReceive(
                    foundId = found.id,
                    stagingDir = stagingDir.absolutePath,
                    useNearby = _nearbyEnabled.value,
                    callbacks = object : ReceiveCallbacks {
                        private fun isCurrent(): Boolean = receiveGen.get() == gen

                        override fun onActivity(jobId: ULong, label: String) {
                            if (!isCurrent()) return
                            _receive.update { cur ->
                                val nextNearby = when {
                                    label.contains("nearby", ignoreCase = true) -> true
                                    label == "Downloading" || label == "Resuming" -> false
                                    else -> cur.viaNearby
                                }
                                cur.copy(
                                    activityLabel = label,
                                    viaNearby = nextNearby,
                                    done = if (label == "Downloading") 0L else cur.done,
                                    bytesPerSec = if (label == "Downloading" || label == "Reconnecting") 0L else cur.bytesPerSec,
                                )
                            }
                        }

                        override fun onSenderEdge(
                            jobId: ULong,
                            done: ULong,
                            total: ULong,
                            ready: ULong,
                            nextLeft: ULong?,
                            bytesPerSec: ULong,
                        ) {
                            if (!isCurrent()) return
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
                            if (!isCurrent()) return
                            val d = done.toLong()
                            val t = total.toLong()
                            _receive.update {
                                it.copy(
                                    done = d,
                                    total = t,
                                    bytesPerSec = Formatters.steadySpeed(it.bytesPerSec, bytesPerSec.toLong()),
                                )
                            }
                            TransferForegroundService.updateProgress(
                                context = context,
                                title = "Receiving ${file.name}",
                                done = d,
                                total = t,
                                bytesPerSec = _receive.value.bytesPerSec,
                                jobId = jobId.toLong(),
                                targetTab = TransferForegroundService.TARGET_RECEIVE,
                                transferKey = transferKey,
                            )
                        }

                        override fun onDone(
                            jobId: ULong,
                            stagedPath: String,
                            displayName: String,
                            mimeType: String,
                            viaNearby: Boolean,
                        ) {
                            synchronized(receiveJobLock) {
                                if (!isCurrent()) return
                                finished.set(true)
                            }
                            TransferForegroundService.finishTransfer(context, transferKey)
                            val pending = PendingExport(
                                id = UUID.randomUUID().toString(),
                                stagedPath = stagedPath,
                                displayName = displayName,
                                mimeType = mimeType,
                                size = File(stagedPath).length().takeIf { it > 0L } ?: file.size.toLong(),
                                viaNearby = viaNearby,
                                createdAtMs = System.currentTimeMillis(),
                            )
                            publishVerifiedStagedFile(pending, receiveGeneration = gen)
                        }

                        override fun onFailed(jobId: ULong, problem: ProblemInfo) {
                            synchronized(receiveJobLock) {
                                if (!isCurrent()) return
                                finished.set(true)
                            }
                            TransferForegroundService.finishTransfer(context, transferKey)
                            _receive.update {
                                it.copy(
                                    jobId = null,
                                    phase = ReceivePhase.READY,
                                    problem = if (problem.cancelled) null else problem,
                                    done = 0L,
                                    bytesPerSec = 0L,
                                )
                            }
                        }
                    },
                )
                var stale = false
                synchronized(receiveJobLock) {
                    if (receiveGen.get() != gen) {
                        stale = true
                    } else if (!finished.get()) {
                        _receive.update { it.copy(jobId = jobId) }
                    }
                }
                if (stale) {
                    runCatching { engine.cancelJob(jobId) }
                    TransferForegroundService.finishTransfer(context, transferKey)
                }
            } catch (e: Exception) {
                if (receiveGen.get() != gen) return@launch
                TransferForegroundService.finishTransfer(context, transferKey)
                _receive.update { it.copy(phase = ReceivePhase.READY, problem = problemFromThrowable(e)) }
            }
        }
    }

    private fun startNearbyReceiveLookup(code: String, gen: Long) {
        val stagingDir = File(context.noBackupFilesDir, "downloads-staging").apply { mkdirs() }
        val transferKey = "receive:$gen"
        val finished = AtomicBoolean(false)
        scope.launch {
            try {
                val searchId = engine.startNearbyFind(
                    code = code,
                    stagingDir = stagingDir.absolutePath,
                    callbacks = object : NearbyFindCallbacks {
                        private fun isCurrent(): Boolean = receiveGen.get() == gen
                        private var lastAtMs = 0L
                        private var lastDone = 0L

                        override fun onOffer(
                            searchId: ULong,
                            name: String,
                            size: ULong,
                            archive: Boolean,
                            files: ULong,
                        ) {
                            if (!isCurrent()) return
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
                            if (!isCurrent()) return
                            val now = SystemClock.elapsedRealtime()
                            val sample = if (lastAtMs > 0L && now > lastAtMs) {
                                (done.toLong() - lastDone).coerceAtLeast(0L) * 1000L / (now - lastAtMs)
                            } else {
                                0L
                            }
                            lastAtMs = now
                            lastDone = done.toLong()
                            _receive.update {
                                it.copy(
                                    phase = ReceivePhase.DOWNLOADING,
                                    viaNearby = true,
                                    done = done.toLong(),
                                    total = total.toLong(),
                                    bytesPerSec = Formatters.steadySpeed(it.bytesPerSec, sample),
                                    activityLabel = "Receiving over Wi-Fi",
                                )
                            }
                            val st = _receive.value
                            TransferForegroundService.updateProgress(
                                context = context,
                                title = "Receiving ${st.nearbyOffer?.name ?: "nearby"}",
                                done = done.toLong(),
                                total = total.toLong(),
                                bytesPerSec = st.bytesPerSec,
                                jobId = searchId.toLong(),
                                targetTab = TransferForegroundService.TARGET_RECEIVE,
                                transferKey = transferKey,
                            )
                        }

                        override fun onDone(
                            searchId: ULong,
                            stagedPath: String,
                            displayName: String,
                            mimeType: String,
                        ) {
                            synchronized(receiveJobLock) {
                                if (!isCurrent()) return
                                finished.set(true)
                            }
                            TransferForegroundService.finishTransfer(context, transferKey)
                            val pending = PendingExport(
                                id = UUID.randomUUID().toString(),
                                stagedPath = stagedPath,
                                displayName = displayName,
                                mimeType = mimeType,
                                size = File(stagedPath).length(),
                                viaNearby = true,
                                createdAtMs = System.currentTimeMillis(),
                            )
                            publishVerifiedStagedFile(pending, receiveGeneration = gen)
                        }

                        override fun onFailed(searchId: ULong, problem: ProblemInfo) {
                            synchronized(receiveJobLock) {
                                if (!isCurrent()) return
                                finished.set(true)
                            }
                            TransferForegroundService.finishTransfer(context, transferKey)
                            _receive.update {
                                it.copy(
                                    jobId = null,
                                    phase = if (problem.cancelled) ReceivePhase.IDLE else ReceivePhase.FAILED,
                                    problem = if (problem.cancelled) null else problem,
                                )
                            }
                        }
                    },
                )
                var stale = false
                synchronized(receiveJobLock) {
                    if (receiveGen.get() != gen) {
                        stale = true
                    } else if (!finished.get()) {
                        _receive.update { it.copy(jobId = searchId, activityLabel = "Looking on this Wi-Fi") }
                    }
                }
                if (stale) {
                    runCatching { engine.declineNearbyOffer(searchId) }
                    runCatching { engine.cancelJob(searchId) }
                    TransferForegroundService.finishTransfer(context, transferKey)
                }
            } catch (e: Exception) {
                if (receiveGen.get() != gen) return@launch
                _receive.update { it.copy(phase = ReceivePhase.FAILED, problem = problemFromThrowable(e)) }
            }
        }
    }

    fun acceptNearbyOffer() {
        val offer = _receive.value.nearbyOffer ?: return
        val gen = receiveGen.get()
        val transferKey = "receive:$gen"
        // Set downloading state BEFORE invoking Rust so a fast terminal callback is never overwritten.
        _receive.update {
            it.copy(
                phase = ReceivePhase.DOWNLOADING,
                viaNearby = true,
                activityLabel = "Receiving over Wi-Fi",
                problem = null,
            )
        }
        TransferForegroundService.updateProgress(
            context = context,
            title = "Receiving ${offer.name}",
            done = 0L,
            total = offer.size,
            bytesPerSec = 0L,
            jobId = offer.searchId.toLong(),
            statusOverride = "Receiving over Wi-Fi",
            targetTab = TransferForegroundService.TARGET_RECEIVE,
            transferKey = transferKey,
        )
        scope.launch {
            runCatching { engine.acceptNearbyOffer(offer.searchId) }
                .onFailure { e ->
                    if (receiveGen.get() != gen) return@onFailure
                    TransferForegroundService.finishTransfer(context, transferKey)
                    _receive.update {
                        it.copy(
                            phase = ReceivePhase.FAILED,
                            nearbyOffer = null,
                            jobId = null,
                            problem = problemFromThrowable(e),
                        )
                    }
                }
        }
    }

    fun declineNearbyOffer() {
        val offer = _receive.value.nearbyOffer ?: return
        val prevGen = receiveGen.getAndIncrement()
        runCatching { engine.declineNearbyOffer(offer.searchId) }
        TransferForegroundService.finishTransfer(context, "receive:$prevGen")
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
                .onFailure { showMessage(it.readable("Could not burn link.")) }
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

        suspend fun list(check: Boolean) = access { engine.linksList(check) }.also { _linkCount.value = it.rows.size }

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
            }.onFailure { showMessage(it.readable("Could not start browser approval.")) }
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
            }.onFailure { showMessage(it.readable("Could not approve this sender.")) }
        }
    }

    fun blockInboxSender(handle: String) {
        scope.launch {
            runCatching { engine.inboxBlockSender(handle) }.onSuccess {
                showMessage("Blocked @$handle")
                refreshInbox()
            }.onFailure { showMessage(it.readable("Could not block @$handle.")) }
        }
    }

    fun dismissInboxItem(deliveryId: String) {
        scope.launch {
            runCatching { engine.inboxDismiss(deliveryId) }.onSuccess {
                refreshInbox()
            }.onFailure { showMessage(it.readable("Could not dismiss this delivery.")) }
        }
    }

    fun setInboxPolicy(policy: String) {
        scope.launch {
            runCatching { engine.inboxSetPolicy(policy) }.onSuccess {
                refreshInbox()
            }.onFailure { showMessage(it.readable("Could not change who can deliver to you.")) }
        }
    }

    fun revokeInboxDevice(deviceId: String) {
        scope.launch {
            runCatching { engine.inboxRevokeDevice(deviceId) }.onSuccess {
                showMessage("Device removed")
                refreshInbox()
            }.onFailure { showMessage(it.readable("Could not remove this device.")) }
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
                    val msg = e.readable("")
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
                    // The payment already went through: one dropped request must not end the check.
                    last = runCatching { engine.billingGiftRefresh(transactionId, receiptToken) }
                        .getOrElse { e -> if (attempt == 11) throw e else return@repeat }
                    if (last.state in setOf("active", "pending", "delivered", "completed", "canceled", "cancelled")) {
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
                    error = e.readable("Update verification failed."),
                )
            }
        }
    }

    private fun problemFromThrowable(e: Throwable, fallback: String = "Something went wrong."): ProblemInfo {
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
            message = e.readable(fallback),
            hint = null,
            cancelled = false,
            passphrase = false,
            missing = false,
            outdated = false,
        )
    }
}

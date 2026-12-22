// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! UniFFI facade over `buraq-client`, `buraq-protocol`, and `buraq-crypto-core` for mobile apps.

mod types;

pub use types::*;

use anyhow::{Result, anyhow, ensure};
use buraq_client::{
    Cancel, Progress, SenderEdge, auth, awake, backup, http, inbox, links, nearby,
    payload::{Payload, StreamSource},
    receive::{self, Found, Link, Unlocked, free_path},
    release::{self, MAX_DOWNLOAD, Version, Wanted},
    saved_links::{self, FALLBACK_NOTICE, KeystoreProvider, SavedLinks},
    send::{self, Hooks, Options, Sent},
    session::{self, Account},
    state::{Record, StateDir, now},
};
use buraq_protocol::{
    ClientKind, DeliveryState, InboxPolicy, PayloadType, TransferStatus, UNLIMITED_DOWNLOADS,
    UploadStatus,
};
use qrcodegen::{QrCode, QrCodeEcc};
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::{self, Read},
    net::Ipv4Addr,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, AtomicUsize, Ordering},
    },
    thread,
    time::{Duration, Instant},
};
use zeroize::Zeroizing;

uniffi::setup_scaffolding!();

const PROGRESS_EVERY: Duration = Duration::from_millis(200);
const NEARBY_FIND_TIMEOUT: Duration = Duration::from_secs(300);
const NEARBY_OFF_MARKER: &str = "nearby-off";

struct PlatformKeystore(Arc<dyn PlatformBridge>);

impl KeystoreProvider for PlatformKeystore {
    fn get_or_create(&self, account: &str, create: Option<&[u8; 32]>) -> Result<Option<[u8; 32]>> {
        let payload = create.map(|bytes| bytes.to_vec());
        let reply = self
            .0
            .keystore_get_or_create(account.to_owned(), payload)
            .map_err(|e| anyhow!("{e}"))?;
        match reply {
            None => Ok(None),
            Some(bytes) => {
                ensure!(bytes.len() == 32, "platform keystore key is damaged");
                let arr: [u8; 32] = bytes
                    .try_into()
                    .map_err(|_| anyhow!("platform keystore key is damaged"))?;
                Ok(Some(arr))
            }
        }
    }
}

/// Bridges a Kotlin `ByteReader` callback into a standard Rust `io::Read` with buffered chunks.
struct ForeignRead {
    reader: Arc<dyn ByteReader>,
    buf: Vec<u8>,
    pos: usize,
    eof: bool,
}

impl ForeignRead {
    fn new(reader: Arc<dyn ByteReader>) -> Self {
        Self {
            reader,
            buf: Vec::new(),
            pos: 0,
            eof: false,
        }
    }
}

impl Read for ForeignRead {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        if out.is_empty() {
            return Ok(0);
        }
        if self.pos < self.buf.len() {
            let n = out.len().min(self.buf.len() - self.pos);
            out[..n].copy_from_slice(&self.buf[self.pos..self.pos + n]);
            self.pos += n;
            return Ok(n);
        }
        if self.eof {
            return Ok(0);
        }
        let want = out.len().clamp(256 * 1024, 1024 * 1024) as u32;
        let chunk = self
            .reader
            .read_chunk(want)
            .map_err(|e| io::Error::other(e.to_string()))?;
        if chunk.is_empty() {
            self.eof = true;
            return Ok(0);
        }
        let n = out.len().min(chunk.len());
        out[..n].copy_from_slice(&chunk[..n]);
        if n < chunk.len() {
            self.buf = chunk;
            self.pos = n;
        }
        Ok(n)
    }
}

impl Drop for ForeignRead {
    fn drop(&mut self) {
        self.reader.close_reader();
    }
}

struct FoundEntry {
    found: Arc<Found>,
    unlocked: Option<Unlocked>,
    passphrase: Option<Zeroizing<String>>,
}

struct ReportContext {
    found: Arc<Found>,
    passphrase: Option<Zeroizing<String>>,
}

struct NearbyPending {
    decision_tx: Mutex<Option<std::sync::mpsc::Sender<bool>>>,
    cancel: Cancel,
}

#[derive(Default)]
struct NearbyShares {
    shares: HashMap<u64, (Option<String>, nearby::Share)>,
    // A burn may arrive after the sender record is saved and before the link hook runs.
    burned: HashSet<String>,
}

#[derive(uniffi::Object)]
pub struct BuraqEngine {
    records: StateDir,
    server_origin: String,
    release_key: Option<String>,
    next_id: AtomicU64,
    selections: Mutex<HashMap<u64, Arc<Payload>>>,
    jobs: Mutex<HashMap<u64, Cancel>>,
    nearby_shares: Mutex<NearbyShares>,
    found: Mutex<HashMap<u64, FoundEntry>>,
    /// Staging folders with a download running in them.
    receiving: Mutex<HashSet<PathBuf>>,
    report_contexts: Mutex<HashMap<u64, ReportContext>>,
    nearby_pending: Mutex<HashMap<u64, Arc<NearbyPending>>>,
    browser_auth_cancel: Mutex<Option<Cancel>>,
    awake: awake::Awake,
    active_transfers: AtomicU64,
}

impl Drop for BuraqEngine {
    fn drop(&mut self) {
        if let Ok(mut pending) = self.nearby_pending.lock() {
            for (_, item) in pending.drain() {
                item.cancel.cancel();
                if let Ok(mut tx) = item.decision_tx.lock()
                    && let Some(sender) = tx.take()
                {
                    let _ = sender.send(false);
                }
            }
        }
        if let Ok(mut jobs) = self.jobs.lock() {
            for (_, cancel) in jobs.drain() {
                cancel.cancel();
            }
        }
    }
}

impl BuraqEngine {
    fn alloc_id(&self) -> u64 {
        self.next_id.fetch_add(1, Ordering::Relaxed)
    }

    fn api(&self) -> Result<http::Api> {
        http::Api::new(self.server_origin.clone())
    }

    fn token(&self, api: &http::Api) -> Result<Option<Zeroizing<String>>> {
        session::read_saved(&self.records, &api.origin)
    }

    fn require_token(&self, api: &http::Api) -> Result<Zeroizing<String>> {
        self.token(api)?
            .ok_or_else(|| anyhow!("Sign in to use your Buraq inbox"))
    }

    fn transfer_started(&self) {
        if self.active_transfers.fetch_add(1, Ordering::SeqCst) == 0 {
            self.awake.set(true);
        }
    }

    fn transfer_finished(&self) {
        if self.active_transfers.fetch_sub(1, Ordering::SeqCst) == 1 {
            self.awake.set(false);
        }
    }

    fn nearby_enabled(&self) -> bool {
        !self.records.0.join(NEARBY_OFF_MARKER).exists()
    }
}

/// Asks the server about every link, a few at a time: one after another, a long list on a slow
/// network would take as many round trips.
fn look_up(
    state: &StateDir,
    records: &[(String, Record)],
) -> HashMap<String, Result<Option<UploadStatus>>> {
    let next = AtomicUsize::new(0);
    let found = Mutex::new(HashMap::new());
    std::thread::scope(|scope| {
        for _ in 0..records.len().min(4) {
            scope.spawn(|| {
                while let Some((id, record)) = records.get(next.fetch_add(1, Ordering::Relaxed)) {
                    if record.pending_close || record.error.is_some() {
                        continue;
                    }
                    let answer = links::refresh(state, id, record);
                    found.lock().expect("found").insert(id.clone(), answer);
                }
            });
        }
    });
    found.into_inner().expect("found")
}

fn convert_account(account: Account) -> AccountInfo {
    AccountInfo {
        username: account.username,
        tier: account.tier,
        pro_until: account.pro_until,
        unseen_gift: account.unseen_gift.map(|g| UnseenGiftInfo {
            id: g.id,
            period: g.period,
            from_handle: g.from_handle,
            note: g.note,
            starts_at: g.starts_at,
            ends_at: g.ends_at,
        }),
        is_new: account.is_new,
        max_delivery_recipients: account.max_delivery_recipients as u32,
        deliver_to_self: account.deliver_to_self,
        remaining_daily_bytes: account.remaining_daily_bytes,
        remaining_live_bytes: account.remaining_live_bytes,
        quota: account.quota.map(|q| QuotaInfo {
            max_transfer_bytes: q.max_transfer_bytes,
            max_ttl_minutes: q.max_ttl_minutes,
            max_downloads: q.max_downloads,
            daily_bytes: q.daily_bytes,
            live_bytes: q.live_bytes,
        }),
    }
}

fn for_mobile_app(url: &url::Url, create: bool) -> String {
    let mut marked = url.clone();
    if let Some(fragment) = url.fragment() {
        let marker = if create { "desktop-new" } else { "desktop" };
        marked.set_fragment(Some(&format!("{fragment}/{marker}")));
    }
    marked.to_string()
}

struct SendReporter {
    job_id: u64,
    callbacks: Arc<dyn SendCallbacks>,
    total: Mutex<u64>,
    last: Mutex<Option<(Instant, u64)>>,
}

impl SendReporter {
    fn new(job_id: u64, callbacks: Arc<dyn SendCallbacks>) -> Self {
        Self {
            job_id,
            callbacks,
            total: Mutex::new(0),
            last: Mutex::new(None),
        }
    }
}

impl Progress for SendReporter {
    fn start(&self, total: u64) {
        *self.total.lock().expect("total") = total;
        *self.last.lock().expect("last") = Some((Instant::now(), 0));
        self.callbacks.on_progress(self.job_id, 0, total, 0);
    }

    fn set(&self, done: u64) {
        let total = *self.total.lock().expect("total");
        let now = Instant::now();
        let mut last = self.last.lock().expect("last");
        let (emit, speed) = match *last {
            Some((_at, prev_done)) if done < prev_done => {
                *last = Some((now, done));
                (true, 0)
            }
            Some((at, _prev_done)) if done < total && now.duration_since(at) < PROGRESS_EVERY => {
                (false, 0)
            }
            Some((at, prev_done)) => {
                let dt = now.duration_since(at).as_secs_f64();
                let delta = done.saturating_sub(prev_done);
                let bps = if dt > 0.01 {
                    (delta as f64 / dt) as u64
                } else {
                    0
                };
                (true, bps)
            }
            None => (true, 0),
        };
        if emit {
            *last = Some((now, done));
            drop(last);
            self.callbacks.on_progress(self.job_id, done, total, speed);
        }
    }

    fn activity(&self, label: &'static str) {
        if label == "Reconnecting" {
            *self.last.lock().expect("last") = None;
        }
        self.callbacks.on_activity(self.job_id, label.to_owned());
    }
}

struct ReceiveReporter {
    job_id: u64,
    callbacks: Arc<dyn ReceiveCallbacks>,
    total: Mutex<u64>,
    last: Mutex<Option<(Instant, u64)>>,
    last_edge: Mutex<Option<Instant>>,
    via_nearby: Mutex<bool>,
}

impl ReceiveReporter {
    fn new(job_id: u64, callbacks: Arc<dyn ReceiveCallbacks>) -> Self {
        Self {
            job_id,
            callbacks,
            total: Mutex::new(0),
            last: Mutex::new(None),
            last_edge: Mutex::new(None),
            via_nearby: Mutex::new(false),
        }
    }
}

impl Progress for ReceiveReporter {
    fn start(&self, total: u64) {
        *self.total.lock().expect("total") = total;
        *self.last.lock().expect("last") = Some((Instant::now(), 0));
        *self.via_nearby.lock().expect("nearby") = false;
        self.callbacks.on_progress(self.job_id, 0, total, 0);
    }

    fn set(&self, done: u64) {
        let total = *self.total.lock().expect("total");
        let now = Instant::now();
        let mut last = self.last.lock().expect("last");
        let (emit, speed) = match *last {
            Some((_, prev_done)) if done < prev_done => {
                *last = Some((now, done));
                (true, 0)
            }
            Some((at, _)) if done < total && now.duration_since(at) < PROGRESS_EVERY => (false, 0),
            Some((at, prev_done)) => {
                let dt = now.duration_since(at).as_secs_f64();
                let delta = done.saturating_sub(prev_done);
                let bps = if dt > 0.01 {
                    (delta as f64 / dt) as u64
                } else {
                    0
                };
                (true, bps)
            }
            None => (true, 0),
        };
        if emit {
            *last = Some((now, done));
            drop(last);
            self.callbacks.on_progress(self.job_id, done, total, speed);
        }
    }

    fn activity(&self, label: &'static str) {
        if label.to_lowercase().contains("nearby") {
            *self.via_nearby.lock().expect("nearby") = true;
        } else if label == "Downloading" || label == "Resuming" {
            *self.via_nearby.lock().expect("nearby") = false;
            *self.last.lock().expect("last") = Some((Instant::now(), 0));
        } else if label == "Reconnecting" {
            *self.last.lock().expect("last") = None;
        }
        self.callbacks.on_activity(self.job_id, label.to_owned());
    }

    fn sender_edge(&self, edge: SenderEdge) {
        let total = *self.total.lock().expect("total");
        let now = Instant::now();
        let mut last = self.last_edge.lock().expect("edge");
        if last.is_some_and(|at| now.duration_since(at) < PROGRESS_EVERY && edge.uploaded < total) {
            return;
        }
        *last = Some(now);
        drop(last);
        self.callbacks.on_sender_edge(
            self.job_id,
            edge.uploaded,
            total,
            edge.ready,
            edge.next_piece_left,
            edge.bytes_per_sec,
        );
    }
}

struct NearbyDownloadReporter {
    search_id: u64,
    callbacks: Arc<dyn NearbyFindCallbacks>,
    total: Mutex<u64>,
    last: Mutex<Option<Instant>>,
}

impl Progress for NearbyDownloadReporter {
    fn start(&self, total: u64) {
        *self.total.lock().expect("total") = total;
        self.callbacks.on_progress(self.search_id, 0, total);
    }
    fn set(&self, done: u64) {
        let total = *self.total.lock().expect("total");
        let now = Instant::now();
        let mut last = self.last.lock().expect("last");
        if last.is_some_and(|at| now.duration_since(at) < PROGRESS_EVERY && done < total) {
            return;
        }
        *last = Some(now);
        drop(last);
        self.callbacks.on_progress(self.search_id, done, total);
    }
}

struct UpdateProgressBridge(Arc<dyn UpdateProgressCallback>, Mutex<u64>);

impl Progress for UpdateProgressBridge {
    fn start(&self, total: u64) {
        *self.1.lock().expect("total") = total;
        self.0.on_progress(0, total);
    }
    fn set(&self, done: u64) {
        let total = *self.1.lock().expect("total");
        self.0.on_progress(done, total);
    }
}

struct MobileSendHooks {
    engine: Arc<BuraqEngine>,
    api: http::Api,
    job_id: u64,
    payload: Arc<Payload>,
    cancel: Cancel,
    callbacks: Arc<dyn SendCallbacks>,
    start_nearby: bool,
}

impl Hooks for MobileSendHooks {
    fn verify_turnstile(&self) -> Option<Result<Zeroizing<String>>> {
        let token = self
            .callbacks
            .on_turnstile_needed(self.job_id, "send".to_owned())?;
        if token.trim().is_empty() {
            return None;
        }
        self.callbacks.on_verified(self.job_id);
        Some(Ok(Zeroizing::new(token)))
    }

    fn verify(&self) -> Result<Zeroizing<String>> {
        let request = auth::start(&self.api, auth::Purpose::Guest)?;
        let browser = for_mobile_app(&request.browser_url, false);
        self.callbacks.on_browser_verify(
            self.job_id,
            request.code.clone(),
            browser,
            request.device_url.clone(),
        );
        let proof = auth::wait(&self.api, &request, &self.cancel)?;
        self.callbacks.on_verified(self.job_id);
        Ok(proof)
    }

    fn link(&self, link: &str, sent: &Sent) -> Result<()> {
        let info = SentInfo {
            id: sent.id.clone(),
            name: sent.name.clone(),
            size: sent.size,
            ttl_minutes: sent.ttl_minutes,
            max_downloads: sent.max_downloads.map(u32::from),
            expires_unix: sent.expires_unix,
            locked: sent.locked,
            delivered: sent
                .delivered
                .iter()
                .map(|d| DeliveryOutcome {
                    handle: d.handle.clone(),
                    status: format!("{:?}", d.status).to_lowercase(),
                })
                .collect(),
        };
        if self.start_nearby
            && let Some(expires) = sent.expires_unix
            && let Some(link_sender) = &sent.nearby
            && let Ok(code) = nearby::new_code()
            && let Ok(key) = code.key()
        {
            let code_text = (*code.words()).clone();
            let cb = self.callbacks.clone();
            let job_id = self.job_id;
            let parties = vec![link_sender.party(), nearby::Party::sender(key, None)];
            let code_for_cb = code_text.clone();
            let registered = {
                let mut local = self.engine.nearby_shares.lock().expect("nearby");
                if local.burned.contains(&sent.id) || self.cancel.is_cancelled() {
                    false
                } else if let Ok(share) = nearby::Share::start_until(
                    parties,
                    self.payload.clone(),
                    Some(expires),
                    move |status| {
                        cb.on_nearby(
                            job_id,
                            Some(code_for_cb.clone()),
                            status.receiving,
                            status.received,
                        );
                    },
                ) {
                    local
                        .shares
                        .insert(self.job_id, (Some(sent.id.clone()), share));
                    true
                } else {
                    false
                }
            };
            self.callbacks.on_link(self.job_id, link.to_owned(), info);
            if registered {
                self.callbacks.on_nearby(self.job_id, Some(code_text), 0, 0);
            }
        } else {
            self.callbacks.on_link(self.job_id, link.to_owned(), info);
        }
        Ok(())
    }

    fn link_warning(&self, message: &str) {
        self.callbacks
            .on_link_warning(self.job_id, message.to_owned());
    }
}

#[derive(Debug, PartialEq, Eq, uniffi::Enum)]
pub enum RestoreOutcome {
    Restored,
    Existing,
    Invalid,
    Ended,
}

#[uniffi::export]
impl BuraqEngine {
    #[uniffi::constructor]
    pub fn new(
        state_dir: String,
        server_origin: String,
        app_version: String,
        release_key: Option<String>,
        platform: Arc<dyn PlatformBridge>,
    ) -> Result<Arc<Self>, MobileError> {
        http::identify(buraq_protocol::App::Android, &app_version);

        // Wire platform callbacks once for the process.
        saved_links::register_keystore(PlatformKeystore(platform.clone()));
        let awake_platform = platform.clone();
        awake::register_hook(move |busy| awake_platform.set_awake(busy));
        let mcast_platform = platform.clone();
        nearby::register_multicast_lock(move |active| mcast_platform.set_multicast_lock(active));
        let iface_platform = platform.clone();
        nearby::register_interfaces_provider(move || {
            iface_platform
                .local_ipv4_interfaces()
                .into_iter()
                .filter_map(|iface| {
                    let ip: Ipv4Addr = iface.ip.parse().ok()?;
                    let broadcast = iface.broadcast.and_then(|b| b.parse().ok());
                    Some(nearby::NetInterface { ip, broadcast })
                })
                .collect()
        });

        let origin = http::origin(&server_origin).map_err(MobileError::from_anyhow)?;
        let records =
            StateDir::open_at(PathBuf::from(state_dir)).map_err(MobileError::from_anyhow)?;
        Ok(Arc::new(Self {
            records,
            server_origin: origin,
            release_key: release_key.filter(|k| !k.trim().is_empty()),
            next_id: AtomicU64::new(1),
            selections: Mutex::new(HashMap::new()),
            jobs: Mutex::new(HashMap::new()),
            nearby_shares: Mutex::new(NearbyShares::default()),
            found: Mutex::new(HashMap::new()),
            receiving: Mutex::new(HashSet::new()),
            report_contexts: Mutex::new(HashMap::new()),
            nearby_pending: Mutex::new(HashMap::new()),
            browser_auth_cancel: Mutex::new(None),
            awake: awake::Awake::new(),
            active_transfers: AtomicU64::new(0),
        }))
    }

    pub fn account(&self) -> Result<Option<AccountInfo>, MobileError> {
        let api = self.api().map_err(MobileError::from_anyhow)?;
        let Some(token) = self.token(&api).map_err(MobileError::from_anyhow)? else {
            return Ok(None);
        };
        match session::profile(&api, &token) {
            Ok(account) => Ok(Some(convert_account(account))),
            Err(error) if http::has_status(&error, http::Status::UNAUTHORIZED) => {
                let _ = session::remove_if_matches(&api, &self.records, &token);
                Ok(None)
            }
            Err(error) => Err(MobileError::from_anyhow(error)),
        }
    }

    pub fn acknowledge_gift(&self, gift_id: i64) -> Result<(), MobileError> {
        let api = self.api().map_err(MobileError::from_anyhow)?;
        let Some(token) = self.token(&api).map_err(MobileError::from_anyhow)? else {
            return Ok(());
        };
        session::acknowledge_gift(&api, &token, gift_id).map_err(MobileError::from_anyhow)
    }

    pub fn transfer_options(
        &self,
        signed_in: bool,
    ) -> Result<Option<TransferOptionsInfo>, MobileError> {
        let api = self.api().map_err(MobileError::from_anyhow)?;
        let token = if signed_in {
            self.token(&api).map_err(MobileError::from_anyhow)?
        } else {
            None
        };
        let opts = send::transfer_options(&api, token.as_deref().map(|s| s.as_str()))
            .map_err(MobileError::from_anyhow)?;
        let account = if signed_in {
            token
                .as_deref()
                .and_then(|t| session::profile(&api, t.as_str()).ok())
        } else {
            None
        };
        Ok(opts.map(|o| TransferOptionsInfo {
            max_transfer_bytes: o.max_transfer_bytes,
            max_ttl_minutes: o.max_ttl_minutes,
            default_ttl_minutes: o.default_ttl_minutes,
            max_downloads: u32::from(o.max_downloads),
            default_max_downloads: u32::from(o.default_downloads),
            unlimited_downloads: o.max_downloads == UNLIMITED_DOWNLOADS,
            human_check_required: o.verification_required,
            deliver_to_self: account.as_ref().is_some_and(|a| a.deliver_to_self),
            max_delivery_recipients: account
                .as_ref()
                .map_or(0, |a| a.max_delivery_recipients as u32),
        }))
    }

    pub fn plans(&self) -> Result<Option<PlansInfo>, MobileError> {
        let api = self.api().map_err(MobileError::from_anyhow)?;
        let catalog = send::plans(&api).map_err(MobileError::from_anyhow)?;
        Ok(catalog.map(|c| {
            let pro = c.plans.iter().find(|p| p.id == "pro");
            let price = pro.and_then(|p| p.price.as_ref());
            PlansInfo {
                support_url: c.support_url,
                pro_monthly_cents: price.map(|p| u64::from(p.monthly)),
                pro_yearly_cents: price.map(|p| u64::from(p.yearly)),
                pro_currency: price.map(|p| p.currency.clone()),
                tiers: c
                    .plans
                    .into_iter()
                    .map(|p| PlanLimitInfo {
                        tier: p.id,
                        max_transfer_bytes: p.limits.max_transfer_bytes,
                        max_ttl_minutes: p.limits.max_ttl_minutes,
                        max_downloads: u32::from(p.limits.max_downloads),
                        live_bytes: p.limits.live_bytes,
                        daily_bytes: p.limits.daily_bytes,
                        active_uploads: u32::from(p.limits.active_uploads),
                    })
                    .collect(),
            }
        }))
    }

    pub fn sign_out(&self) -> Result<SignOutResult, MobileError> {
        let api = self.api().map_err(MobileError::from_anyhow)?;
        let outcome =
            session::forget_local_first(&api, &self.records).map_err(MobileError::from_anyhow)?;
        let remote_note = if outcome.had_session && !outcome.remote_revoked {
            Some(
                "Signed out here. The server could not be reached to revoke the old token yet."
                    .to_owned(),
            )
        } else {
            None
        };
        Ok(SignOutResult {
            remote_revoked: outcome.remote_revoked,
            remote_note,
        })
    }

    pub fn passkey_login_start(
        &self,
        username: Option<String>,
    ) -> Result<PasskeyChallengeInfo, MobileError> {
        let api = self.api().map_err(MobileError::from_anyhow)?;
        let challenge = auth::passkey_login_start(&api, username.as_deref())
            .map_err(MobileError::from_anyhow)?;
        Ok(PasskeyChallengeInfo {
            ceremony: challenge.ceremony,
            request_json: challenge.request_json,
        })
    }

    pub fn passkey_login_finish(
        &self,
        ceremony: String,
        credential_json: String,
    ) -> Result<AccountInfo, MobileError> {
        let api = self.api().map_err(MobileError::from_anyhow)?;
        let token = auth::passkey_login_finish(&api, &ceremony, &credential_json)
            .map_err(MobileError::from_anyhow)?;
        let kept = session::keep(&api, &self.records, &token).map_err(MobileError::from_anyhow)?;
        Ok(convert_account(kept.account))
    }

    pub fn passkey_register_start(
        &self,
        username: String,
        turnstile_token: Option<String>,
    ) -> Result<PasskeyChallengeInfo, MobileError> {
        let api = self.api().map_err(MobileError::from_anyhow)?;
        let challenge = auth::passkey_register_start(&api, &username, turnstile_token.as_deref())
            .map_err(MobileError::from_anyhow)?;
        Ok(PasskeyChallengeInfo {
            ceremony: challenge.ceremony,
            request_json: challenge.request_json,
        })
    }

    pub fn passkey_register_finish(
        &self,
        ceremony: String,
        credential_json: String,
    ) -> Result<AccountInfo, MobileError> {
        let api = self.api().map_err(MobileError::from_anyhow)?;
        let token = auth::passkey_register_finish(&api, &ceremony, &credential_json)
            .map_err(MobileError::from_anyhow)?;
        let kept = session::keep(&api, &self.records, &token).map_err(MobileError::from_anyhow)?;
        Ok(convert_account(kept.account))
    }

    pub fn passkey_recovery_start(
        &self,
        username: String,
        recovery_code: String,
        turnstile_token: Option<String>,
    ) -> Result<PasskeyChallengeInfo, MobileError> {
        let api = self.api().map_err(MobileError::from_anyhow)?;
        let challenge = auth::passkey_recovery_start(
            &api,
            &username,
            &recovery_code,
            turnstile_token.as_deref(),
        )
        .map_err(MobileError::from_anyhow)?;
        Ok(PasskeyChallengeInfo {
            ceremony: challenge.ceremony,
            request_json: challenge.request_json,
        })
    }

    pub fn browser_sign_in_start(
        self: &Arc<Self>,
        create: bool,
        callbacks: Arc<dyn BrowserAuthCallbacks>,
    ) -> Result<(), MobileError> {
        let cancel = Cancel::new();
        if let Some(prev) = self
            .browser_auth_cancel
            .lock()
            .expect("auth")
            .replace(cancel.clone())
        {
            prev.cancel();
        }
        let api = self.api().map_err(MobileError::from_anyhow)?;
        let engine = self.clone();
        thread::spawn(move || {
            let outcome = (|| -> Result<Account> {
                let request = auth::start(&api, auth::Purpose::Login)?;
                let browser = for_mobile_app(&request.browser_url, create);
                callbacks.on_code(
                    request.code.clone(),
                    browser,
                    request.device_url.clone(),
                    request.expires_in,
                );
                let token = auth::wait(&api, &request, &cancel)?;
                let kept = session::keep(&api, &engine.records, &token)?;
                Ok(kept.account)
            })();
            match outcome {
                Ok(account) => callbacks.on_signed_in(convert_account(account)),
                Err(error) => callbacks.on_failed(ProblemInfo::from_anyhow(error)),
            }
        });
        Ok(())
    }

    pub fn browser_sign_in_cancel(&self) {
        if let Some(cancel) = self.browser_auth_cancel.lock().expect("auth").take() {
            cancel.cancel();
        }
    }

    pub fn prepare_selection(
        &self,
        items: Vec<ContentDescriptor>,
        opener: Arc<dyn ContentOpener>,
    ) -> Result<SelectionInfo, MobileError> {
        let sources: Vec<StreamSource> = items
            .into_iter()
            .map(|item| {
                let open_opener = opener.clone();
                let open_id = item.id.clone();
                let check_opener = opener.clone();
                let check_id = item.id.clone();
                StreamSource {
                    name: item.name,
                    size: item.size,
                    mime_type: item.mime_type,
                    uri: item.uri.or_else(|| Some(item.id.clone())),
                    verify_unchanged: Some(Arc::new(move || {
                        check_opener
                            .verify_unchanged(check_id.clone())
                            .map_err(|e| anyhow!("{e}"))
                    })),
                    open: Arc::new(move || {
                        let reader = open_opener
                            .open_reader(open_id.clone())
                            .map_err(|e| io::Error::other(e.to_string()))?;
                        Ok(Box::new(ForeignRead::new(reader)))
                    }),
                }
            })
            .collect();
        let payload = Payload::from_streams(sources).map_err(MobileError::from_anyhow)?;
        let id = self.alloc_id();
        let info = SelectionInfo {
            id,
            name: payload.metadata.display_name.clone(),
            files: payload.files() as u32,
            size: payload.content_size(),
            packed: matches!(payload.metadata.payload_type, PayloadType::ZipStream),
        };
        let mut selections = self.selections.lock().expect("selections");
        selections.retain(|kept, _| id.saturating_sub(*kept) < 8);
        selections.insert(id, Arc::new(payload));
        Ok(info)
    }

    pub fn list_pending_uploads(&self) -> Result<Vec<PendingUploadInfo>, MobileError> {
        links::drain_pending_closes(&self.records);
        let saved = SavedLinks::new(&self.records);
        let mut snap = saved.snapshot(None).ok();
        let checkpoints = buraq_client::upload_checkpoint::list(&self.records)
            .map_err(MobileError::from_anyhow)?;
        let current = now();
        let mut out = Vec::new();
        for cp in checkpoints {
            if cp.is_expired(current) {
                buraq_client::upload_checkpoint::remove(&self.records, &cp.id);
                continue;
            }
            if let Ok(Some(rec)) = self.records.load(&cp.id)
                && rec.pending_close
            {
                buraq_client::upload_checkpoint::remove(&self.records, &cp.id);
                continue;
            }
            let link = snap
                .as_mut()
                .and_then(|s| s.links.remove(&cp.id))
                .map(|url| (*url).clone());
            out.push(PendingUploadInfo {
                id: cp.id,
                name: cp.name,
                size: cp.size,
                expires: cp.expires,
                sources: cp
                    .source_paths
                    .into_iter()
                    .map(|p| p.to_string_lossy().into_owned())
                    .collect(),
                link,
            });
        }
        Ok(out)
    }

    pub fn resume_upload_with_selection(
        self: &Arc<Self>,
        transfer_id: String,
        selection_id: u64,
        callbacks: Arc<dyn SendCallbacks>,
    ) -> Result<u64, MobileError> {
        let payload = self
            .selections
            .lock()
            .expect("selections")
            .get(&selection_id)
            .cloned()
            .ok_or_else(|| MobileError::simple("Select the original files before resuming."))?;
        let api = self.api().map_err(MobileError::from_anyhow)?;
        let saved_links = SavedLinks::new(&self.records);
        let stream_key = saved_links
            .open_resume_key(&transfer_id, None)
            .map_err(MobileError::from_anyhow)?
            .ok_or_else(|| {
                MobileError::simple(
                    "This upload's encryption key is no longer available on this device.",
                )
            })?;
        let saved_link = saved_links
            .snapshot(None)
            .ok()
            .and_then(|mut snap| snap.links.remove(&transfer_id))
            .map(|url| (*url).clone())
            .unwrap_or_default();
        let record_meta = self.records.load(&transfer_id).ok().flatten();
        let initial_sent = SentInfo {
            id: transfer_id.clone(),
            name: record_meta
                .as_ref()
                .map(|r| r.name.clone())
                .filter(|n| !n.is_empty())
                .unwrap_or_else(|| payload.metadata.display_name.clone()),
            size: payload.metadata.total_plaintext_size,
            ttl_minutes: None,
            max_downloads: None,
            expires_unix: record_meta.as_ref().map(|r| r.expires).filter(|&e| e > 0),
            locked: record_meta.as_ref().is_some_and(|r| r.locked),
            delivered: Vec::new(),
        };
        let job_id = self.alloc_id();
        let cancel = Cancel::new();
        self.jobs
            .lock()
            .expect("jobs")
            .insert(job_id, cancel.clone());
        let engine = self.clone();
        thread::spawn(move || {
            engine.transfer_started();
            callbacks.on_link(job_id, saved_link, initial_sent);
            let reporter = SendReporter::new(job_id, callbacks.clone());
            let result = send::resume_with_payload(
                &api,
                &engine.records,
                &transfer_id,
                stream_key,
                &payload,
                Arc::new(reporter),
                &cancel,
            );
            engine.jobs.lock().expect("jobs").remove(&job_id);
            engine.transfer_finished();
            match result {
                Ok(_) => callbacks.on_done(job_id),
                Err(error) => {
                    engine.stop_nearby_share(job_id);
                    callbacks.on_failed(job_id, ProblemInfo::from_anyhow(error));
                }
            }
        });
        Ok(job_id)
    }

    pub fn abandon_pending_upload(&self, transfer_id: String) -> Result<(), MobileError> {
        buraq_client::upload_checkpoint::remove(&self.records, &transfer_id);
        let _ = SavedLinks::new(&self.records).forget(&transfer_id);
        if let Ok(Some(mut rec)) = self.records.load(&transfer_id)
            && links::close(&self.records, &transfer_id).is_err()
        {
            rec.pending_close = true;
            let _ = self.records.replace(&transfer_id, &rec);
        }
        Ok(())
    }

    pub fn start_send(
        self: &Arc<Self>,
        selection_id: u64,
        choice: SendChoice,
        callbacks: Arc<dyn SendCallbacks>,
    ) -> Result<u64, MobileError> {
        let payload = self
            .selections
            .lock()
            .expect("selections")
            .get(&selection_id)
            .cloned()
            .ok_or_else(|| MobileError::simple("Select files before sending."))?;
        let api = self.api().map_err(MobileError::from_anyhow)?;
        let session_token = if choice.guest {
            None
        } else {
            self.token(&api).map_err(MobileError::from_anyhow)?
        };
        let job_id = self.alloc_id();
        let cancel = Cancel::new();
        self.jobs
            .lock()
            .expect("jobs")
            .insert(job_id, cancel.clone());
        let start_nearby = self.nearby_enabled() && nearby::available();

        let engine = self.clone();
        thread::spawn(move || {
            engine.transfer_started();
            let reporter = SendReporter::new(job_id, callbacks.clone());
            let hooks = MobileSendHooks {
                engine: engine.clone(),
                api: api.clone(),
                job_id,
                payload: payload.clone(),
                cancel: cancel.clone(),
                callbacks: callbacks.clone(),
                start_nearby,
            };
            let options = Options {
                ttl_minutes: choice.ttl_minutes,
                max_downloads: choice.max_downloads.and_then(|n| u16::try_from(n).ok()),
                passphrase: choice
                    .passphrase
                    .filter(|p| !p.is_empty())
                    .map(|p| Zeroizing::new(p.into_bytes())),
                session: session_token,
                turnstile: choice
                    .turnstile_token
                    .filter(|t| !t.is_empty())
                    .map(Zeroizing::new),
                keep_failures: false,
                recipients: choice.recipients,
                include_passphrase: choice.include_passphrase,
                include_new_devices: choice.include_new_devices,
                nearby: start_nearby,
            };
            let result = send::send(
                &api,
                &engine.records,
                &payload,
                &options,
                &hooks,
                Arc::new(reporter),
                &cancel,
            );
            engine.jobs.lock().expect("jobs").remove(&job_id);
            engine.transfer_finished();
            match result {
                Ok(_) => callbacks.on_done(job_id),
                Err(error) => {
                    engine.stop_nearby_share(job_id);
                    callbacks.on_failed(job_id, ProblemInfo::from_anyhow(error));
                }
            }
        });
        Ok(job_id)
    }

    pub fn start_nearby_send(
        self: &Arc<Self>,
        selection_id: u64,
        callbacks: Arc<dyn SendCallbacks>,
    ) -> Result<u64, MobileError> {
        let payload = self
            .selections
            .lock()
            .expect("selections")
            .get(&selection_id)
            .cloned()
            .ok_or_else(|| MobileError::simple("Select files before sharing nearby."))?;
        let code = nearby::new_code().map_err(MobileError::from_anyhow)?;
        let key = code
            .key()
            .map_err(|e| MobileError::from_anyhow(anyhow!("{e}")))?;
        let code_text = (*code.words()).clone();
        let job_id = self.alloc_id();
        let cb = callbacks.clone();
        let code_for_cb = code_text.clone();
        let share = nearby::Share::start(
            vec![nearby::Party::sender(key, None)],
            payload.clone(),
            move |status| {
                cb.on_nearby(
                    job_id,
                    Some(code_for_cb.clone()),
                    status.receiving,
                    status.received,
                );
            },
        )
        .map_err(MobileError::from_anyhow)?;
        self.nearby_shares
            .lock()
            .expect("nearby")
            .shares
            .insert(job_id, (None, share));
        self.transfer_started();
        callbacks.on_nearby(job_id, Some(code_text), 0, 0);
        Ok(job_id)
    }

    pub fn retry_job(&self, job_id: u64) {
        if let Some(cancel) = self.jobs.lock().expect("jobs").get(&job_id) {
            cancel.retry_now();
        }
    }

    pub fn cancel_job(&self, job_id: u64) {
        if let Some(cancel) = self.jobs.lock().expect("jobs").remove(&job_id) {
            cancel.cancel();
        }
        if let Some(pending) = self.nearby_pending.lock().expect("pending").remove(&job_id) {
            pending.cancel.cancel();
            if let Some(tx) = pending.decision_tx.lock().expect("tx").take() {
                let _ = tx.send(false);
            }
        }
        let share = self
            .nearby_shares
            .lock()
            .expect("nearby")
            .shares
            .remove(&job_id);
        if let Some((id, mut share)) = share {
            share.stop();
            if id.is_none() {
                self.transfer_finished();
            }
        }
    }

    pub fn stop_nearby_share(&self, job_id: u64) {
        let share = self
            .nearby_shares
            .lock()
            .expect("nearby")
            .shares
            .remove(&job_id);
        if let Some((_, mut share)) = share {
            share.stop();
        }
    }

    pub fn classify_input(&self, text: String) -> InputKind {
        let trimmed = text.trim();
        if receive::looks_like_link(trimmed) {
            InputKind::Link
        } else if nearby::looks_like_code(trimmed) {
            InputKind::NearbyCode
        } else {
            InputKind::Unknown
        }
    }

    pub fn find_link(&self, link: String) -> Result<FoundLinkInfo, MobileError> {
        let parsed = Link::parse(&link).map_err(MobileError::from_anyhow)?;
        let found = Arc::new(parsed.find().map_err(MobileError::from_anyhow)?);
        let locked = found.locked();
        let live = found.live();
        let host = found.host().to_owned();
        let (unlocked, file) = if locked {
            (None, None)
        } else {
            let opened = found.unlock(None).map_err(MobileError::from_anyhow)?;
            let details = FileDetailsInfo {
                name: opened.file_name().to_owned(),
                size: opened.size(),
                archive: opened.archive(),
                mime_type: opened.mime_type().to_owned(),
            };
            (Some(opened), Some(details))
        };
        let id = self.alloc_id();
        {
            let mut reports = self.report_contexts.lock().expect("reports");
            reports.retain(|kept, _| id.saturating_sub(*kept) < 8);
            reports.insert(
                id,
                ReportContext {
                    found: found.clone(),
                    passphrase: None,
                },
            );
        }
        let mut store = self.found.lock().expect("found");
        store.retain(|kept, _| id.saturating_sub(*kept) < 8);
        store.insert(
            id,
            FoundEntry {
                found,
                unlocked,
                passphrase: None,
            },
        );
        Ok(FoundLinkInfo {
            id,
            host,
            locked,
            live,
            file,
        })
    }

    pub fn unlock_link(
        &self,
        found_id: u64,
        passphrase: String,
    ) -> Result<FileDetailsInfo, MobileError> {
        let mut store = self.found.lock().expect("found");
        let entry = store
            .get_mut(&found_id)
            .ok_or_else(|| MobileError::simple("Look up the link again."))?;
        let opened = entry
            .found
            .unlock(Some(passphrase.as_bytes()))
            .map_err(MobileError::from_anyhow)?;
        let details = FileDetailsInfo {
            name: opened.file_name().to_owned(),
            size: opened.size(),
            archive: opened.archive(),
            mime_type: opened.mime_type().to_owned(),
        };
        entry.unlocked = Some(opened);
        let secret = Zeroizing::new(passphrase);
        entry.passphrase = Some(secret.clone());
        drop(store);
        if let Some(ctx) = self
            .report_contexts
            .lock()
            .expect("reports")
            .get_mut(&found_id)
        {
            ctx.passphrase = Some(secret);
        }
        Ok(details)
    }

    pub fn report_transfer(
        &self,
        found_id: u64,
        reason: String,
        note: String,
        include_key: bool,
        include_passphrase: bool,
    ) -> Result<(), MobileError> {
        let (found, passphrase) = {
            let reports = self.report_contexts.lock().expect("reports");
            let ctx = reports
                .get(&found_id)
                .ok_or_else(|| MobileError::simple("Look up the link again."))?;
            (ctx.found.clone(), ctx.passphrase.clone())
        };
        let pass = if include_key && include_passphrase {
            passphrase.as_deref().map(|s| s.as_str())
        } else {
            None
        };
        found
            .report(&reason, &note, include_key, pass)
            .map_err(MobileError::from_anyhow)
    }

    pub fn start_receive(
        self: &Arc<Self>,
        found_id: u64,
        staging_dir: String,
        use_nearby: bool,
        callbacks: Arc<dyn ReceiveCallbacks>,
    ) -> Result<u64, MobileError> {
        let mut entry = self
            .found
            .lock()
            .expect("found")
            .remove(&found_id)
            .ok_or_else(|| MobileError::simple("Look up the link again."))?;
        let Some(unlocked) = entry.unlocked.take() else {
            self.found.lock().expect("found").insert(found_id, entry);
            return Err(MobileError::simple("Enter the passphrase first."));
        };
        let display_name = unlocked.file_name().to_owned();
        let mime_type = unlocked.mime_type().to_owned();
        let job_id = self.alloc_id();
        let claimed = claim_receive_dir(
            &mut self.receiving.lock().expect("receiving"),
            Path::new(&staging_dir),
            entry.found.id(),
            &display_name,
        );
        let job_dir = match claimed {
            Ok(dir) => dir,
            Err(err) => {
                entry.unlocked = Some(unlocked);
                self.found.lock().expect("found").insert(found_id, entry);
                return Err(MobileError::from_anyhow(err));
            }
        };

        let dest = job_dir.join(&display_name);

        let cancel = Cancel::new();
        self.jobs
            .lock()
            .expect("jobs")
            .insert(job_id, cancel.clone());
        let allow_nearby = use_nearby && self.nearby_enabled();
        let engine = self.clone();

        thread::spawn(move || {
            engine.transfer_started();
            let reporter = ReceiveReporter::new(job_id, callbacks.clone());
            let result = entry.found.receive(
                &engine.records,
                &unlocked,
                &dest,
                &reporter,
                &cancel,
                allow_nearby,
            );
            // Only an empty folder goes: a download that can be resumed keeps its partial file.
            let _ = fs::remove_dir(&job_dir);
            engine.receiving.lock().expect("receiving").remove(&job_dir);
            engine.jobs.lock().expect("jobs").remove(&job_id);
            engine.transfer_finished();
            let via_nearby = *reporter.via_nearby.lock().expect("nearby");
            match result {
                Ok(()) => callbacks.on_done(
                    job_id,
                    dest.to_string_lossy().into_owned(),
                    display_name,
                    mime_type,
                    via_nearby,
                ),
                Err(error) => {
                    entry.unlocked = Some(unlocked);
                    engine.found.lock().expect("found").insert(found_id, entry);
                    callbacks.on_failed(job_id, ProblemInfo::from_anyhow(error));
                }
            }
        });
        Ok(job_id)
    }

    pub fn start_nearby_find(
        self: &Arc<Self>,
        code: String,
        staging_dir: String,
        callbacks: Arc<dyn NearbyFindCallbacks>,
    ) -> Result<u64, MobileError> {
        let parsed =
            nearby::Code::parse(&code).map_err(|e| MobileError::from_anyhow(anyhow!("{e}")))?;
        let key = parsed
            .key()
            .map_err(|e| MobileError::from_anyhow(anyhow!("{e}")))?;
        let party = nearby::Party::receiver(key, None);
        let search_id = self.alloc_id();
        let cancel = Cancel::new();
        let (tx, rx) = std::sync::mpsc::channel::<bool>();
        let pending = Arc::new(NearbyPending {
            decision_tx: Mutex::new(Some(tx)),
            cancel: cancel.clone(),
        });
        self.nearby_pending
            .lock()
            .expect("nearby pending")
            .insert(search_id, pending);
        self.jobs
            .lock()
            .expect("jobs")
            .insert(search_id, cancel.clone());

        let engine = self.clone();
        thread::spawn(move || {
            engine.transfer_started();
            let job_dir = PathBuf::from(&staging_dir).join(format!("nearby-{search_id}"));
            let outcome = (|| -> Result<Option<(PathBuf, String, String)>> {
                let incoming = nearby::find_or_explain(&party, NEARBY_FIND_TIMEOUT, &cancel)?;
                let offer = incoming.offer().clone();
                let file_name = incoming.file_name();
                let mime = if offer.archive {
                    "application/zip".to_owned()
                } else {
                    "application/octet-stream".to_owned()
                };
                callbacks.on_offer(
                    search_id,
                    offer.name,
                    offer.size,
                    offer.archive,
                    offer.files,
                );
                let accepted = rx.recv().unwrap_or(false);
                if !accepted || cancel.is_cancelled() {
                    incoming.decline();
                    return Ok(None);
                }
                fs::create_dir_all(&job_dir)?;
                let dest = free_path(&job_dir, &file_name)?;
                let reporter = NearbyDownloadReporter {
                    search_id,
                    callbacks: callbacks.clone(),
                    total: Mutex::new(offer.size),
                    last: Mutex::new(None),
                };
                if let Err(err) = incoming.save(&dest, &reporter, &cancel) {
                    let _ = fs::remove_dir_all(&job_dir);
                    return Err(err);
                }
                Ok(Some((dest, file_name, mime)))
            })();
            engine
                .nearby_pending
                .lock()
                .expect("pending")
                .remove(&search_id);
            engine.jobs.lock().expect("jobs").remove(&search_id);
            engine.transfer_finished();
            match outcome {
                Ok(Some((path, name, mime))) => {
                    callbacks.on_done(search_id, path.to_string_lossy().into_owned(), name, mime)
                }
                Ok(None) => {
                    let _ = fs::remove_dir_all(&job_dir);
                }
                Err(error) => {
                    let _ = fs::remove_dir_all(&job_dir);
                    callbacks.on_failed(search_id, ProblemInfo::from_anyhow(error));
                }
            }
        });
        Ok(search_id)
    }

    pub fn accept_nearby_offer(&self, search_id: u64) -> Result<(), MobileError> {
        let pending = self
            .nearby_pending
            .lock()
            .expect("pending")
            .get(&search_id)
            .cloned()
            .ok_or_else(|| MobileError::simple("That nearby transfer is no longer waiting."))?;
        if let Some(tx) = pending.decision_tx.lock().expect("tx").take() {
            let _ = tx.send(true);
        }
        Ok(())
    }

    pub fn decline_nearby_offer(&self, search_id: u64) {
        if let Some(pending) = self
            .nearby_pending
            .lock()
            .expect("pending")
            .remove(&search_id)
        {
            pending.cancel.cancel();
            if let Some(tx) = pending.decision_tx.lock().expect("tx").take() {
                let _ = tx.send(false);
            }
        }
    }

    /// Without `check` it is only what this phone knows, at once and offline. With it, every link
    /// is looked up on the server first.
    pub fn links_list(&self, check: bool) -> Result<LinkListInfo, MobileError> {
        if check {
            links::drain_pending_closes(&self.records);
        }
        let saved = SavedLinks::new(&self.records);
        let _ = saved.forget_ended();
        let mut snap = saved.snapshot(None).map_err(MobileError::from_anyhow)?;
        let records = self.records.records().map_err(MobileError::from_anyhow)?;
        let mut found = if check {
            look_up(&self.records, &records)
        } else {
            HashMap::new()
        };
        let mut rows = Vec::new();
        for (id, record) in records {
            let saved_link = snap.links.remove(&id);
            if record.pending_close {
                rows.push(LinkRowInfo {
                    link: None,
                    id,
                    name: record.name,
                    size: record.size,
                    created: record.created,
                    expires: record.expires,
                    state: "closing".to_owned(),
                    downloads: None,
                    max_downloads: None,
                    exhausted: true,
                    note: Some("Will close automatically once back online.".to_owned()),
                    locked: record.locked,
                });
                continue;
            }
            if record.error.is_some() {
                continue;
            }
            let (state, downloads, max_downloads, exhausted, expires) = match found.remove(&id) {
                None => ("checking".to_owned(), None, None, false, record.expires),
                Some(Ok(None)) => {
                    // Confirmed missing/deleted on server: drop immediately.
                    self.records.remove(&id);
                    let _ = saved.forget(&id);
                    continue;
                }
                Some(Ok(Some(st))) => {
                    if links::ended(&st) {
                        self.records.remove(&id);
                        let _ = saved.forget(&id);
                        continue;
                    }
                    let is_exhausted = links::exhausted(&st);
                    let s = if is_exhausted {
                        "exhausted"
                    } else {
                        match st.status {
                            Some(TransferStatus::Completed) => "active",
                            Some(TransferStatus::Uploading) => "uploading",
                            _ => "unknown",
                        }
                    };
                    (
                        s.to_owned(),
                        Some(st.download_count),
                        Some(u32::from(st.max_downloads)),
                        is_exhausted,
                        st.expires_unix.unwrap_or(record.expires),
                    )
                }
                Some(Err(_)) => ("offline".to_owned(), None, None, false, record.expires),
            };
            rows.push(LinkRowInfo {
                link: saved_link.map(|link| (*link).clone()),
                id,
                name: record.name,
                size: record.size,
                created: record.created,
                expires,
                state,
                downloads,
                max_downloads,
                exhausted,
                note: record.error,
                locked: record.locked,
            });
        }
        for (id, entry) in snap.recovered {
            let downloads = entry
                .max_downloads
                .zip(entry.downloads_remaining)
                .map(|(max, left)| u32::from(max.saturating_sub(left)));
            let exhausted = entry
                .max_downloads
                .zip(entry.downloads_remaining)
                .is_some_and(|(max, left)| max != UNLIMITED_DOWNLOADS && left == 0);
            rows.push(LinkRowInfo {
                id,
                name: if entry.name.is_empty() {
                    "Recovered link".into()
                } else {
                    entry.name
                },
                link: Some((*entry.url).clone()),
                size: entry.size.unwrap_or(0),
                created: entry.created.unwrap_or(0) / 1000,
                expires: entry.expires / 1000,
                state: if entry.token.is_some() {
                    "recovered_managed"
                } else {
                    "recovered"
                }
                .into(),
                downloads,
                max_downloads: entry.max_downloads.map(u32::from),
                exhausted,
                note: None,
                locked: entry.locked,
            });
        }
        let fallback = self.records.0.join("saved-links.key").exists();
        Ok(LinkListInfo {
            rows,
            storage_issue: fallback.then(|| FALLBACK_NOTICE.to_owned()),
        })
    }

    pub fn links_count(&self) -> u32 {
        let now_ts = now();
        self.records
            .records()
            .map(|r| {
                r.into_iter()
                    .filter(|(_, rec)| {
                        !rec.pending_close
                            && rec.error.is_none()
                            && (rec.expires == 0 || rec.expires > now_ts)
                    })
                    .count() as u32
            })
            .unwrap_or(0)
            .saturating_add(
                SavedLinks::new(&self.records)
                    .recovered_count()
                    .unwrap_or(0) as u32,
            )
    }

    pub fn close_link(&self, id: String) -> Result<(), MobileError> {
        {
            let mut local = self.nearby_shares.lock().expect("nearby");
            local.burned.insert(id.clone());
            local
                .shares
                .retain(|_, (link, _)| link.as_deref() != Some(&id));
        }
        if self
            .records
            .load(&id)
            .map_err(MobileError::from_anyhow)?
            .is_none()
        {
            let saved = SavedLinks::new(&self.records);
            let snapshot = saved.snapshot(None).map_err(MobileError::from_anyhow)?;
            if let Some(entry) = snapshot.recovered.get(&id) {
                return backup::remove_recovered(&saved, &self.server_origin, entry)
                    .map_err(MobileError::from_anyhow);
            }
        }
        links::close(&self.records, &id).map_err(MobileError::from_anyhow)
    }

    pub fn export_links_backup(&self, passphrase: String) -> Result<Vec<u8>, MobileError> {
        ensure_passphrase(&passphrase)?;
        let passphrase = Zeroizing::new(passphrase);
        let saved = SavedLinks::new(&self.records);
        let snapshot = saved.snapshot(None).map_err(MobileError::from_anyhow)?;
        let account = self
            .account()
            .ok()
            .flatten()
            .map(|account| account.username);
        backup::export(
            &self.records,
            &self.server_origin,
            account.as_deref(),
            snapshot,
            &passphrase,
        )
        .map_err(MobileError::from_anyhow)
    }

    pub fn import_links_backup(
        &self,
        bytes: Vec<u8>,
        passphrase: String,
    ) -> Result<Vec<RestoreOutcome>, MobileError> {
        ensure_passphrase(&passphrase)?;
        let passphrase = Zeroizing::new(passphrase);
        let saved = SavedLinks::new(&self.records);
        backup::restore(&saved, &bytes, &passphrase, &self.server_origin, || {
            let api = self.api()?;
            self.token(&api)?
                .map(|token| session::profile(&api, &token).map(|account| account.username))
                .transpose()
        })
        .map(|outcomes| {
            outcomes
                .into_iter()
                .map(|outcome| match outcome {
                    backup::Outcome::Restored => RestoreOutcome::Restored,
                    backup::Outcome::Existing => RestoreOutcome::Existing,
                    backup::Outcome::Invalid => RestoreOutcome::Invalid,
                    backup::Outcome::Ended => RestoreOutcome::Ended,
                })
                .collect()
        })
        .map_err(MobileError::from_anyhow)
    }

    pub fn inbox_list(&self) -> Result<InboxSnapshot, MobileError> {
        let api = self.api().map_err(MobileError::from_anyhow)?;
        let token = self.require_token(&api).map_err(MobileError::from_anyhow)?;
        let account_id = inbox::account_id(&api, &token).map_err(MobileError::from_anyhow)?;
        let settings = inbox::get_settings(&api, &token).map_err(MobileError::from_anyhow)?;
        let policy = settings.policy.as_str().to_owned();
        let Some(device) = inbox::InboxDevice::load_for_account(&self.records, &api, &account_id)
            .map_err(MobileError::from_anyhow)?
        else {
            return Ok(InboxSnapshot {
                enrolled: false,
                unread_count: 0,
                policy,
                items: Vec::new(),
            });
        };
        if device.device_id.is_empty() {
            return Ok(InboxSnapshot {
                enrolled: false,
                unread_count: 0,
                policy,
                items: Vec::new(),
            });
        }
        let share = http::share_origin(&api.origin).unwrap_or_default();
        let list = match inbox::list_inbox(&api, &token, &device) {
            Ok(list) => list,
            Err(error) if http::has_status(&error, http::Status::NOT_FOUND) => {
                // Device was revoked on the server or never registered for this account.
                let _ = inbox::InboxDevice::clear_revoked_registration(
                    &self.records,
                    &api,
                    &account_id,
                    &device.device_id,
                );
                return Ok(InboxSnapshot {
                    enrolled: false,
                    unread_count: 0,
                    policy,
                    items: Vec::new(),
                });
            }
            Err(error) => return Err(MobileError::from_anyhow(error)),
        };
        let pins = buraq_client::verify::to_pinned(
            buraq_client::verify::pins(&self.records, &api.origin, &device.account_id)
                .unwrap_or_default(),
        );
        let items = list
            .items
            .iter()
            .map(|item| {
                let (opened, confirmed) = device
                    .decrypt_item_with_sender(item, &share)
                    .unwrap_or((inbox::DecryptedItem::OtherDevice, false));
                let is_self = device.proven_self(item, confirmed, &pins).is_some();
                let sender_handle =
                    if !is_self && (item.is_self || item.sender_account_id == device.account_id) {
                        String::new()
                    } else {
                        item.sender_handle.clone()
                    };
                let (name, size, locked, link) = match opened {
                    inbox::DecryptedItem::Ready { link, name, size } => {
                        (Some(name), Some(size), false, Some((*link).clone()))
                    }
                    inbox::DecryptedItem::Locked { link } => {
                        (None, None, true, Some((*link).clone()))
                    }
                    _ => (None, None, false, None),
                };
                InboxItemInfo {
                    delivery_id: item.delivery_id.clone(),
                    transfer_id: String::from(item.transfer_id),
                    sender_handle,
                    is_self,
                    state: match item.state {
                        DeliveryState::Inbox => "inbox".to_owned(),
                        DeliveryState::Request => "request".to_owned(),
                    },
                    read: item.read_unix.is_some(),
                    created_unix: item.created_unix,
                    expires_unix: Some(item.expires_unix),
                    name,
                    size,
                    archive: false,
                    locked,
                    link,
                    verified_sender: false,
                }
            })
            .collect();
        Ok(InboxSnapshot {
            enrolled: true,
            unread_count: list.unread_count,
            policy,
            items,
        })
    }

    pub fn inbox_enroll_browser(
        self: &Arc<Self>,
        device_label: String,
        callbacks: Arc<dyn BrowserAuthCallbacks>,
    ) -> Result<(), MobileError> {
        let api = self.api().map_err(MobileError::from_anyhow)?;
        let token = self.require_token(&api).map_err(MobileError::from_anyhow)?;
        let cancel = Cancel::new();
        if let Some(prev) = self
            .browser_auth_cancel
            .lock()
            .expect("auth")
            .replace(cancel.clone())
        {
            prev.cancel();
        }
        let engine = self.clone();
        thread::spawn(move || {
            let outcome = inbox::InboxDevice::ensure_registered(
                &api,
                &engine.records,
                &token,
                ClientKind::Android,
                &device_label,
                |request| {
                    let browser = for_mobile_app(&request.browser_url, false);
                    callbacks.on_code(
                        request.code.clone(),
                        browser,
                        request.device_url.clone(),
                        request.expires_in,
                    );
                    Ok(())
                },
                &cancel,
            );
            match outcome {
                Ok(_) => {
                    if let Ok(account) = session::profile(&api, &token) {
                        callbacks.on_signed_in(convert_account(account));
                    }
                }
                Err(error) => callbacks.on_failed(ProblemInfo::from_anyhow(error)),
            }
        });
        Ok(())
    }

    pub fn inbox_check_recipients(
        &self,
        handles: Vec<String>,
    ) -> Result<Vec<RecipientCheckInfo>, MobileError> {
        let api = self.api().map_err(MobileError::from_anyhow)?;
        let token = self.require_token(&api).map_err(MobileError::from_anyhow)?;
        let checks =
            inbox::check_recipients(&api, &token, &handles).map_err(MobileError::from_anyhow)?;
        Ok(checks
            .into_iter()
            .map(|c| RecipientCheckInfo {
                handle: c.handle,
                ok: c.available,
                note: if c.available {
                    None
                } else {
                    Some("Cannot receive inbox deliveries right now.".to_owned())
                },
            })
            .collect())
    }

    pub fn inbox_mark_read(&self, delivery_id: String) -> Result<(), MobileError> {
        let api = self.api().map_err(MobileError::from_anyhow)?;
        let token = self.require_token(&api).map_err(MobileError::from_anyhow)?;
        inbox::mark_read(&api, &token, &delivery_id).map_err(MobileError::from_anyhow)
    }

    pub fn inbox_accept_sender(&self, delivery_id: String) -> Result<(), MobileError> {
        let api = self.api().map_err(MobileError::from_anyhow)?;
        let token = self.require_token(&api).map_err(MobileError::from_anyhow)?;
        inbox::accept_request(&api, &token, &delivery_id).map_err(MobileError::from_anyhow)
    }

    pub fn inbox_block_sender(&self, handle: String) -> Result<(), MobileError> {
        let api = self.api().map_err(MobileError::from_anyhow)?;
        let token = self.require_token(&api).map_err(MobileError::from_anyhow)?;
        inbox::block_handle(&api, &token, &handle).map_err(MobileError::from_anyhow)
    }

    pub fn inbox_dismiss(&self, delivery_id: String) -> Result<(), MobileError> {
        let api = self.api().map_err(MobileError::from_anyhow)?;
        let token = self.require_token(&api).map_err(MobileError::from_anyhow)?;
        inbox::dismiss(&api, &token, &delivery_id).map_err(MobileError::from_anyhow)
    }

    pub fn inbox_set_policy(&self, policy: String) -> Result<(), MobileError> {
        let api = self.api().map_err(MobileError::from_anyhow)?;
        let token = self.require_token(&api).map_err(MobileError::from_anyhow)?;
        let parsed = InboxPolicy::parse(&policy)
            .ok_or_else(|| MobileError::simple("Unknown inbox privacy setting."))?;
        inbox::set_policy(&api, &token, parsed).map_err(MobileError::from_anyhow)
    }

    pub fn inbox_devices(&self) -> Result<Vec<InboxDeviceInfo>, MobileError> {
        let api = self.api().map_err(MobileError::from_anyhow)?;
        let token = self.require_token(&api).map_err(MobileError::from_anyhow)?;
        let account_id = inbox::account_id(&api, &token).map_err(MobileError::from_anyhow)?;
        let here = inbox::InboxDevice::load_for_account(&self.records, &api, &account_id)
            .ok()
            .flatten()
            .map(|d| d.device_id);
        let listed = inbox::list_devices(&api, &token).map_err(MobileError::from_anyhow)?;
        Ok(listed
            .devices
            .into_iter()
            .map(|d| InboxDeviceInfo {
                is_this_device: here.as_deref() == Some(d.device_id.as_str()),
                device_id: d.device_id,
                label: d.label,
                client_kind: d.client_kind.as_str().to_owned(),
                fingerprint: d.fingerprint,
                unacknowledged: d.unacknowledged,
                created_unix: d.created_unix,
                last_seen_unix: d.last_seen_unix,
            })
            .collect())
    }

    pub fn inbox_revoke_device(&self, device_id: String) -> Result<(), MobileError> {
        let api = self.api().map_err(MobileError::from_anyhow)?;
        let token = self.require_token(&api).map_err(MobileError::from_anyhow)?;
        let account_id = inbox::account_id(&api, &token).ok();
        inbox::revoke_device(&api, &token, &device_id).map_err(MobileError::from_anyhow)?;
        if let Some(acct) = account_id {
            let _ = inbox::InboxDevice::clear_revoked_registration(
                &self.records,
                &api,
                &acct,
                &device_id,
            );
        }
        Ok(())
    }

    pub fn generate_qr(&self, text: String) -> Result<QrMatrixInfo, MobileError> {
        let code = QrCode::encode_text(&text, QrCodeEcc::Medium)
            .map_err(|_| MobileError::simple("Text is too long for a QR code."))?;
        let size = code.size() as u32;
        let mut modules = Vec::with_capacity((size * size) as usize);
        for y in 0..code.size() {
            for x in 0..code.size() {
                modules.push(u8::from(code.get_module(x, y)));
            }
        }
        Ok(QrMatrixInfo { size, modules })
    }

    pub fn check_update(&self, current_version: String) -> Result<Option<UpdateInfo>, MobileError> {
        if self.release_key.is_none() {
            return Ok(None);
        }
        let Some(current) = Version::parse(&current_version) else {
            return Ok(None);
        };
        let Some(manifest) =
            release::latest(&self.server_origin, "android").map_err(MobileError::from_anyhow)?
        else {
            return Ok(None);
        };
        let Some(offered) = Version::parse(&manifest.version) else {
            return Ok(None);
        };
        if !offered.newer_than(&current) {
            return Ok(None);
        }
        let Some(asset) = manifest.assets.iter().find(|a| a.platform == "arm64-v8a") else {
            return Ok(None);
        };
        Ok(Some(UpdateInfo {
            version: manifest.version,
            published: manifest.published,
            size: asset.size,
            notes: manifest.notes,
        }))
    }

    pub fn download_verified_update(
        &self,
        dest_path: String,
        on_progress: Arc<dyn UpdateProgressCallback>,
    ) -> Result<String, MobileError> {
        let key = self.release_key.as_deref().ok_or_else(|| {
            MobileError::simple("This build does not include a release signing key.")
        })?;
        let manifest = release::latest(&self.server_origin, "android")
            .map_err(MobileError::from_anyhow)?
            .ok_or_else(|| MobileError::simple("No Android release is published yet."))?;
        let asset = manifest
            .assets
            .iter()
            .find(|a| a.platform == "arm64-v8a")
            .ok_or_else(|| MobileError::simple("No arm64-v8a APK is listed in this release."))?;
        let _ = asset
            .checked_size(MAX_DOWNLOAD)
            .map_err(MobileError::from_anyhow)?;
        let out = Path::new(&dest_path);
        if let Some(parent) = out.parent() {
            fs::create_dir_all(parent).map_err(|e| MobileError::from_anyhow(e.into()))?;
        }
        let mut file = fs::File::create(out).map_err(|e| MobileError::from_anyhow(e.into()))?;
        let progress = UpdateProgressBridge(on_progress, Mutex::new(asset.size));
        let cancel = Cancel::new();
        let wanted = Wanted {
            origin: &self.server_origin,
            app: "android",
            manifest: &manifest,
            asset,
        };
        let result = release::download_verified(&wanted, key, &mut file, &progress, &cancel);
        if let Err(error) = result {
            let _ = fs::remove_file(out);
            return Err(MobileError::from_anyhow(error));
        }
        Ok(dest_path)
    }

    pub fn nearby_setting(&self) -> bool {
        self.nearby_enabled()
    }

    pub fn set_nearby_setting(&self, enabled: bool) -> Result<(), MobileError> {
        let marker = self.records.0.join(NEARBY_OFF_MARKER);
        if enabled {
            if marker.exists() {
                fs::remove_file(marker).map_err(|e| MobileError::from_anyhow(e.into()))?;
            }
        } else {
            fs::write(marker, b"off\n").map_err(|e| MobileError::from_anyhow(e.into()))?;
        }
        Ok(())
    }

    pub fn last_upload_speed(&self) -> Option<u64> {
        send::last_upload_speed(&self.records)
    }

    pub fn support_info(&self) -> Result<SupportInfo, MobileError> {
        let api = self.api().map_err(MobileError::from_anyhow)?;
        let resp = http::send(api.http.get(format!("{}/v1/support", api.origin)), false);
        match resp {
            Ok(r) => {
                let v: serde_json::Value = http::json(r).map_err(MobileError::from_anyhow)?;
                Ok(SupportInfo {
                    url: v["url"].as_str().map(str::to_owned),
                    monero: v["monero"].as_str().map(str::to_owned),
                    bitcoin: v["bitcoin"].as_str().map(str::to_owned),
                })
            }
            Err(_) => {
                // Backward-compatible fallback if server does not expose /v1/support yet.
                let plans = self.plans().ok().flatten();
                Ok(SupportInfo {
                    url: plans.and_then(|p| p.support_url),
                    monero: None,
                    bitcoin: None,
                })
            }
        }
    }

    pub fn billing_status(&self) -> Result<BillingStatusInfo, MobileError> {
        let api = self.api().map_err(MobileError::from_anyhow)?;
        if let Some(token) = self.token(&api).map_err(MobileError::from_anyhow)? {
            let reply = http::send(
                api.http
                    .get(format!("{}/v1/billing", api.origin))
                    .bearer_auth(token.as_str()),
                false,
            )
            .map_err(MobileError::from_anyhow)?;
            let v: serde_json::Value = http::json(reply).map_err(MobileError::from_anyhow)?;
            return Ok(parse_billing_status(&v));
        }
        // Guest: fetch public Paddle config so plan prices and gift availability work seamlessly.
        let reply = http::send(
            api.http.get(format!("{}/v1/billing/config", api.origin)),
            false,
        );
        match reply {
            Ok(r) => {
                let v: serde_json::Value = http::json(r).map_err(MobileError::from_anyhow)?;
                Ok(BillingStatusInfo {
                    enabled: true,
                    gifts_enabled: v["gifts_enabled"].as_bool().unwrap_or(false),
                    environment: v["environment"].as_str().map(str::to_owned),
                    client_token: v["client_token"].as_str().map(str::to_owned),
                    can_manage: false,
                    payment_pending: false,
                    checkout: None,
                })
            }
            Err(_) => Ok(BillingStatusInfo {
                enabled: false,
                gifts_enabled: false,
                environment: None,
                client_token: None,
                can_manage: false,
                payment_pending: false,
                checkout: None,
            }),
        }
    }

    pub fn billing_start_checkout(&self, period: String) -> Result<Option<String>, MobileError> {
        let api = self.api().map_err(MobileError::from_anyhow)?;
        let token = self.require_token(&api).map_err(MobileError::from_anyhow)?;
        let reply = http::send(
            api.http
                .post(format!("{}/v1/billing/checkout", api.origin))
                .bearer_auth(token.as_str())
                .json(&serde_json::json!({ "period": period })),
            false,
        )
        .map_err(MobileError::from_anyhow)?;
        let v: serde_json::Value = http::json(reply).map_err(MobileError::from_anyhow)?;
        Ok(v["transaction_id"].as_str().map(str::to_owned))
    }

    pub fn billing_refresh(&self) -> Result<BillingStatusInfo, MobileError> {
        let api = self.api().map_err(MobileError::from_anyhow)?;
        let token = self.require_token(&api).map_err(MobileError::from_anyhow)?;
        let reply = http::send(
            api.http
                .post(format!("{}/v1/billing/refresh", api.origin))
                .bearer_auth(token.as_str()),
            false,
        )
        .map_err(MobileError::from_anyhow)?;
        let v: serde_json::Value = http::json(reply).map_err(MobileError::from_anyhow)?;
        Ok(parse_billing_status(&v))
    }

    pub fn billing_portal(&self) -> Result<String, MobileError> {
        let api = self.api().map_err(MobileError::from_anyhow)?;
        let token = self.require_token(&api).map_err(MobileError::from_anyhow)?;
        let reply = http::send(
            api.http
                .post(format!("{}/v1/billing/portal", api.origin))
                .bearer_auth(token.as_str()),
            false,
        )
        .map_err(MobileError::from_anyhow)?;
        let v: serde_json::Value = http::json(reply).map_err(MobileError::from_anyhow)?;
        v["url"]
            .as_str()
            .map(str::to_owned)
            .ok_or_else(|| MobileError::simple("Billing portal is not available right now."))
    }

    pub fn billing_gift_check(
        &self,
        handle: String,
        turnstile_token: Option<String>,
    ) -> Result<GiftCheckInfo, MobileError> {
        let api = self.api().map_err(MobileError::from_anyhow)?;
        let token = self.token(&api).map_err(MobileError::from_anyhow)?;
        let mut req = api
            .http
            .post(format!("{}/v1/billing/gifts/check", api.origin))
            .json(&serde_json::json!({ "handle": handle }));
        if let Some(t) = token.as_deref() {
            req = req.bearer_auth(t);
        }
        if let Some(ts) = turnstile_token.as_deref().filter(|s| !s.is_empty()) {
            req = req.header("cf-turnstile-response", ts);
        }
        let reply = http::send(req, false).map_err(MobileError::from_anyhow)?;
        let v: serde_json::Value = http::json(reply).map_err(MobileError::from_anyhow)?;
        Ok(GiftCheckInfo {
            eligible: v["eligible"].as_bool().unwrap_or(false),
            handle: v["handle"].as_str().map(str::to_owned),
            stacks: v["stacks"].as_bool().unwrap_or(false),
            reason: v["reason"].as_str().map(str::to_owned),
        })
    }

    pub fn billing_gift_start(
        &self,
        handle: String,
        period: String,
        note: String,
        show_sender: bool,
        turnstile_token: Option<String>,
    ) -> Result<GiftStartInfo, MobileError> {
        let api = self.api().map_err(MobileError::from_anyhow)?;
        let token = self.token(&api).map_err(MobileError::from_anyhow)?;
        let mut req = api
            .http
            .post(format!("{}/v1/billing/gifts/checkout", api.origin))
            .json(&serde_json::json!({
                "handle": handle,
                "period": period,
                "note": note,
                "show_sender": show_sender,
            }));
        if let Some(t) = token.as_deref() {
            req = req.bearer_auth(t);
        }
        if let Some(ts) = turnstile_token.as_deref().filter(|s| !s.is_empty()) {
            req = req.header("cf-turnstile-response", ts);
        }
        let reply = http::send(req, false).map_err(MobileError::from_anyhow)?;
        let v: serde_json::Value = http::json(reply).map_err(MobileError::from_anyhow)?;
        Ok(GiftStartInfo {
            transaction_id: v["transaction_id"]
                .as_str()
                .ok_or_else(|| MobileError::simple("Could not start gift checkout."))?
                .to_owned(),
            receipt_token: v["receipt_token"].as_str().unwrap_or_default().to_owned(),
            recipient_handle: v["recipient_handle"].as_str().unwrap_or(&handle).to_owned(),
        })
    }

    pub fn billing_gift_refresh(
        &self,
        transaction_id: String,
        receipt_token: Option<String>,
    ) -> Result<GiftRefreshInfo, MobileError> {
        let api = self.api().map_err(MobileError::from_anyhow)?;
        let token = self.token(&api).map_err(MobileError::from_anyhow)?;
        let mut req = api
            .http
            .post(format!("{}/v1/billing/gifts/refresh", api.origin))
            .json(&serde_json::json!({
                "transaction_id": transaction_id,
                "receipt_token": receipt_token,
            }));
        if let Some(t) = token.as_deref() {
            req = req.bearer_auth(t);
        }
        let reply = http::send(req, false).map_err(MobileError::from_anyhow)?;
        let v: serde_json::Value = http::json(reply).map_err(MobileError::from_anyhow)?;
        let state = v["gift"]["state"]
            .as_str()
            .or_else(|| v["state"].as_str())
            .unwrap_or("checkout")
            .to_owned();
        Ok(GiftRefreshInfo {
            state,
            payment_pending: v["payment_pending"].as_bool().unwrap_or(false),
        })
    }

    pub fn inbox_enroll_native_start(
        &self,
        device_label: String,
    ) -> Result<Option<PasskeyChallengeInfo>, MobileError> {
        let api = self.api().map_err(MobileError::from_anyhow)?;
        let token = self.require_token(&api).map_err(MobileError::from_anyhow)?;
        let challenge = inbox::InboxDevice::begin_native_passkey_enrollment(
            &api,
            &self.records,
            &token,
            ClientKind::Android,
            &device_label,
        )
        .map_err(MobileError::from_anyhow)?;
        Ok(challenge.map(|c| PasskeyChallengeInfo {
            ceremony: c.ceremony,
            request_json: c.request_json,
        }))
    }

    pub fn inbox_enroll_native_finish(
        &self,
        ceremony: String,
        credential_json: String,
    ) -> Result<(), MobileError> {
        let api = self.api().map_err(MobileError::from_anyhow)?;
        let token = self.require_token(&api).map_err(MobileError::from_anyhow)?;
        inbox::InboxDevice::finish_native_passkey_enrollment(
            &api,
            &self.records,
            &token,
            &ceremony,
            &credential_json,
        )
        .map_err(MobileError::from_anyhow)?;
        Ok(())
    }
}

fn parse_billing_status(v: &serde_json::Value) -> BillingStatusInfo {
    let checkout = v.get("checkout").and_then(|c| {
        if c.is_null() {
            return None;
        }
        Some(BillingCheckoutInfo {
            transaction_id: c["transaction_id"].as_str().unwrap_or_default().to_owned(),
            period: c["period"].as_str().unwrap_or("monthly").to_owned(),
            state: c["state"].as_str().unwrap_or("checkout").to_owned(),
            changes_at: c["changes_at"].as_str().map(str::to_owned),
            cancel_at_period_end: c["cancel_at_period_end"].as_bool().unwrap_or(false),
        })
    });
    BillingStatusInfo {
        enabled: v["enabled"].as_bool().unwrap_or(false),
        gifts_enabled: v["gifts_enabled"].as_bool().unwrap_or(false),
        environment: v["environment"].as_str().map(str::to_owned),
        client_token: v["client_token"].as_str().map(str::to_owned),
        can_manage: v["can_manage"].as_bool().unwrap_or(false),
        payment_pending: v["payment_pending"].as_bool().unwrap_or(false),
        checkout,
    }
}

fn ensure_passphrase(passphrase: &str) -> Result<(), MobileError> {
    if passphrase.len() < 4 {
        return Err(MobileError::simple(
            "Choose a passphrase of at least 4 characters.",
        ));
    }
    Ok(())
}

/// Picks the staging folder for a download and marks it as in use. The same link and name get the
/// same folder every time, also after a restart, because a download resumes only at the same path.
/// Another folder is used while one is busy or still holds a finished file, since a finished
/// file's folder is deleted as a whole once it has been exported.
fn claim_receive_dir(
    busy: &mut HashSet<PathBuf>,
    staging: &Path,
    link_id: &str,
    file_name: &str,
) -> Result<PathBuf> {
    fs::create_dir_all(staging)?;
    remove_leftovers(busy, staging);
    for n in 1..1000 {
        let dir = staging.join(match n {
            1 => format!("job-{link_id}"),
            _ => format!("job-{link_id}-{n}"),
        });
        if busy.contains(&dir) || dir.join(file_name).try_exists()? {
            continue;
        }
        fs::create_dir_all(&dir)?;
        busy.insert(dir.clone());
        return Ok(dir);
    }
    Err(anyhow!("too many unfinished copies of this download"))
}

/// Clears what an app that was killed can leave in idle staging folders: half of a nearby
/// download, which cannot resume, and folders whose partial file has expired.
fn remove_leftovers(busy: &HashSet<PathBuf>, staging: &Path) {
    let Ok(dirs) = fs::read_dir(staging) else {
        return;
    };
    for dir in dirs.flatten() {
        let path = dir.path();
        if !dir.file_name().to_string_lossy().starts_with("job-") || busy.contains(&path) {
            continue;
        }
        for file in fs::read_dir(&path).into_iter().flatten().flatten() {
            if file
                .file_name()
                .to_string_lossy()
                .starts_with(".buraq-nearby-")
            {
                let _ = fs::remove_file(file.path());
            }
        }
        let _ = fs::remove_dir(&path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_link_keeps_its_staging_folder_until_the_file_is_there() {
        let tmp = tempfile::tempdir().unwrap();
        let staging = tmp.path().join("staging");
        let mut busy = HashSet::new();
        let first = claim_receive_dir(&mut busy, &staging, "abc", "movie.mp4").unwrap();
        assert_eq!(first, staging.join("job-abc"));

        // Started again while the first one is still stopping.
        let second = claim_receive_dir(&mut busy, &staging, "abc", "movie.mp4").unwrap();
        assert_ne!(first, second);

        // Interrupted, with half a nearby download from a killed app: only the partial stays.
        fs::write(first.join(".buraq-x.part"), b"half").unwrap();
        fs::write(first.join(".buraq-nearby-x"), b"half").unwrap();
        busy.clear();
        let again = claim_receive_dir(&mut busy, &staging, "abc", "movie.mp4").unwrap();
        assert_eq!(again, first);
        assert!(first.join(".buraq-x.part").exists());
        assert!(!first.join(".buraq-nearby-x").exists());
        assert!(!second.exists());

        // Finished and waiting to be exported: the next download goes elsewhere.
        fs::write(first.join("movie.mp4"), b"whole").unwrap();
        busy.clear();
        let next = claim_receive_dir(&mut busy, &staging, "abc", "movie.mp4").unwrap();
        assert_ne!(next, first);
        assert!(first.join("movie.mp4").exists());
    }

    struct DummyPlatform;
    impl PlatformBridge for DummyPlatform {
        fn keystore_get_or_create(
            &self,
            _account: String,
            create: Option<Vec<u8>>,
        ) -> Result<Option<Vec<u8>>, MobileError> {
            Ok(create)
        }
        fn set_awake(&self, _busy: bool) {}
        fn set_multicast_lock(&self, _active: bool) {}
        fn local_ipv4_interfaces(&self) -> Vec<LocalInterface> {
            Vec::new()
        }
    }

    struct VecReader(Mutex<Vec<u8>>);
    impl ByteReader for VecReader {
        fn read_chunk(&self, max_bytes: u32) -> Result<Vec<u8>, MobileError> {
            let mut guard = self.0.lock().unwrap();
            if guard.is_empty() {
                return Ok(Vec::new());
            }
            let take = (max_bytes as usize).min(guard.len());
            let rest = guard.split_off(take);
            let out = std::mem::replace(&mut *guard, rest);
            Ok(out)
        }
        fn close_reader(&self) {}
    }

    #[test]
    fn qr_and_input_classification_work() {
        let tmp = tempfile::tempdir().unwrap();
        let engine = BuraqEngine::new(
            tmp.path().to_string_lossy().into_owned(),
            "https://api.example.com".into(),
            "1.0.0-rc.25".into(),
            None,
            Arc::new(DummyPlatform),
        )
        .unwrap();
        let sample_link = format!(
            "https://s.buraq.fly/t/{}#{}",
            "A".repeat(22),
            "B".repeat(43)
        );
        assert_eq!(engine.classify_input(sample_link.clone()), InputKind::Link);
        let nearby_code = (*nearby::new_code().unwrap().words()).clone();
        assert_eq!(engine.classify_input(nearby_code), InputKind::NearbyCode);
        assert_eq!(engine.classify_input("hello".into()), InputKind::Unknown);

        let qr = engine.generate_qr(sample_link).unwrap();
        assert!(qr.size >= 21);
        assert_eq!(qr.modules.len(), (qr.size * qr.size) as usize);
    }

    #[test]
    fn foreign_reader_streams_cleanly() {
        let data = b"hello world from android content uri".to_vec();
        let mut reader = ForeignRead::new(Arc::new(VecReader(Mutex::new(data.clone()))));
        let mut out = Vec::new();
        reader.read_to_end(&mut out).unwrap();
        assert_eq!(out, data);
    }
}

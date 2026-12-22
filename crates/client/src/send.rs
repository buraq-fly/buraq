// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! Sending: files are read, packed, encrypted and uploaded piece by piece, while the link is
//! already shareable. Nothing here talks to a person; [`Hooks`] and [`Progress`] do that.

use crate::{
    Cancel, Progress,
    http::{self, Api, has_status, json, needs_verification, share_origin},
    payload::Payload,
    saved_links::{self, FALLBACK_NOTICE, SavedLinks},
    state::{Record, StateDir, now},
    upload_checkpoint::{self, SavedUpload, UploadCheckpoint},
};
use anyhow::{Context, Result, anyhow, bail, ensure};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use buraq_crypto_core::{
    FrameCipher, MasterKey, new_passphrase_params, new_transfer_id, prepare_upload,
};
use buraq_protocol::*;
use bytes::Bytes;
use rand_core::{OsRng, RngCore};
use reqwest::StatusCode;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap, VecDeque},
    fs::File,
    io::{self, Seek, Write},
    panic::{self, AssertUnwindSafe},
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
        mpsc,
    },
    thread,
    time::{Duration, Instant},
};
use zeroize::Zeroizing;

const PUT_CACHE_TTL: Duration = Duration::from_secs(25);
const PUT_LOOKAHEAD: usize = 6;
const UPLOAD_CHUNK_BYTES: usize = 256 * 1024;
/// A cautious upload speed, for warning that a link may end before its upload does.
pub const CONSERVATIVE_UPLOAD_BYTES_PER_SEC: u64 = 5 * 1024 * 1024;

/// This computer's last measured upload speed in bytes a second, if one has been recorded.
pub fn last_upload_speed(state: &StateDir) -> Option<u64> {
    std::fs::read_to_string(state.0.join("uplink-bytes-per-second"))
        .ok()
        .and_then(|s| s.parse::<u64>().ok())
        .filter(|&speed| speed > 0)
}

/// The proof header a person check returns. See [`Hooks::verify`].
pub const PROOF_HEADER: &str = "x-buraq-cli-proof";

/// Returned when a resumed upload's source bytes no longer match previously emitted segments.
#[derive(Debug)]
pub struct SourceModified;
impl std::fmt::Display for SourceModified {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(
            "source files changed since this upload began; refusing to resume to protect encryption safety. Restore the exact original files or revoke this link and start a new upload.",
        )
    }
}
impl std::error::Error for SourceModified {}

/// True when `error` refused upload resume because source bytes changed.
pub fn source_modified(error: &anyhow::Error) -> bool {
    error.chain().any(|cause| cause.is::<SourceModified>())
}

/// Returned when the link expired or was closed on the server while uploading.
#[derive(Debug)]
struct UploadEnded(&'static str);
impl std::fmt::Display for UploadEnded {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.0)
    }
}
impl std::error::Error for UploadEnded {}

/// True when the upload stopped because the link expired or was closed on the server.
pub fn upload_ended(error: &anyhow::Error) -> bool {
    error.chain().any(|cause| cause.is::<UploadEnded>())
}

fn ended_error(status: Option<&TransferStatus>) -> Option<anyhow::Error> {
    match status {
        Some(TransferStatus::Expired) => Some(
            http::hinted(
                "this link expired before the upload could finish",
                "Choose a longer expiry time and try again.",
            )
            .context(UploadEnded(
                "this link expired before the upload could finish",
            )),
        ),
        Some(
            TransferStatus::Aborted
            | TransferStatus::Deleted
            | TransferStatus::Tombstoned
            | TransferStatus::Purged,
        ) => Some(anyhow!(UploadEnded(
            "this link was closed before the upload could finish"
        ))),
        _ => None,
    }
}

struct AbortOnDrop(tokio::task::JoinHandle<()>);
impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// How a transfer should behave. Everything left out takes the plan's default.
#[derive(Default)]
pub struct Options {
    pub ttl_minutes: Option<u32>,
    pub max_downloads: Option<u16>,
    /// A passphrase the recipient must type as well as having the link.
    pub passphrase: Option<Zeroizing<Vec<u8>>>,
    /// The account to send as. Without one the transfer is a guest's.
    pub session: Option<Zeroizing<String>>,
    /// A person-check answer the caller already has, for a guest send.
    pub turnstile: Option<Zeroizing<String>>,
    /// Keep the record of a failed send, with the reason, for a sender nobody is watching.
    pub keep_failures: bool,
    pub recipients: Vec<String>,
    pub include_passphrase: bool,
    /// Also seal to devices a verified recipient added after verification.
    pub include_new_devices: bool,
    /// This app will serve the link to receivers on the same network: seal its key in.
    pub nearby: bool,
}

/// What a send needs from whoever started it.
pub trait Hooks: Sync {
    /// The service wants to see a person first. Returns the proof once they have shown it.
    fn verify(&self) -> Result<Zeroizing<String>>;
    /// Optional direct Turnstile verification (used by mobile apps with an isolated WebView sheet).
    /// Returning `None` falls back to [`Hooks::verify`].
    fn verify_turnstile(&self) -> Option<Result<Zeroizing<String>>> {
        None
    }
    /// The link exists and can be shared. The upload starts once this returns.
    fn link(&self, link: &str, sent: &Sent) -> Result<()>;
    /// The link was shared, but its local storage needs the person’s attention.
    fn link_warning(&self, _message: &str) {}
    /// The account's session was refused. Lets the caller say how to sign in again.
    fn signed_out(&self, error: anyhow::Error) -> anyhow::Error {
        error
    }
}

pub fn transfer_options(api: &Api, token: Option<&str>) -> Result<Option<TransferOptions>> {
    let request = api.http.get(format!("{}/v1/transfer-options", api.origin));
    let request = if let Some(token) = token {
        request.bearer_auth(token)
    } else {
        request
    };
    match http::send(request, false) {
        Ok(response) => Ok(Some(json(response)?)),
        Err(error) if has_status(&error, StatusCode::NOT_FOUND) => Ok(None),
        Err(error) => Err(error),
    }
}

/// The plans this server offers. `None` from a server that does not publish them.
pub fn plans(api: &Api) -> Result<Option<buraq_protocol::PlanCatalog>> {
    match http::send(api.http.get(format!("{}/v1/plans", api.origin)), false) {
        Ok(response) => Ok(Some(json(response)?)),
        Err(error) if has_status(&error, StatusCode::NOT_FOUND) => Ok(None),
        Err(error) => Err(error),
    }
}

/// Sends `payload`. Returns once every piece is uploaded and the transfer is complete; the
/// link was handed to [`Hooks::link`] before the first byte left. On explicit cancel or source
/// mutation the transfer is deleted again; on crash or process stop, a durable checkpoint remains
/// so [`resume`] can continue safely without reusing nonces on changed plaintext.
pub fn send(
    api: &Api,
    state: &StateDir,
    payload: &Payload,
    options: &Options,
    hooks: &dyn Hooks,
    progress: Arc<dyn Progress>,
    cancel: &Cancel,
) -> Result<Sent> {
    if !options.recipients.is_empty() {
        let token = options
            .session
            .as_ref()
            .context("Sign in to use direct delivery")?;
        crate::inbox::validate_recipients(api, token, &options.recipients)?;
    }
    ensure!(
        !options.include_passphrase || options.passphrase.is_some(),
        "Automatic unlock needs a transfer passphrase"
    );
    let server =
        transfer_options(api, options.session.as_ref().map(|s| s.as_str())).map_err(|error| {
            if options.session.is_some() {
                hooks.signed_out(error)
            } else {
                error
            }
        })?;
    let ttl_minutes = options
        .ttl_minutes
        .or_else(|| server.as_ref().map(|s| s.default_ttl_minutes));
    let max_downloads = options
        .max_downloads
        .or_else(|| server.as_ref().map(|s| s.default_downloads));
    let pass = options.passphrase.as_ref();
    let id = new_transfer_id(&mut OsRng)?;
    let origin = api.origin.clone();
    let share = thread::spawn(move || share_origin(&origin));
    let master = MasterKey::generate(&mut OsRng)?;
    let params = pass
        .map(|_| new_passphrase_params(&mut OsRng))
        .transpose()?;
    let length = payload.metadata.total_plaintext_size;
    if let Some(server) = &server {
        ensure!(
            length <= server.max_transfer_bytes,
            "payload exceeds this server’s transfer size limit"
        );
        ensure!(
            ttl_minutes
                .is_none_or(|n| (server.min_ttl_minutes..=server.max_ttl_minutes).contains(&n)),
            "expiry must be between {} and {} minutes on this server",
            server.min_ttl_minutes,
            server.max_ttl_minutes
        );
        ensure!(
            max_downloads.is_none_or(|n| (1..=server.max_downloads).contains(&n)),
            "this server allows between 1 and {} downloads per link",
            server.max_downloads
        );
    }
    let history = state.0.join("uplink-bytes-per-second");
    let previous = std::fs::read_to_string(&history)
        .ok()
        .and_then(|s| s.parse::<u64>().ok());
    // Segments grow from small to the chosen size, and that size follows this computer's last
    // measured upload speed, so a receiver following along gets a new piece every few seconds.
    let growth = Growth::Doubling;
    let preferred = segment_mib_for_speed(
        native_segment_mib(length),
        previous.filter(|_| server.is_some()),
    );
    let size = upload_segment_mib_with(
        length,
        preferred,
        false,
        server.as_ref().map_or(MAX_PROTOCOL_SEGMENTS, |s| {
            s.max_segments.min(MAX_PROTOCOL_SEGMENTS)
        }),
        growth,
    )
    .map_err(|_| anyhow!("payload cannot fit in the server’s segment limit"))?;
    let layout = Layout::with_growth(
        payload.metadata.total_plaintext_size,
        size,
        MAX_PROTOCOL_SEGMENTS,
        growth,
    )
    .map_err(|_| anyhow!("invalid transfer layout"))?;
    let nearby_secret = options
        .nearby
        .then(|| buraq_crypto_core::nearby::SenderSecret::generate(&mut OsRng))
        .transpose()?
        .map(Arc::new);
    let mut metadata = payload.metadata.clone();
    if let Some(secret) = &nearby_secret {
        metadata.nearby_sender = Some(URL_SAFE_NO_PAD.encode(secret.public()));
        // As when the payload was read: the manifest is the part that can give way.
        if metadata.manifest.is_some()
            && serde_json::to_vec(&metadata)
                .is_ok_and(|b| b.len() > buraq_protocol::MAX_ENCRYPTED_METADATA_BYTES - 40)
        {
            metadata.manifest = None;
        }
    }
    let upload = prepare_upload(
        &master,
        id,
        &metadata,
        params.as_ref().zip(pass),
        size,
        growth,
        &mut OsRng,
    )?;
    let inbox_root = Zeroizing::new(*upload.root_key());
    let stream_key = Zeroizing::new(*upload.stream_key());
    let nearby_key = upload.nearby_key();
    let mut retry = Zeroizing::new([0; 32]);
    OsRng
        .try_fill_bytes(retry.as_mut())
        .map_err(|_| anyhow!("randomness unavailable"))?;
    let body = CreateTransfer {
        transfer_id: id,
        envelope: upload.envelope,
        access_verifier: upload.access_verifier,
        ttl_minutes,
        max_downloads,
    };
    let retry = Zeroizing::new(URL_SAFE_NO_PAD.encode(retry.as_slice()));
    let request = || {
        api.http
            .post(api.root())
            .header("idempotency-key", retry.as_str())
            .json(&body)
    };
    cancel.check()?;
    let response = if let Some(token) = &options.session {
        let signed = || request().bearer_auth(token.as_str());
        let first = if let Some(ts) = &options.turnstile {
            http::send_unless(
                cancel,
                signed().header("cf-turnstile-response", ts.as_str()),
                true,
            )
        } else {
            http::send_unless(cancel, signed(), true)
        };
        match first {
            Err(error) if needs_verification(&error) => {
                if let Some(turnstile) = hooks.verify_turnstile() {
                    let ts = turnstile?;
                    http::send_unless(
                        cancel,
                        signed().header("cf-turnstile-response", ts.as_str()),
                        true,
                    )
                } else {
                    let proof = hooks.verify()?;
                    http::send_unless(cancel, signed().header(PROOF_HEADER, proof.as_str()), true)
                }
            }
            other => other,
        }
        .map_err(|error| hooks.signed_out(error))?
    } else if let Some(token) = &options.turnstile {
        http::send_unless(
            cancel,
            request().header("cf-turnstile-response", token.as_str()),
            true,
        )?
    } else {
        match http::send_unless(cancel, request(), true) {
            Err(error)
                if has_status(&error, StatusCode::UNAUTHORIZED) || needs_verification(&error) =>
            {
                if let Some(turnstile) = hooks.verify_turnstile() {
                    let ts = turnstile?;
                    http::send_unless(
                        cancel,
                        request().header("cf-turnstile-response", ts.as_str()),
                        true,
                    )?
                } else {
                    let proof = hooks.verify()?;
                    http::send_unless(cancel, request().header(PROOF_HEADER, proof.as_str()), true)?
                }
            }
            other => other?,
        }
    };
    let created: TransferCreated = json(response)?;
    ensure!(
        created.transfer_id == id,
        "server returned a different transfer ID"
    );
    let name = String::from(id);
    let transfer = api.transfer(&name);
    let mut stored = false;
    let mut record = Record {
        origin: api.origin.clone(),
        manage_token: Zeroizing::default(),
        name: payload.metadata.display_name.clone(),
        size: payload.metadata.total_plaintext_size,
        created: now(),
        expires: created
            .expires_unix
            .unwrap_or_else(|| ttl_minutes.map_or(0, |minutes| now() + u64::from(minutes) * 60)),
        segments: layout.segments().len() as u16,
        locked: pass.is_some(),
        error: None,
        pending_close: false,
    };
    let expires_unix = (record.expires > 0).then_some(record.expires);
    let sent = Sent {
        id: name.clone(),
        name: record.name.clone(),
        size: record.size,
        ttl_minutes,
        max_downloads,
        expires_unix,
        locked: pass.is_some(),
        delivered: Vec::new(),
        nearby: nearby_secret.map(|secret| crate::nearby::LinkSender {
            key: nearby_key,
            secret,
        }),
    };
    let mut checkpoint: Option<UploadCheckpoint> = None;
    let result = (|| {
        record.manage_token = created.manage_token.clone();
        state.store(&name, &record)?;
        stored = true;
        let share = share
            .join()
            .map_err(|_| anyhow!("could not work out the link address"))??;
        let link = Zeroizing::new(format!("{share}/t/{name}#{}", master.fragment().as_str()));
        let saved_links = SavedLinks::new(state);
        match saved_links.remember(&name, &link, Some(&stream_key)) {
            Ok(true) => hooks.link_warning(FALLBACK_NOTICE),
            Ok(false) => {}
            Err(error) => hooks.link_warning(&format!(
                "Could not save the link on this computer: {error}."
            )),
        }
        let cp = UploadCheckpoint::create(
            state,
            SavedUpload {
                version: growth.envelope_version(),
                id: name.clone(),
                origin: api.origin.clone(),
                name: record.name.clone(),
                size: record.size,
                segment_size_mib: size,
                parallel_uploads: created.parallel_uploads,
                locked: pass.is_some(),
                ttl_minutes,
                max_downloads,
                expires: record.expires,
                created: record.created,
                updated: record.created,
                source_paths: payload.source_paths().to_vec(),
                emitted_digests: BTreeMap::new(),
            },
        )?;
        checkpoint = Some(cp);
        // Deliver before the link is shown, so the sender sees who it reached beside it.
        let mut shown = sent.clone();
        if !options.recipients.is_empty() {
            let key = if options.include_passphrase {
                buraq_crypto_core::inbox::InboxKey::Root(inbox_root.clone())
            } else {
                buraq_crypto_core::inbox::InboxKey::Master(MasterKey::from_bytes(
                    *master.as_bytes(),
                ))
            };
            let device = crate::inbox::InboxDevice::load(state, api).ok().flatten();
            match crate::inbox::deliver_transfer(
                api,
                options.session.as_ref().expect("checked session"),
                state,
                id,
                &key,
                &options.recipients,
                device.as_ref(),
                options.include_new_devices,
            ) {
                Ok(reply) => {
                    if let Some(note) = reply.held_back_note() {
                        hooks.link_warning(&note);
                    }
                    shown.delivered = reply.results;
                }
                Err(_) => hooks.link_warning(
                    "Inbox delivery did not finish. The link still works: share it another way, or run buraq deliver.",
                ),
            }
        }
        hooks.link(&link, &shown)?;
        let total: u64 = layout.segments().iter().map(|s| s.ciphertext_len).sum();
        progress.start(total);
        progress.activity("Uploading");
        let mut cache = HashMap::new();

        if let Some(first) = created.first_segment
            && first.segment_index == 0
            && layout
                .segments()
                .first()
                .is_some_and(|s| s.ciphertext_len == first.ciphertext_len)
            && http::safe_url_from(&first.url, &api.origin).is_ok()
        {
            cache.insert(0, (first, Instant::now()));
        }
        let started = Instant::now();
        let cipher = FrameCipher::from_stream_key(&stream_key, id, length);
        run_upload_stream(
            api,
            &name,
            &created.manage_token,
            payload,
            &layout,
            cipher,
            created.parallel_uploads,
            expires_unix,
            cache,
            BTreeSet::new(),
            None,
            checkpoint.as_mut().expect("checkpoint created"),
            progress.clone(),
            cancel,
        )?;
        payload.verify()?;
        if length >= 4 * FRAME_BYTES && started.elapsed().as_secs() >= 1 {
            let measured = (length as f64 / started.elapsed().as_secs_f64()) as u64;
            let estimate = previous.map_or(measured, |old| old.saturating_add(measured) / 2);
            if let Ok(mut temp) = tempfile::NamedTempFile::new_in(&state.0)
                && write!(temp, "{estimate}").is_ok()
            {
                let _ = temp.persist(&history);
            }
        }
        cancel.check()?;
        complete_upload(api, &transfer, &created.manage_token, cancel)?;
        progress.set(total);
        Ok(())
    })();
    match &result {
        Ok(()) => {
            if let Some(cp) = checkpoint.take() {
                cp.finish();
            }
            let _ = SavedLinks::new(state).forget_resume_key(&name);
        }
        Err(error)
            if checkpoint.is_none() || cancel.is_cancelled() || payload.verify().is_err() =>
        {
            if let Some(cp) = checkpoint.take() {
                cp.finish();
            }
            let _ = SavedLinks::new(state).forget_resume_key(&name);
            let deleted =
                crate::links::close_remote(&record.origin, &name, &created.manage_token).is_ok();
            if stored && deleted {
                if options.keep_failures && !crate::cancelled(error) {
                    // Nobody is watching, so the record says what happened.
                    record.manage_token = Zeroizing::default();
                    record.error = Some(format!("{error:#}"));
                    record.pending_close = false;
                    let _ = state.replace(&name, &record);
                    let _ = SavedLinks::new(state).forget(&name);
                } else {
                    state.remove(&name);
                }
            } else if stored {
                // Separate "stop sending" from "remote close confirmed": keep the management
                // record with `pending_close = true` so the transfer can still be closed once
                // connectivity returns, while forgetting the shareable link locally.
                record.pending_close = true;
                let _ = state.replace(&name, &record);
                let _ = SavedLinks::new(state).forget(&name);
            }
        }
        Err(error)
            if upload_ended(error)
                || has_status(error, StatusCode::NOT_FOUND)
                || has_status(error, StatusCode::GONE) =>
        {
            if let Some(cp) = checkpoint.take() {
                cp.finish();
            }
            let _ = SavedLinks::new(state).forget_resume_key(&name);
            if stored && options.keep_failures {
                record.manage_token = Zeroizing::default();
                record.error = Some(format!("{error:#}"));
                let _ = state.replace(&name, &record);
                let _ = SavedLinks::new(state).forget(&name);
            }
        }
        Err(_) => {}
    }
    result.map(|()| sent)
}

/// Resumes an interrupted upload recorded on this computer.
/// Before emitting or encrypting a single byte for any segment, every previously emitted segment
/// is hashed from disk and verified against its persisted SHA-256 digest so changed plaintext can
/// never be encrypted under a previously used frame nonce.
pub fn resume(
    api: &Api,
    state: &StateDir,
    id: &str,
    access: Option<&saved_links::Access>,
    progress: Arc<dyn Progress>,
    cancel: &Cancel,
) -> Result<Sent> {
    let stream_key = SavedLinks::new(state)
        .open_resume_key(id, access)?
        .context("no saved upload resume key was found for this transfer")?;
    resume_with_key(api, state, id, stream_key, progress, cancel)
}

/// Resumes an interrupted upload using a caller-unwrapped stream key and filesystem paths saved
/// in the checkpoint.
pub fn resume_with_key(
    api: &Api,
    state: &StateDir,
    id: &str,
    stream_key: Zeroizing<[u8; 32]>,
    progress: Arc<dyn Progress>,
    cancel: &Cancel,
) -> Result<Sent> {
    resume_with_builder(
        api,
        state,
        id,
        stream_key,
        |saved| {
            Payload::scan(&saved.source_paths)
                .context("could not reopen the original files for this upload")
        },
        progress,
        cancel,
    )
}

/// Resumes an interrupted upload using a caller-supplied [`Payload`] (such as Android
/// `content://` streams reopened from persisted URIs or reselected by the user). Every previously
/// emitted segment digest is verified against the checkpoint before encrypting any new bytes.
pub fn resume_with_payload(
    api: &Api,
    state: &StateDir,
    id: &str,
    stream_key: Zeroizing<[u8; 32]>,
    payload: &Payload,
    progress: Arc<dyn Progress>,
    cancel: &Cancel,
) -> Result<Sent> {
    resume_with_builder(
        api,
        state,
        id,
        stream_key,
        move |_| Ok(payload),
        progress,
        cancel,
    )
}

fn resume_with_builder<P: std::borrow::Borrow<Payload>>(
    api: &Api,
    state: &StateDir,
    id: &str,
    stream_key: Zeroizing<[u8; 32]>,
    build_payload: impl FnOnce(&SavedUpload) -> Result<P>,
    progress: Arc<dyn Progress>,
    cancel: &Cancel,
) -> Result<Sent> {
    let transfer_id =
        TransferId::try_from(id.to_owned()).map_err(|_| anyhow!("invalid link ID"))?;
    let mut checkpoint = UploadCheckpoint::open(state, id)?;
    let saved = checkpoint.data().clone();
    ensure!(
        saved.origin == api.origin,
        "this upload belongs to a different server ({})",
        saved.origin
    );
    let mut record = state
        .load(id)?
        .context("this transfer's management record is no longer on this computer")?;
    ensure!(
        !record.manage_token.is_empty(),
        "this upload was already closed"
    );

    let transfer = api.transfer(id);
    progress.activity("Checking upload status");
    let status: UploadStatus = match http::patient(cancel, || {
        json(http::send(
            api.http
                .get(format!("{transfer}/upload-status"))
                .bearer_auth(record.manage_token.as_str()),
            false,
        )?)
    }) {
        Ok(s) => s,
        Err(e) if has_status(&e, StatusCode::NOT_FOUND) || has_status(&e, StatusCode::GONE) => {
            checkpoint.finish();
            let _ = SavedLinks::new(state).forget_resume_key(id);
            bail!("this upload has expired or was already closed on the server");
        }
        Err(e) => return Err(e),
    };

    let expires_unix = status
        .expires_unix
        .or_else(|| (saved.expires > 0).then_some(saved.expires));
    let sent = Sent {
        id: saved.id.clone(),
        name: saved.name.clone(),
        size: saved.size,
        ttl_minutes: saved.ttl_minutes,
        max_downloads: saved.max_downloads,
        expires_unix,
        locked: saved.locked,
        delivered: Vec::new(),
        nearby: None,
    };

    match status.status {
        Some(TransferStatus::Completed) => {
            let layout = saved.layout()?;
            let total: u64 = layout.segments().iter().map(|s| s.ciphertext_len).sum();
            progress.start(total);
            progress.set(total);
            checkpoint.finish();
            let _ = SavedLinks::new(state).forget_resume_key(id);
            return Ok(sent);
        }
        Some(TransferStatus::Uploading) | None => {}
        ref other => {
            checkpoint.finish();
            let _ = SavedLinks::new(state).forget_resume_key(id);
            return Err(ended_error(other.as_ref())
                .unwrap_or_else(|| anyhow!("this upload is no longer open")));
        }
    }

    let layout = saved.layout()?;
    let committed: BTreeSet<u16> = status.committed_segments.into_iter().collect();
    for &c in &committed {
        ensure!(
            usize::from(c) < layout.segments().len(),
            "server reported an unexpected committed segment"
        );
        if checkpoint.emitted_digest(c)?.is_none() {
            bail!(SourceModified);
        }
    }
    let verify_up_to = checkpoint.max_emitted();
    if let Some(max) = verify_up_to {
        ensure!(
            usize::from(max) < layout.segments().len(),
            "upload checkpoint segment index exceeds transfer layout"
        );
        for seg in 0..=max {
            if checkpoint.emitted_digest(seg)?.is_none() {
                bail!(SourceModified);
            }
        }
    }

    let payload = build_payload(&saved)?;
    let payload: &Payload = payload.borrow();
    if payload.metadata.total_plaintext_size != saved.size
        || payload.metadata.display_name != saved.name
    {
        bail!(SourceModified);
    }

    let total: u64 = layout.segments().iter().map(|s| s.ciphertext_len).sum();
    let already_committed: u64 = committed
        .iter()
        .filter_map(|&idx| {
            layout
                .segments()
                .get(usize::from(idx))
                .map(|s| s.ciphertext_len)
        })
        .sum();
    progress.start(total);
    progress.set(already_committed);
    progress.activity(if verify_up_to.is_some() {
        "Verifying source"
    } else {
        "Resuming"
    });

    let cipher = FrameCipher::from_stream_key(&stream_key, transfer_id, saved.size);
    let result = (|| {
        run_upload_stream(
            api,
            id,
            &record.manage_token,
            payload,
            &layout,
            cipher,
            saved.parallel_uploads,
            expires_unix,
            HashMap::new(),
            committed,
            verify_up_to,
            &mut checkpoint,
            progress.clone(),
            cancel,
        )?;
        payload.verify()?;
        cancel.check()?;
        complete_upload(api, &transfer, &record.manage_token, cancel)?;
        progress.set(total);
        Ok(())
    })();

    match &result {
        Ok(()) => {
            checkpoint.finish();
            let _ = SavedLinks::new(state).forget_resume_key(id);
        }
        Err(_) if cancel.is_cancelled() => {
            checkpoint.finish();
            let _ = SavedLinks::new(state).forget_resume_key(id);
            let deleted =
                crate::links::close_remote(&record.origin, id, &record.manage_token).is_ok();
            if deleted {
                state.remove(id);
            } else {
                record.pending_close = true;
                let _ = state.replace(id, &record);
                let _ = SavedLinks::new(state).forget(id);
            }
        }
        Err(error)
            if upload_ended(error)
                || has_status(error, StatusCode::NOT_FOUND)
                || has_status(error, StatusCode::GONE) =>
        {
            checkpoint.finish();
            let _ = SavedLinks::new(state).forget_resume_key(id);
        }
        Err(_) => {}
    }

    result.map(|()| sent)
}

fn complete_upload(
    api: &Api,
    transfer: &str,
    token: &Zeroizing<String>,
    cancel: &Cancel,
) -> Result<()> {
    match http::patient(cancel, || {
        http::send(
            api.http
                .post(format!("{transfer}/complete"))
                .bearer_auth(token.as_str()),
            false,
        )
    }) {
        Ok(_) => Ok(()),
        Err(error) if has_status(&error, StatusCode::CONFLICT) => {
            if let Ok(resp) = http::send(
                api.http
                    .get(format!("{transfer}/upload-status"))
                    .bearer_auth(token.as_str()),
                false,
            ) && let Ok(status) = json::<UploadStatus>(resp)
                && let Some(ended) = ended_error(status.status.as_ref())
            {
                return Err(ended);
            }
            Err(error)
        }
        Err(error) => Err(error),
    }
}

#[allow(clippy::too_many_arguments)]
fn run_upload_stream(
    api: &Api,
    id: &str,
    token: &Zeroizing<String>,
    payload: &Payload,
    layout: &Layout,
    cipher: FrameCipher,
    parallel_uploads: u8,
    expires_unix: Option<u64>,
    cache: HashMap<u16, (PresignedSegment, Instant)>,
    committed: BTreeSet<u16>,
    verify_up_to: Option<u16>,
    checkpoint: &mut UploadCheckpoint,
    progress: Arc<dyn Progress>,
    cancel: &Cancel,
) -> Result<()> {
    let transfer = api.transfer(id);
    let already_committed: u64 = committed
        .iter()
        .filter_map(|&idx| {
            layout
                .segments()
                .get(usize::from(idx))
                .map(|s| s.ciphertext_len)
        })
        .sum();
    let total_bytes: u64 = layout.segments().iter().map(|s| s.ciphertext_len).sum();
    let stop = Cancel::new();
    let fatal_end: Arc<Mutex<Option<anyhow::Error>>> = Arc::new(Mutex::new(None));
    let _forward_cancel = {
        let user_cancel = cancel.clone();
        let stop = stop.clone();
        AbortOnDrop(api.runtime.spawn(async move {
            user_cancel.forward_to(&stop).await;
        }))
    };

    let (beat, mut beats) = tokio::sync::watch::channel(SenderBeat {
        segment_index: 0,
        segment_bytes: 0,
        state: SenderState::Uploading,
        in_flight_bytes: 0,
        bytes_per_sec: 0,
    });
    let wire_sent = Arc::new(AtomicU64::new(already_committed));
    let accounting = Arc::new(Mutex::new(UploadProgress::new(
        committed.clone(),
        already_committed,
        total_bytes,
    )));
    let beat_url = format!("{transfer}/beat");
    let status_url = format!("{transfer}/upload-status");
    let beat_client = api.transfer_api.clone();
    let credential = token.clone();
    let sent_for_beat = Arc::clone(&wire_sent);
    let stop_for_beat = stop.clone();
    let fatal_for_beat = Arc::clone(&fatal_end);
    let _presence = AbortOnDrop(api.runtime.spawn(async move {
        let mut samples: VecDeque<(Instant, u64)> = VecDeque::new();
        let mut last_sent_beat: Option<Instant> = None;
        let mut last_state = SenderState::Uploading;
        let mut deadline = expires_unix;
        let mut next_expiry_check: Option<Instant> = None;
        let mut tick = tokio::time::interval(Duration::from_secs(1));
        loop {
            tokio::select! {
                biased;
                _ = stop_for_beat.cancelled_async() => break,
                _ = tick.tick() => {}
            }
            if beats.has_changed().is_err() {
                break;
            }
            let at = Instant::now();
            let total_sent = sent_for_beat.load(Ordering::Relaxed);
            if samples.back().is_some_and(|(_, prev)| total_sent < *prev) {
                samples.clear();
            }
            samples.push_back((at, total_sent));
            while samples
                .front()
                .is_some_and(|(t, _)| at.saturating_duration_since(*t) > Duration::from_secs(6))
            {
                samples.pop_front();
            }
            let rate = if let (Some(&(t0, b0)), Some(&(t1, b1))) = (samples.front(), samples.back())
            {
                let dt = t1.saturating_duration_since(t0).as_secs_f64();
                let stalled = samples
                    .iter()
                    .rev()
                    .find(|(_, b)| *b < b1)
                    .is_none_or(|(t, _)| at.saturating_duration_since(*t) > Duration::from_secs(3));
                if dt >= 0.5 && b1 > b0 && !stalled {
                    ((b1 - b0) as f64 / dt).round() as u64
                } else {
                    0
                }
            } else {
                0
            };

            let mut latest = *beats.borrow_and_update();
            latest.bytes_per_sec = rate;
            let state_changed = latest.state != last_state;
            let due = last_sent_beat.is_none_or(|t| t.elapsed() >= Duration::from_secs(4));
            if due || state_changed {
                last_sent_beat = Some(at);
                last_state = latest.state;
                let _ = beat_client
                    .post(&beat_url)
                    .bearer_auth(credential.as_str())
                    .json(&latest)
                    .timeout(Duration::from_secs(4))
                    .send()
                    .await;
            }

            // Once the transfer's expiry passes, verify on the server and stop in-flight PUTs immediately.
            if let Some(exp) = deadline
                && now() >= exp.saturating_add(1)
                && next_expiry_check.is_none_or(|t| at >= t)
            {
                next_expiry_check = Some(at + Duration::from_secs(3));
                if let Ok(resp) = beat_client
                    .get(&status_url)
                    .bearer_auth(credential.as_str())
                    .timeout(Duration::from_secs(5))
                    .send()
                    .await
                    && resp.status().is_success()
                    && let Ok(status) = resp.json::<UploadStatus>().await
                {
                    if let Some(ended) = ended_error(status.status.as_ref()) {
                        let mut slot = fatal_for_beat.lock().expect("fatal lock");
                        if slot.is_none() {
                            *slot = Some(ended);
                        }
                        stop_for_beat.cancel();
                        break;
                    }
                    if let Some(server_exp) = status.expires_unix
                        && server_exp > exp
                    {
                        deadline = Some(server_exp);
                    }
                }
            }
        }
    }));

    let shared = Arc::new(Shared {
        api: api.clone(),
        id: id.to_owned(),
        token: token.clone(),
        specs: layout.segments().to_vec(),
        presigned: Mutex::new(cache),
        presign_fetch: Mutex::new(()),
        wire_sent,
        accounting,
        beat,
        in_flight_progress: Mutex::new(BTreeMap::new()),
        progress,
        cancel: stop.clone(),
        fatal_end: Arc::clone(&fatal_end),
    });
    let first_uncommitted = (0..layout.segments().len() as u16)
        .find(|index| !committed.contains(index))
        .unwrap_or(layout.segments().len() as u16);
    let (done_tx, done_rx) = mpsc::channel();
    let mut stream = SegmentStream {
        cipher,
        specs: layout.segments().to_vec(),
        total_plaintext: payload.metadata.total_plaintext_size,
        committed,
        first_uncommitted,
        checkpoint,
        verify_up_to,
        deferred_verified: Vec::new(),
        seg_idx: 0,
        seg_plain_written: 0,
        seg_hasher: Sha256::new(),
        frame_idx: 0,
        frame_buf: Zeroizing::new(Vec::with_capacity(
            (payload.metadata.total_plaintext_size.min(FRAME_BYTES) + TAG_BYTES) as usize,
        )),
        seg_buf: None,
        shared,
        in_flight: HashMap::new(),
        done_tx,
        done_rx,
        parallel: usize::from(parallel_uploads).clamp(1, PUT_LOOKAHEAD),
        cancel: &stop,
        failed: None,
    };

    let encoded = payload.write_to(&mut stream);
    let encoded = match stream.failed.take() {
        Some(error) => Err(error),
        None => encoded.and_then(|()| stream.finish_encoding()),
    };
    let settled = stream.settle();
    cancel.check()?;
    if let Some(ended) = fatal_end.lock().expect("fatal lock").take() {
        return Err(ended);
    }
    encoded?;
    settled?;
    ensure!(
        stream.seg_idx == layout.segments().len(),
        "incomplete upload"
    );
    Ok(())
}

fn segment_plain_len(spec: &SegmentSpec) -> u64 {
    let frames = spec.frame_range.end - spec.frame_range.start;
    spec.ciphertext_len - frames * TAG_BYTES
}

/// What the sender sees next to the link.
#[derive(serde::Serialize, serde::Deserialize, Clone)]
pub struct Sent {
    pub id: String,
    pub name: String,
    pub size: u64,
    pub ttl_minutes: Option<u32>,
    pub max_downloads: Option<u16>,
    /// Absolute expiry, in seconds since 1970, when known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_unix: Option<u64>,
    pub locked: bool,
    /// Who an inbox delivery reached, when the sender chose recipients.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub delivered: Vec<RecipientDeliveryResult>,
    /// Lets this computer serve the link to receivers on the same network (see
    /// [`crate::nearby`]). Known for a new send, not for a resumed one.
    #[serde(skip)]
    pub nearby: Option<crate::nearby::LinkSender>,
}

/// Tracks acknowledged segments separately from provisional in-flight PUT bytes so retried
/// segments are never counted twice, UI progress never moves backward, and 100% is reserved
/// for server completion.
struct UploadProgress {
    committed: BTreeSet<u16>,
    committed_bytes: u64,
    in_flight: HashMap<u16, u64>,
    total_bytes: u64,
    high_water: u64,
}

impl UploadProgress {
    fn new(committed: BTreeSet<u16>, committed_bytes: u64, total_bytes: u64) -> Self {
        let cap = total_bytes.saturating_sub(1);
        let high_water = if total_bytes == 0 {
            0
        } else {
            committed_bytes.min(cap)
        };
        Self {
            committed,
            committed_bytes,
            in_flight: HashMap::new(),
            total_bytes,
            high_water,
        }
    }

    fn displayed(&mut self) -> u64 {
        if self.total_bytes == 0 {
            return 0;
        }
        let provisional: u64 = self.in_flight.values().copied().sum();
        let raw = self.committed_bytes.saturating_add(provisional);
        let cap = self.total_bytes.saturating_sub(1);
        let shown = raw.min(cap).max(self.high_water);
        self.high_water = shown;
        shown
    }

    fn set_provisional(&mut self, index: u16, bytes: u64, segment_len: u64) -> u64 {
        if !self.committed.contains(&index) {
            self.in_flight.insert(index, bytes.min(segment_len));
        }
        self.displayed()
    }

    fn clear_provisional(&mut self, index: u16) -> u64 {
        self.in_flight.remove(&index);
        self.displayed()
    }

    fn mark_committed(&mut self, index: u16, segment_len: u64) -> u64 {
        self.in_flight.remove(&index);
        if self.committed.insert(index) {
            self.committed_bytes = self.committed_bytes.saturating_add(segment_len);
        }
        self.displayed()
    }
}

/// What every upload thread needs.
struct Shared {
    beat: tokio::sync::watch::Sender<SenderBeat>,
    in_flight_progress: Mutex<BTreeMap<u16, u64>>,
    api: Api,
    id: String,
    token: Zeroizing<String>,
    specs: Vec<SegmentSpec>,
    presigned: Mutex<HashMap<u16, (PresignedSegment, Instant)>>,
    presign_fetch: Mutex<()>,
    wire_sent: Arc<AtomicU64>,
    accounting: Arc<Mutex<UploadProgress>>,
    progress: Arc<dyn Progress>,
    cancel: Cancel,
    fatal_end: Arc<Mutex<Option<anyhow::Error>>>,
}

enum SegmentBuffer {
    Memory(Vec<u8>),
    File(File),
}

impl SegmentBuffer {
    fn for_spec(spec: &SegmentSpec, temp_dir: &std::path::Path) -> Result<Self> {
        if segment_plain_len(spec) <= crate::host::budget().in_memory_segment_max {
            Ok(Self::Memory(Vec::with_capacity(
                spec.ciphertext_len as usize,
            )))
        } else {
            Ok(Self::File(tempfile::tempfile_in(temp_dir)?))
        }
    }

    fn write_all(&mut self, bytes: &[u8]) -> Result<()> {
        match self {
            Self::Memory(buf) => buf.extend_from_slice(bytes),
            Self::File(file) => file.write_all(bytes)?,
        }
        Ok(())
    }

    fn finish(self) -> Result<SegmentPayload> {
        match self {
            Self::Memory(buf) => Ok(SegmentPayload::Memory(Bytes::from(buf))),
            Self::File(mut file) => {
                file.rewind()?;
                Ok(SegmentPayload::File(file))
            }
        }
    }
}

enum SegmentPayload {
    Memory(Bytes),
    File(File),
}

impl SegmentPayload {
    fn clone_for_attempt(&self) -> Result<Self> {
        match self {
            Self::Memory(bytes) => Ok(Self::Memory(bytes.clone())),
            Self::File(file) => {
                let mut dup = file.try_clone()?;
                dup.rewind()?;
                Ok(Self::File(dup))
            }
        }
    }
}

/// Streams plaintext once through SHA-256 and per-frame encryption, enforcing zero nonce reuse on
/// resume and durable pre-network digest recording on fresh segments.
struct SegmentStream<'a> {
    cipher: FrameCipher,
    specs: Vec<SegmentSpec>,
    total_plaintext: u64,
    committed: BTreeSet<u16>,
    first_uncommitted: u16,
    checkpoint: &'a mut UploadCheckpoint,
    verify_up_to: Option<u16>,
    deferred_verified: Vec<(u16, u64, SegmentPayload)>,
    seg_idx: usize,
    seg_plain_written: u64,
    seg_hasher: Sha256,
    frame_idx: u64,
    frame_buf: Zeroizing<Vec<u8>>,
    seg_buf: Option<SegmentBuffer>,
    shared: Arc<Shared>,
    in_flight: HashMap<u16, thread::JoinHandle<()>>,
    done_tx: mpsc::Sender<(u16, Result<()>)>,
    done_rx: mpsc::Receiver<(u16, Result<()>)>,
    parallel: usize,
    cancel: &'a Cancel,
    /// Why [`Write`] refused more bytes. An `io::Error` hides the type of what it wraps, and
    /// callers tell errors apart by type.
    failed: Option<anyhow::Error>,
}

impl SegmentStream<'_> {
    fn feed(&mut self, mut buf: &[u8]) -> Result<()> {
        self.cancel.check()?;
        while !buf.is_empty() {
            let spec = self
                .specs
                .get(self.seg_idx)
                .context("source exceeded expected length")?;
            let seg_plain = segment_plain_len(spec);
            let take = ((seg_plain - self.seg_plain_written) as usize).min(buf.len());
            let piece = &buf[..take];
            buf = &buf[take..];

            self.seg_hasher.update(piece);

            let n = self.seg_idx as u16;
            if !self.committed.contains(&n) {
                let mut rem = piece;
                while !rem.is_empty() {
                    let target = frame_plain_len(self.total_plaintext, self.frame_idx)
                        .context("frame index out of range")?
                        as usize;
                    let copy = (target - self.frame_buf.len()).min(rem.len());
                    self.frame_buf.extend_from_slice(&rem[..copy]);
                    rem = &rem[copy..];
                    if self.frame_buf.len() == target {
                        self.cipher
                            .encrypt_frame_in_place(self.frame_idx, &mut self.frame_buf)?;
                        let target_buf = match self.seg_buf.as_mut() {
                            Some(b) => b,
                            None => self
                                .seg_buf
                                .insert(SegmentBuffer::for_spec(spec, self.checkpoint.dir())?),
                        };
                        target_buf.write_all(&self.frame_buf)?;
                        self.frame_buf.clear();
                        self.frame_idx += 1;
                    }
                }
            }

            self.seg_plain_written += take as u64;
            if self.seg_plain_written == seg_plain {
                self.finish_segment()?;
            }
        }
        Ok(())
    }

    fn finish_encoding(&mut self) -> Result<()> {
        self.cancel.check()?;
        if self.total_plaintext == 0 && self.seg_idx == 0 && self.specs.len() == 1 {
            if !self.committed.contains(&0) {
                let ct = self.cipher.encrypt_frame(0, &[])?;
                let spec = &self.specs[0];
                let target_buf = match self.seg_buf.as_mut() {
                    Some(b) => b,
                    None => self
                        .seg_buf
                        .insert(SegmentBuffer::for_spec(spec, self.checkpoint.dir())?),
                };
                target_buf.write_all(&ct)?;
                self.frame_idx += 1;
            }
            self.finish_segment()?;
        }
        ensure!(
            self.frame_buf.is_empty() && self.seg_idx == self.specs.len(),
            "incomplete upload"
        );
        Ok(())
    }

    fn finish_segment(&mut self) -> Result<()> {
        let n = self.seg_idx as u16;
        let spec = self.specs[self.seg_idx].clone();
        let digest: [u8; 32] = std::mem::take(&mut self.seg_hasher).finalize().into();

        if let Some(max) = self.verify_up_to
            && n <= max
        {
            let expected = self.checkpoint.emitted_digest(n)?.ok_or(SourceModified)?;
            if !upload_checkpoint::digests_equal(&digest, &expected) {
                self.seg_buf.take();
                self.deferred_verified.clear();
                bail!(SourceModified);
            }
            if !self.committed.contains(&n) {
                ensure!(
                    self.frame_idx == spec.frame_range.end && self.frame_buf.is_empty(),
                    "incomplete segment encryption"
                );
                let payload = self
                    .seg_buf
                    .take()
                    .context("missing segment buffer")?
                    .finish()?;
                self.deferred_verified
                    .push((n, spec.ciphertext_len, payload));
            }
            if n == max {
                self.shared.progress.activity("Uploading");
                let ready = std::mem::take(&mut self.deferred_verified);
                for (dn, dlen, dpayload) in ready {
                    self.spawn_upload(dn, dlen, dpayload)?;
                }
            }
        } else {
            ensure!(
                !self.committed.contains(&n),
                "unexpected committed segment without local digest"
            );
            ensure!(
                self.frame_idx == spec.frame_range.end && self.frame_buf.is_empty(),
                "incomplete segment encryption"
            );
            // Persist the plaintext digest BEFORE any ciphertext for this segment can leave the process.
            self.checkpoint.record_emitted(n, digest)?;
            let payload = self
                .seg_buf
                .take()
                .context("missing segment buffer")?
                .finish()?;
            self.shared.progress.activity("Uploading");
            self.spawn_upload(n, spec.ciphertext_len, payload)?;
        }

        self.seg_idx += 1;
        self.seg_plain_written = 0;
        if let Some(next) = self.specs.get(self.seg_idx) {
            self.frame_idx = next.frame_range.start;
        }
        Ok(())
    }

    fn spawn_upload(&mut self, n: u16, len: u64, payload: SegmentPayload) -> Result<()> {
        // Reap any already-completed jobs first so first_uncommitted stays fresh.
        self.drain_finished()?;
        // Completed newer pieces do not advance the storage window over an older gap.
        while self.in_flight.len() >= self.parallel
            || usize::from(n) >= usize::from(self.first_uncommitted) + PUT_LOOKAHEAD
        {
            ensure!(
                !self.in_flight.is_empty(),
                "an earlier upload segment is missing"
            );
            self.settle_one()?;
        }
        let end = (usize::from(self.first_uncommitted) + PUT_LOOKAHEAD).min(self.specs.len());
        let batch: Vec<u16> = (n..end as u16)
            .filter(|index| !self.committed.contains(index))
            .collect();
        let shared = self.shared.clone();
        let done_tx = self.done_tx.clone();
        let handle = thread::spawn(move || {
            // The stream waits for every piece it started, so even a panic must report back.
            let outcome = panic::catch_unwind(AssertUnwindSafe(|| {
                shared.put_and_commit(n, len, payload, &batch)
            }))
            .unwrap_or_else(|_| Err(anyhow!("an upload thread stopped unexpectedly")));
            let _ = done_tx.send((n, outcome));
        });
        self.in_flight.insert(n, handle);
        Ok(())
    }

    fn finish_job(&mut self, index: u16, outcome: Result<()>) -> Result<()> {
        if let Some(handle) = self.in_flight.remove(&index) {
            handle
                .join()
                .map_err(|_| anyhow!("an upload thread stopped unexpectedly"))?;
        }
        outcome?;
        self.committed.insert(index);
        while self.committed.contains(&self.first_uncommitted) {
            self.first_uncommitted += 1;
        }
        Ok(())
    }

    fn drain_finished(&mut self) -> Result<()> {
        while let Ok((index, outcome)) = self.done_rx.try_recv() {
            self.finish_job(index, outcome)?;
        }
        Ok(())
    }

    fn settle_one(&mut self) -> Result<()> {
        if self.in_flight.is_empty() {
            return Ok(());
        }
        let (index, outcome) = self
            .done_rx
            .recv()
            .map_err(|_| anyhow!("an upload thread stopped unexpectedly"))?;
        self.finish_job(index, outcome)
    }

    /// Waits for every upload. The first failure wins, after the rest have stopped.
    fn settle(&mut self) -> Result<()> {
        let mut first = Ok(());
        while !self.in_flight.is_empty() {
            let result = self.settle_one();
            if first.is_ok() {
                first = result;
            }
        }
        first
    }
}

impl Write for SegmentStream<'_> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        match self.feed(buf) {
            Ok(()) => Ok(buf.len()),
            Err(error) => {
                let shown = io::Error::other(format!("{error:#}"));
                self.failed.get_or_insert(error);
                Err(shown)
            }
        }
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl Shared {
    fn record_beat(&self, index: u16, bytes: u64, state: SenderState) {
        let mut active = self.in_flight_progress.lock().expect("beat lock");
        active.insert(index, bytes);
        let in_flight_bytes: u64 = active.values().copied().sum();
        if let Some((&first_idx, &first_bytes)) = active.iter().next() {
            self.beat.send_replace(SenderBeat {
                segment_index: first_idx,
                segment_bytes: first_bytes,
                state,
                in_flight_bytes,
                bytes_per_sec: 0,
            });
        }
    }

    fn clear_beat(&self, index: u16) {
        let mut active = self.in_flight_progress.lock().expect("beat lock");
        active.remove(&index);
        let in_flight_bytes: u64 = active.values().copied().sum();
        if let Some((&first_idx, &first_bytes)) = active.iter().next() {
            self.beat.send_replace(SenderBeat {
                segment_index: first_idx,
                segment_bytes: first_bytes,
                state: SenderState::Uploading,
                in_flight_bytes,
                bytes_per_sec: 0,
            });
        } else {
            self.beat.send_replace(SenderBeat {
                segment_index: 0,
                segment_bytes: 0,
                state: SenderState::Uploading,
                in_flight_bytes: 0,
                bytes_per_sec: 0,
            });
        }
    }

    fn fail_ended(&self, ended: anyhow::Error) -> anyhow::Error {
        let mut slot = self.fatal_end.lock().expect("fatal lock");
        if slot.is_none() {
            let text = if format!("{ended}").contains("expired") {
                "this link expired before the upload could finish"
            } else {
                "this link was closed before the upload could finish"
            };
            *slot = Some(match http::hint(&ended) {
                Some(hint) => http::hinted(text, hint).context(UploadEnded(text)),
                None => anyhow!(UploadEnded(text)),
            });
        }
        drop(slot);
        self.cancel.cancel();
        ended
    }

    fn fetch_status(&self, root: &str) -> Result<UploadStatus> {
        http::patient_with(
            &self.cancel,
            || self.progress.activity("Reconnecting"),
            || {
                json(http::send(
                    self.api
                        .http
                        .get(format!("{root}/upload-status"))
                        .bearer_auth(self.token.as_str()),
                    false,
                )?)
            },
        )
    }

    fn take_cached_presigned(&self, n: u16) -> Option<PresignedSegment> {
        let mut cache = self.presigned.lock().expect("presign cache");
        let cached = cache.remove(&n);
        if let Some((seg, at)) = cached
            && at.elapsed() < PUT_CACHE_TTL
        {
            return Some(seg);
        }
        None
    }

    fn next_presigned(&self, n: u16, batch: &[u16], force_fresh: bool) -> Result<PresignedSegment> {
        if !force_fresh && let Some(seg) = self.take_cached_presigned(n) {
            return Ok(seg);
        }
        if force_fresh {
            return self
                .api
                .presign(&self.id, n, &self.token, false, &self.specs);
        }
        // Serialize batch presign refills so parallel upload threads share one API roundtrip.
        let _guard = self.presign_fetch.lock().expect("presign fetch lock");
        if let Some(seg) = self.take_cached_presigned(n) {
            return Ok(seg);
        }
        let missing: Vec<u16> = {
            let cache = self.presigned.lock().expect("presign cache");
            batch
                .iter()
                .copied()
                .filter(|idx| {
                    *idx == n
                        || cache
                            .get(idx)
                            .is_none_or(|(_, at)| at.elapsed() >= PUT_CACHE_TTL)
                })
                .collect()
        };
        let requested = if missing.is_empty() { vec![n] } else { missing };
        let batch =
            self.api
                .presign_batch(&self.id, &requested, &self.token, false, &self.specs)?;
        let now = Instant::now();
        let mut current = None;
        let mut cache = self.presigned.lock().expect("presign cache");
        for seg in batch {
            if seg.segment_index == n {
                current = Some(seg);
            } else {
                cache.insert(seg.segment_index, (seg, now));
            }
        }
        current.context("missing segment in presign batch")
    }

    fn mark_segment_committed(&self, index: u16, len: u64) {
        let shown = self
            .accounting
            .lock()
            .expect("upload accounting lock")
            .mark_committed(index, len);
        self.progress.set(shown);
    }

    fn clear_segment_provisional(&self, index: u16) {
        let shown = self
            .accounting
            .lock()
            .expect("upload accounting lock")
            .clear_provisional(index);
        self.progress.set(shown);
    }

    fn upload_body(
        self: &Arc<Self>,
        url: &str,
        index: u16,
        len: u64,
        payload: SegmentPayload,
    ) -> Result<bool> {
        use futures_util::{TryStreamExt, stream};
        use tokio_util::io::ReaderStream;
        let started = Instant::now();
        let wire_sent = Arc::clone(&self.wire_sent);
        let accounting = Arc::clone(&self.accounting);
        let progress = self.progress.clone();
        let shared_for_beat = Arc::clone(self);
        let (updated, mut changes) = tokio::sync::watch::channel(0u64);
        self.api.runtime.block_on(async {
            let mut mine = 0u64;
            let mut last_beat = Instant::now() - Duration::from_secs(1);
            let mut on_chunk = move |n: u64| {
                mine += n;
                updated.send_replace(mine);
                wire_sent.fetch_add(n, Ordering::Relaxed);
                let shown = accounting
                    .lock()
                    .expect("upload accounting lock")
                    .set_provisional(index, mine, len);
                progress.set(shown);
                if last_beat.elapsed() >= Duration::from_millis(250) || mine >= len {
                    last_beat = Instant::now();
                    shared_for_beat.record_beat(index, mine, SenderState::Uploading);
                }
            };
            let body = match payload {
                SegmentPayload::Memory(bytes) => {
                    let s = stream::unfold((bytes, 0usize), |(buf, offset)| async move {
                        if offset >= buf.len() {
                            return None;
                        }
                        let end = (offset + UPLOAD_CHUNK_BYTES).min(buf.len());
                        let slice = buf.slice(offset..end);
                        Some((Ok::<Bytes, io::Error>(slice), (buf, end)))
                    })
                    .inspect_ok(move |chunk| on_chunk(chunk.len() as u64));
                    reqwest::Body::wrap_stream(s)
                }
                SegmentPayload::File(file) => {
                    let s = ReaderStream::with_capacity(
                        tokio::fs::File::from_std(file),
                        UPLOAD_CHUNK_BYTES,
                    )
                    .inspect_ok(move |chunk| on_chunk(chunk.len() as u64));
                    reqwest::Body::wrap_stream(s)
                }
            };
            let request = self
                .api
                .storage_upload
                .put(url)
                .header(reqwest::header::CONTENT_LENGTH, len)
                .body(body)
                .send();
            tokio::pin!(request);
            let mut last = started;
            let mut gap = 6.25;
            let mut body_open = true;
            let mut health = tokio::time::interval(Duration::from_millis(250));
            let outcome = loop {
                tokio::select! {
                    biased;
                    _ = self.cancel.cancelled_async() => break None,
                    result = &mut request => break result.ok().map(|r| r.status()),
                    event = changes.changed(), if body_open => {
                        body_open = event.is_ok();
                        let now = Instant::now();
                        gap = 0.75 * gap + 0.25 * (now - last).as_secs_f64();
                        last = now;
                    }
                    _ = health.tick() => {
                        // Once all bytes are handed to the socket buffer, allow enough time for
                        // the kernel TCP buffer to drain on slow uplinks and for storage's 200 OK.
                        // `gap` is then how long the connection takes to send one chunk, and the
                        // buffer can hold several MiB (16 chunks with Linux's usual 4 MiB), so a
                        // slow connection gets time in proportion instead of a fixed limit.
                        let limit = if body_open {
                            (4.0 * gap).clamp(15.0, 30.0)
                        } else {
                            (24.0 * gap).clamp(45.0, 300.0)
                        };
                        if self.cancel.is_cancelled() || last.elapsed().as_secs_f64() >= limit {
                            break None;
                        }
                    }
                }
            };
            if outcome.is_some_and(|status| status.is_success()) {
                return Ok(true);
            }
            self.clear_segment_provisional(index);
            if let Some(status) = outcome
                && status.is_client_error()
                && !matches!(status.as_u16(), 403 | 408 | 429)
            {
                bail!("storage refused this upload (HTTP {})", status.as_u16());
            }
            Ok(false)
        })
    }

    fn put_and_commit(
        self: &Arc<Self>,
        n: u16,
        len: u64,
        payload: SegmentPayload,
        batch: &[u16],
    ) -> Result<()> {
        let root = self.api.transfer(&self.id);
        for attempt in 0u64.. {
            self.cancel.check()?;
            if attempt > 0 {
                self.clear_segment_provisional(n);
                self.progress.activity("Reconnecting");
                self.record_beat(n, 0, SenderState::Retrying);
                let status = self.fetch_status(&root)?;
                if let Some(ended) = ended_error(status.status.as_ref()) {
                    self.clear_beat(n);
                    return Err(self.fail_ended(ended));
                }
                if status.committed_segments.contains(&n) {
                    self.mark_segment_committed(n, len);
                    self.clear_beat(n);
                    self.progress.activity("Uploading");
                    return Ok(());
                }
                self.cancel.wait(attempt.min(30))?;
            }
            let seg = match http::patient_with(
                &self.cancel,
                || self.progress.activity("Reconnecting"),
                || self.next_presigned(n, batch, attempt > 0),
            ) {
                Ok(seg) => seg,
                Err(e) if has_status(&e, StatusCode::CONFLICT) => {
                    let status = self.fetch_status(&root)?;
                    if let Some(ended) = ended_error(status.status.as_ref()) {
                        self.clear_beat(n);
                        return Err(self.fail_ended(ended));
                    }
                    if status.committed_segments.contains(&n) {
                        self.mark_segment_committed(n, len);
                        self.clear_beat(n);
                        return Ok(());
                    }
                    return Err(e);
                }
                Err(e) => return Err(e),
            };
            let body = payload.clone_for_attempt()?;
            self.progress.activity("Uploading");
            let ok = self.upload_body(&seg.url, n, len, body)?;
            if !ok {
                self.cancel.check()?;
                continue;
            }
            let commit = http::patient_with(
                &self.cancel,
                || self.progress.activity("Reconnecting"),
                || {
                    http::send(
                        self.api
                            .http
                            .post(format!("{root}/segments/{n}/commit"))
                            .bearer_auth(self.token.as_str()),
                        false,
                    )
                },
            );
            match commit {
                Err(e) if has_status(&e, StatusCode::CONFLICT) => {
                    let status = self.fetch_status(&root)?;
                    if let Some(ended) = ended_error(status.status.as_ref()) {
                        self.clear_beat(n);
                        return Err(self.fail_ended(ended));
                    }
                    if status.committed_segments.contains(&n) {
                        self.mark_segment_committed(n, len);
                        self.clear_beat(n);
                        return Ok(());
                    }
                    self.clear_segment_provisional(n);
                    continue;
                }
                Ok(_) => {
                    self.mark_segment_committed(n, len);
                    self.clear_beat(n);
                    return Ok(());
                }
                Err(e) => {
                    self.clear_segment_provisional(n);
                    self.clear_beat(n);
                    return Err(e);
                }
            }
        }
        bail!("the upload kept being interrupted")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Breaks an upload thread from inside, on its first retry.
    struct PanicsOffline;
    impl Progress for PanicsOffline {
        fn set(&self, _done: u64) {}
        fn activity(&self, label: &'static str) {
            assert_ne!(label, "Reconnecting", "deliberate");
        }
    }

    /// Uploads 100 bytes to a server that is not there.
    fn upload(sent_before: Option<[u8; 32]>, progress: Arc<dyn Progress>) -> Result<()> {
        let dir = tempfile::tempdir().unwrap();
        let state = StateDir::open_at(dir.path().join("state")).unwrap();
        let source = dir.path().join("a.bin");
        std::fs::write(&source, [7u8; 100]).unwrap();
        let payload = Payload::scan(std::slice::from_ref(&source)).unwrap();
        let id = new_transfer_id(&mut OsRng).unwrap();
        let name = String::from(id);
        let mib = SEGMENT_SIZES_MIB[0];
        let layout = Layout::with_growth(100, mib, MAX_PROTOCOL_SEGMENTS, Growth::Even).unwrap();
        let api = Api::new("http://localhost:9".into()).unwrap();
        let mut checkpoint = UploadCheckpoint::create(
            &state,
            SavedUpload {
                version: ENVELOPE_EVEN,
                id: name.clone(),
                origin: api.origin.clone(),
                name: "a.bin".into(),
                size: 100,
                segment_size_mib: mib,
                parallel_uploads: 1,
                locked: false,
                ttl_minutes: None,
                max_downloads: None,
                expires: 0,
                created: 0,
                updated: 0,
                source_paths: Vec::new(),
                emitted_digests: BTreeMap::new(),
            },
        )
        .unwrap();
        if let Some(digest) = sent_before {
            checkpoint.record_emitted(0, digest).unwrap();
        }
        run_upload_stream(
            &api,
            &name,
            &Zeroizing::new("token".into()),
            &payload,
            &layout,
            FrameCipher::from_stream_key(&[9; 32], id, 100),
            1,
            None,
            HashMap::new(),
            BTreeSet::new(),
            sent_before.map(|_| 0),
            &mut checkpoint,
            progress,
            &Cancel::new(),
        )
    }

    #[test]
    fn a_changed_source_is_still_recognised_after_passing_through_the_writer() {
        let error = upload(Some([1; 32]), Arc::new(crate::Quiet)).unwrap_err();
        assert!(source_modified(&error), "{error:#}");
    }

    #[test]
    fn an_upload_thread_that_panics_ends_the_upload() {
        let (tx, rx) = mpsc::channel();
        thread::spawn(move || tx.send(upload(None, Arc::new(PanicsOffline))));
        let result = rx.recv_timeout(Duration::from_secs(60));
        let error = result.expect("the upload never ended").unwrap_err();
        assert!(
            error.to_string().contains("stopped unexpectedly"),
            "{error:#}"
        );
    }
}

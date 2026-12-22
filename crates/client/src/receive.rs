// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! Receiving, in the steps a person goes through: read the link, look it up, unlock it, then
//! save it where they choose. Pieces are fetched in parallel, decrypted across CPU cores as
//! they arrive, verified into a private partial file beside the destination, and published
//! atomically once every frame and the transfer's completion are confirmed.

use crate::{
    Cancel, Progress,
    checkpoint::{Checkpoint, write_frame_at},
    events::{Monitor, fetch_info, is_active},
    http::{self, Api, LINK_NOT_FOUND, hinted, json, send},
    range_reader::{Interrupted, RangeReader},
};
use anyhow::{Context, Result, anyhow, bail, ensure};
use buraq_crypto_core::{MasterKey, OpenedTransfer, open_transfer};
use buraq_protocol::*;
use reqwest::{StatusCode, Url};
use std::{
    collections::{BTreeSet, HashMap, VecDeque},
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};
use zeroize::Zeroizing;

const NEWER_FORMAT: &str = "this link was made by a newer version of Buraq";
const WHOLE: &str = "Copy the whole link, including the part after #.";
const MIN_CHUNK_FRAMES: u64 = 4;
const MAX_CHUNK_FRAMES: u64 = 16;
const GET_BATCH_MAX: usize = 8;
/// How long a receiver looks for the sender on its network. A sender there answers in
/// milliseconds; this is what a receiver whose sender is elsewhere waits in addition.
const NEARBY_LOOK: std::time::Duration = std::time::Duration::from_millis(800);

/// A receiving link, read but not yet looked up.
pub struct Link {
    api_origin: String,
    name: String,
    id: TransferId,
    key: buraq_crypto_core::inbox::InboxKey,
    fragment: Zeroizing<String>,
}

impl Link {
    /// Reads a link someone shared. Nothing goes over the network yet, and the key after `#`
    /// never does.
    pub fn parse(text: &str) -> Result<Self> {
        let text = text.trim();
        let mut url =
            http::safe_url(text).map_err(|_| hinted("that is not a Buraq link", WHOLE))?;
        let fragment = url
            .fragment()
            .ok_or_else(|| hinted("this link is missing its key", WHOLE))?
            .to_owned();
        let key = if fragment.starts_with("r.") {
            buraq_crypto_core::inbox::InboxKey::Root(
                buraq_crypto_core::inbox::parse_root_key_fragment(&fragment)
                    .map_err(|_| hinted("this link’s key is incomplete", WHOLE))?,
            )
        } else {
            buraq_crypto_core::inbox::InboxKey::Master(
                MasterKey::from_fragment(&fragment)
                    .map_err(|_| hinted("this link’s key is incomplete", WHOLE))?,
            )
        };
        url.set_fragment(None);
        let name = url
            .path()
            .strip_prefix("/t/")
            .map(|name| name.trim_end_matches('/'))
            .ok_or_else(|| hinted("that is not a Buraq link", WHOLE))?
            .to_owned();
        let id = TransferId::try_from(name.clone())
            .map_err(|_| hinted("this link is incomplete", WHOLE))?;
        ensure!(url.query().is_none(), "unexpected share link query");
        Ok(Self {
            api_origin: url.origin().ascii_serialization(),
            name,
            id,
            key,
            fragment: Zeroizing::new(fragment),
        })
    }

    /// Checks which stored transfer and receiving service the parsed link belongs to.
    pub fn matches(&self, id: &str, share_origin: &str) -> bool {
        self.name == id && self.api_origin == share_origin
    }

    /// Looks the transfer up. A link that has ended, for whatever reason, is simply not found.
    pub fn find(self) -> Result<Found> {
        let api = Api::new(http::api_origin(&self.api_origin)?)?;
        let root = api.transfer(&self.name);
        let info = fetch_info(&api, &root).map_err(not_found)?;
        ensure!(is_active(&info.status), LINK_NOT_FOUND);
        // A form from a later version: say so now, before any passphrase is asked for.
        ensure!(
            Growth::of_envelope(info.envelope.protocol_version).is_some(),
            hinted(NEWER_FORMAT, "Update Buraq, then open the link again.")
        );
        Ok(Found {
            link: self,
            api,
            root,
            info,
        })
    }
}

/// A transfer that exists. Nothing is spent until [`Found::receive`].
pub struct Found {
    link: Link,
    api: Api,
    root: String,
    info: TransferInfo,
}

impl Found {
    /// The transfer's ID, which is also safe as part of a file name.
    pub fn id(&self) -> &str {
        &self.link.name
    }
    /// The sender added a passphrase, so [`Found::unlock`] needs it.
    pub fn locked(&self) -> bool {
        self.info.envelope.passphrase_params.is_some()
            && matches!(self.link.key, buraq_crypto_core::inbox::InboxKey::Master(_))
    }
    /// The sender is still uploading; receiving follows along as pieces arrive.
    pub fn live(&self) -> bool {
        matches!(self.info.status, TransferStatus::Uploading)
    }
    /// Opens the sealed details: the name, size and kind. Fails without spending a download
    /// when the passphrase or key does not fit.
    pub fn unlock(&self, passphrase: Option<&[u8]>) -> Result<Unlocked> {
        let opened = match &self.link.key {
            buraq_crypto_core::inbox::InboxKey::Root(root) => {
                buraq_crypto_core::open_transfer_with_root_key(
                    root,
                    self.link.id,
                    &self.info.envelope,
                )
                .map_err(|_| hinted("this link’s key does not open the file", WHOLE))?
            }
            buraq_crypto_core::inbox::InboxKey::Master(master) => {
                if self.locked() && passphrase.is_none() {
                    bail!(WrongPassphrase);
                }
                open_transfer(
                    master,
                    self.link.id,
                    &self.info.envelope,
                    passphrase.map(|p| Zeroizing::new(p.to_vec())).as_ref(),
                )
                .map_err(|_| {
                    if self.locked() {
                        anyhow!(WrongPassphrase)
                    } else {
                        hinted("this link’s key does not open the file", WHOLE)
                    }
                })?
            }
        };
        let name = sanitize_filename(&opened.metadata.display_name);
        Ok(Unlocked { opened, name })
    }
    /// The address the link was opened from, for showing.
    pub fn host(&self) -> &str {
        self.api.host()
    }

    /// Submits an abuse report for this live link. Key and passphrase are sent only when the
    /// reporter explicitly chooses to include them.
    pub fn report(
        &self,
        reason: &str,
        note: &str,
        include_key: bool,
        passphrase: Option<&str>,
    ) -> Result<()> {
        let mut body = serde_json::json!({
            "reason": reason,
            "note": note,
        });
        if include_key {
            body["key"] = serde_json::Value::String((*self.link.fragment).clone());
            if let Some(p) = passphrase.filter(|s| !s.is_empty()) {
                body["passphrase"] = serde_json::Value::String(p.to_owned());
            }
        }
        send(
            self.api
                .http
                .post(format!("{}/report", self.root))
                .json(&body),
            false,
        )
        .context("could not send report")?;
        Ok(())
    }

    /// Downloads into `path`, which must not exist yet. Spends one of the link's downloads.
    ///
    /// With `nearby`, it first looks for the sender's computer on the same network for under a
    /// second, and when it is there, takes the file straight from it instead (see
    /// [`crate::nearby`]). Anything that goes wrong there falls back to the server.
    pub fn receive(
        &self,
        state: &crate::state::StateDir,
        unlocked: &Unlocked,
        path: &Path,
        progress: &dyn Progress,
        cancel: &Cancel,
        nearby: bool,
    ) -> Result<()> {
        let opened = &unlocked.opened;
        let size = opened.metadata.total_plaintext_size;
        let total_frames = frame_count(size);
        let layout = Layout::for_envelope(&self.info.envelope)
            .map_err(|_| anyhow!("invalid segment layout"))?;
        ensure!(
            layout.total_encrypted_size() == size + frame_count(size) * TAG_BYTES,
            "invalid segment layout"
        );
        ensure!(
            !path.try_exists()?,
            hinted(
                format!("{} already exists", path.display()),
                "Choose another name or place.",
            )
        );
        let parent = path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or(Path::new("."));
        let target = parent
            .canonicalize()?
            .join(path.file_name().context("missing destination name")?);
        cancel.check()?;
        let mut checkpoint = Checkpoint::open(
            &self.api.origin,
            &self.link.name,
            &self.info.envelope.key_commitment,
            state,
            &target,
            size,
        )?;

        // Only a fresh start: a download already under way carries on from the server.
        if nearby && checkpoint.completed_bytes() == 0 && checkpoint.session().is_none() {
            match self.receive_nearby(opened, &target, progress, cancel) {
                Ok(true) => {
                    checkpoint.discard();
                    return Ok(());
                }
                Ok(false) => {}
                Err(error) if crate::cancelled(&error) => {
                    checkpoint.discard();
                    return Err(error);
                }
                Err(_) => {
                    progress.set(0);
                    progress.activity("Downloading");
                }
            }
        }

        let mut rotated = false;
        let mut active_token: Option<Zeroizing<String>> = None;
        let result = loop {
            let (token, reused) = if let Some(saved) = checkpoint.session() {
                (saved, true)
            } else {
                let request = StartSession {
                    access_key: Zeroizing::new(*opened.access_key()),
                };
                let created: Result<SessionCreated> = http::patient_with(
                    cancel,
                    || progress.activity("Reconnecting"),
                    || {
                        json(
                            send(
                                self.api
                                    .http
                                    .post(format!("{}/sessions", self.root))
                                    .header("idempotency-key", checkpoint.retry_key())
                                    .json(&request),
                                false,
                            )
                            .map_err(not_found)?,
                        )
                    },
                );
                let created = match created {
                    Ok(c) => c,
                    Err(e) if http::has_status(&e, StatusCode::UNAUTHORIZED) && !rotated => {
                        rotated = true;
                        checkpoint.rotate_session()?;
                        continue;
                    }
                    Err(e) => break Err(e),
                };
                checkpoint.set_session(created.session_token.clone())?;
                (created.session_token, false)
            };
            active_token = Some(token.clone());

            match self.run_parallel(
                opened,
                layout.segments(),
                size,
                total_frames,
                &token,
                &mut checkpoint,
                progress,
                cancel,
            ) {
                Ok(()) => break Ok(()),
                Err(e) if reused && !rotated && http::has_status(&e, StatusCode::UNAUTHORIZED) => {
                    rotated = true;
                    checkpoint.rotate_session()?;
                    continue;
                }
                Err(e) => break Err(e),
            }
        };

        match result {
            Ok(()) => {
                checkpoint
                    .publish(&target, size)
                    .context("publishing completed file")?;
                if let Some(token) = active_token {
                    self.api.finish_session(&self.link.name, &token);
                }
                Ok(())
            }
            Err(error) => {
                if should_discard_checkpoint(&error) {
                    checkpoint.discard();
                    if let Some(token) = active_token {
                        self.api.finish_session(&self.link.name, &token);
                    }
                }
                Err(error)
            }
        }
    }

    /// Takes the file from the sender's computer when it answers on this network. `false` when
    /// it does not, or when this link's sender does not serve nearby.
    fn receive_nearby(
        &self,
        opened: &OpenedTransfer,
        target: &Path,
        progress: &dyn Progress,
        cancel: &Cancel,
    ) -> Result<bool> {
        let Some(party) = crate::nearby::link_receiver(opened) else {
            return Ok(false);
        };
        let Some(incoming) = crate::nearby::find(&party, NEARBY_LOOK, cancel)? else {
            return Ok(false);
        };
        // The sender proved itself in the handshake; this only guards against a mix-up.
        if incoming.offer().size != opened.metadata.total_plaintext_size {
            incoming.decline();
            return Ok(false);
        }
        incoming.save(target, progress, cancel)?;
        Ok(true)
    }

    #[allow(clippy::too_many_arguments)]
    fn run_parallel(
        &self,
        opened: &OpenedTransfer,
        specs: &[SegmentSpec],
        size: u64,
        total_frames: u64,
        token: &Zeroizing<String>,
        checkpoint: &mut Checkpoint,
        progress: &dyn Progress,
        cancel: &Cancel,
    ) -> Result<()> {
        let monitor = Monitor::start(
            &self.api,
            self.root.clone(),
            token.clone(),
            &self.info,
            cancel.clone(),
        );
        progress.start(size);
        // Sized from this computer: downloads in flight, and frames decrypted at once.
        let budget = crate::host::budget();
        let decrypt_slots = Arc::new(tokio::sync::Semaphore::new(budget.decrypt_slots));
        let initial_bytes = checkpoint.completed_bytes();
        progress.set(initial_bytes);
        if initial_bytes > 0 {
            progress.activity("Resuming");
        } else {
            progress.activity("Downloading");
        }

        let cipher = Arc::new(opened.frame_cipher());
        let writer_file = Arc::new(checkpoint.writer_handle()?);
        let written_counter = Arc::new(AtomicU64::new(initial_bytes));
        let url_cache = Arc::new(Mutex::new(
            HashMap::<u16, (PresignedSegment, Instant)>::new(),
        ));
        let presign_fetch = Arc::new(tokio::sync::Mutex::new(()));

        // Track remaining unfinished frames per segment.
        let mut remaining_by_seg: HashMap<u16, Vec<u64>> = HashMap::new();
        for spec in specs {
            let missing: Vec<u64> = spec
                .frame_range
                .clone()
                .filter(|&f| !checkpoint.has_frame(f))
                .collect();
            if !missing.is_empty() {
                remaining_by_seg.insert(spec.segment_index as u16, missing);
            }
        }

        while !remaining_by_seg.is_empty() {
            monitor.check_aborted()?;
            let wanted: BTreeSet<u16> = remaining_by_seg.keys().copied().collect();
            let committed = monitor.snapshot_committed();
            let ready: BTreeSet<u16> = wanted.intersection(&committed).copied().collect();
            let ready = if ready.is_empty() {
                monitor.wait_for_any(&self.api, &self.root, &wanted, specs, size, progress)?
            } else {
                ready
            };

            let ready_frames: u64 = ready
                .iter()
                .filter_map(|idx| remaining_by_seg.get(idx))
                .map(|frames| frames.len() as u64)
                .sum();
            let chunk_frames = ready_frames
                .div_ceil((budget.receive_lanes * 2) as u64)
                .clamp(MIN_CHUNK_FRAMES, MAX_CHUNK_FRAMES);

            // Build contiguous frame-aligned work units across ALL ready segments so out-of-order
            // committed segments stream immediately in parallel.
            let mut work = VecDeque::new();
            let mut enqueued: BTreeSet<u16> = BTreeSet::new();
            for &seg_idx in &ready {
                if let Some(frames) = remaining_by_seg.get(&seg_idx) {
                    push_frame_chunks(seg_idx, frames, chunk_frames, &mut work);
                    enqueued.insert(seg_idx);
                }
            }
            if work.is_empty() {
                continue;
            }

            let queue = Arc::new(Mutex::new(work));
            let ready_segments = Arc::new(Mutex::new(ready.clone()));
            let (done_tx, mut done_rx) =
                tokio::sync::mpsc::unbounded_channel::<(u16, u64, [u8; 32])>();
            let worker_count = budget.receive_lanes.min(queue.lock().unwrap().len()).max(1);
            let specs_arc: Arc<[SegmentSpec]> = Arc::from(specs.to_vec());
            let total_enc: u64 = specs.iter().map(|s| s.ciphertext_len).sum();
            let active_label = Arc::new(Mutex::new(""));

            let run_result: Result<()> = self.api.runtime.block_on(async {
                let mut set = tokio::task::JoinSet::new();
                for _ in 0..worker_count {
                    let api = self.api.clone();
                    let id = self.link.name.clone();
                    let token = token.clone();
                    let specs = Arc::clone(&specs_arc);
                    let queue = Arc::clone(&queue);
                    let ready_segments = Arc::clone(&ready_segments);
                    let url_cache = Arc::clone(&url_cache);
                    let presign_fetch = Arc::clone(&presign_fetch);
                    let cipher = Arc::clone(&cipher);
                    let file = Arc::clone(&writer_file);
                    let written_counter = Arc::clone(&written_counter);
                    let cancel = cancel.clone();
                    let done_tx = done_tx.clone();
                    let total_size = size;
                    let active_label = Arc::clone(&active_label);
                    let decrypt_slots = Arc::clone(&decrypt_slots);

                    set.spawn(async move {
                        let mut stalled = 0u32;
                        loop {
                            cancel.check()?;
                            let task = { queue.lock().unwrap().pop_front() };
                            let Some(chunk) = task else {
                                return Ok::<(), anyhow::Error>(());
                            };
                            let spec = &specs[usize::from(chunk.seg_idx)];
                            let start_off =
                                (chunk.start_frame - spec.frame_range.start) * CIPHER_FRAME_BYTES;
                            let last_frame = chunk.end_frame - 1;
                            let last_len = frame_cipher_len(total_size, last_frame)
                                .context("invalid frame length")?;
                            let end_off = (last_frame - spec.frame_range.start)
                                * CIPHER_FRAME_BYTES
                                + last_len;

                            let seg_url = match get_presigned_url(
                                &api,
                                &id,
                                chunk.seg_idx,
                                &token,
                                &specs,
                                &ready_segments,
                                &url_cache,
                                &presign_fetch,
                                stalled > 0,
                                &cancel,
                            )
                            .await
                            {
                                Ok(u) => u,
                                Err(e) => {
                                    queue.lock().unwrap().push_front(chunk);
                                    return Err(e);
                                }
                            };

                            let mut reader = RangeReader::new(
                                &api.storage,
                                &seg_url,
                                start_off,
                                end_off,
                                spec.ciphertext_len,
                                &cancel,
                            );

                            let mut cur_frame = chunk.start_frame;
                            let mut made_progress = false;
                            let mut interrupted = false;
                            while cur_frame < chunk.end_frame {
                                cancel.check()?;
                                let flen = frame_cipher_len(total_size, cur_frame)
                                    .context("invalid frame length")?
                                    as usize;
                                let mut buf = vec![0u8; flen];
                                match reader.read_exact(&mut buf).await {
                                    Ok(()) => {}
                                    Err(e) if e.is::<Interrupted>() => {
                                        interrupted = true;
                                        break;
                                    }
                                    Err(e) => {
                                        queue.lock().unwrap().push_front(FrameChunk {
                                            seg_idx: chunk.seg_idx,
                                            start_frame: cur_frame,
                                            end_frame: chunk.end_frame,
                                        });
                                        return Err(e);
                                    }
                                }
                                // Decrypt across CPU cores on Tokio's blocking pool and write to exact offset.
                                let cipher_clone = Arc::clone(&cipher);
                                let file_clone = Arc::clone(&file);
                                let f_idx = cur_frame;
                                let slot = decrypt_slots
                                    .acquire()
                                    .await
                                    .context("decryption worker stopped")?;
                                let (plain_len, digest) = tokio::task::spawn_blocking(
                                    move || -> Result<(u64, [u8; 32])> {
                                        let plain = cipher_clone.decrypt_frame(f_idx, &buf)?;
                                        let len = plain.len() as u64;
                                        let digest = write_frame_at(&file_clone, f_idx, &plain)?;
                                        Ok((len, digest))
                                    },
                                )
                                .await
                                .context("decryption worker stopped")??;
                                drop(slot);
                                let _ = done_tx.send((chunk.seg_idx, f_idx, digest));
                                written_counter.fetch_add(plain_len, Ordering::Relaxed);
                                made_progress = true;
                                stalled = 0;
                                *active_label.lock().unwrap() = "Downloading";
                                cur_frame += 1;
                            }

                            if interrupted {
                                // Work-stealing: put the uncompleted tail back on the queue so
                                // healthy sibling workers can finish it while this worker backs off.
                                if cur_frame < chunk.end_frame {
                                    queue.lock().unwrap().push_back(FrameChunk {
                                        seg_idx: chunk.seg_idx,
                                        start_frame: cur_frame,
                                        end_frame: chunk.end_frame,
                                    });
                                }
                                if !made_progress {
                                    stalled = stalled.saturating_add(1);
                                    *active_label.lock().unwrap() = "Reconnecting";
                                    let delay = u64::from(stalled.min(30));
                                    cancel.wait_async(Duration::from_secs(delay)).await?;
                                }
                            }
                        }
                    });
                }
                drop(done_tx);

                let mut batch: Vec<(u64, [u8; 32])> = Vec::new();
                let mut last_flush = Instant::now();
                let mut last_activity = "";
                let mut tick = tokio::time::interval(Duration::from_millis(100));
                let mut first_err: Option<anyhow::Error> = None;

                loop {
                    tokio::select! {
                        msg = done_rx.recv() => match msg {
                            Some((seg_idx, frame_idx, digest)) => {
                                let mut seg_done = false;
                                if let Some(frames) = remaining_by_seg.get_mut(&seg_idx) {
                                    frames.retain(|&f| f != frame_idx);
                                    if frames.is_empty() {
                                        remaining_by_seg.remove(&seg_idx);
                                        ready_segments.lock().unwrap().remove(&seg_idx);
                                        seg_done = true;
                                    }
                                }
                                batch.push((frame_idx, digest));
                                progress.set(written_counter.load(Ordering::Relaxed));
                                if batch.len() >= 16 || seg_done {
                                    checkpoint.record_frames(&batch)?;
                                    batch.clear();
                                    last_flush = Instant::now();
                                }
                            }
                            None => break,
                        },
                        Some(joined) = set.join_next(), if !set.is_empty() => {
                            match joined {
                                Ok(Ok(())) => {}
                                Ok(Err(e)) => {
                                    if first_err.is_none() {
                                        first_err = Some(e);
                                    }
                                    set.abort_all();
                                    break;
                                }
                                Err(e) if !e.is_cancelled() => {
                                    if first_err.is_none() {
                                        first_err = Some(anyhow!("download worker failed: {e}"));
                                    }
                                    set.abort_all();
                                    break;
                                }
                                Err(_) => {}
                            }
                        }
                        _ = tick.tick() => {
                            if !batch.is_empty() && last_flush.elapsed() >= Duration::from_secs(1) {
                                checkpoint.record_frames(&batch)?;
                                batch.clear();
                                last_flush = Instant::now();
                            }
                            if let Err(e) = monitor.check_aborted() {
                                first_err = Some(e);
                                set.abort_all();
                                break;
                            }
                            let label = *active_label.lock().unwrap();
                            if !label.is_empty() && label != last_activity {
                                progress.activity(label);
                                last_activity = label;
                            }
                            if total_enc > 0
                                && let Some(edge) = monitor.sender_edge_bytes(specs, size)
                            {
                                progress.sender_edge(edge);
                            }
                            // Enqueue newly committed segments dynamically while workers are busy.
                            let now_committed = monitor.snapshot_committed();
                            for &seg_idx in &now_committed {
                                if !enqueued.contains(&seg_idx)
                                    && let Some(frames) = remaining_by_seg.get(&seg_idx)
                                    && !frames.is_empty()
                                {
                                    ready_segments.lock().unwrap().insert(seg_idx);
                                    let mut q = queue.lock().unwrap();
                                    push_frame_chunks(seg_idx, frames, chunk_frames, &mut q);
                                    enqueued.insert(seg_idx);
                                }
                            }
                        }
                    }
                }
                while let Ok((seg_idx, frame_idx, digest)) = done_rx.try_recv() {
                    if let Some(frames) = remaining_by_seg.get_mut(&seg_idx) {
                        frames.retain(|&f| f != frame_idx);
                        if frames.is_empty() {
                            remaining_by_seg.remove(&seg_idx);
                        }
                    }
                    batch.push((frame_idx, digest));
                }
                if !batch.is_empty() {
                    checkpoint.record_frames(&batch)?;
                }
                while let Some(joined) = set.join_next().await {
                    if first_err.is_none()
                        && let Ok(Err(e)) = joined
                    {
                        first_err = Some(e);
                    }
                }
                if let Some(err) = first_err {
                    return Err(err);
                }
                Ok(())
            });
            run_result?;
        }

        ensure!(
            checkpoint.completed_frames() == total_frames,
            "download is incomplete"
        );
        monitor.wait_for_completion(&self.api, &self.root, Some(progress))?;
        progress.set(size);
        Ok(())
    }
}

#[derive(Clone, Copy)]
struct FrameChunk {
    seg_idx: u16,
    start_frame: u64,
    end_frame: u64,
}

fn push_frame_chunks(
    seg_idx: u16,
    frames: &[u64],
    chunk_frames: u64,
    out: &mut VecDeque<FrameChunk>,
) {
    let mut i = 0;
    while i < frames.len() {
        let start = frames[i];
        let mut end = start + 1;
        i += 1;
        while i < frames.len() && frames[i] == end && (end - start) < chunk_frames {
            end += 1;
            i += 1;
        }
        out.push_back(FrameChunk {
            seg_idx,
            start_frame: start,
            end_frame: end,
        });
    }
}

fn download_cache_ttl(specs: &[SegmentSpec], seg_idx: u16) -> Duration {
    let seg_len = specs
        .get(usize::from(seg_idx))
        .map_or(0, |s| s.ciphertext_len);
    // Respect server GET TTL (600s for >=64 MiB, 120s otherwise) with generous safety margin.
    if seg_len >= 64 << 20 {
        Duration::from_secs(450)
    } else {
        Duration::from_secs(75)
    }
}

#[allow(clippy::too_many_arguments)]
async fn get_presigned_url(
    api: &Api,
    id: &str,
    seg_idx: u16,
    token: &str,
    specs: &[SegmentSpec],
    ready_segments: &Arc<Mutex<BTreeSet<u16>>>,
    cache: &Arc<Mutex<HashMap<u16, (PresignedSegment, Instant)>>>,
    presign_fetch: &Arc<tokio::sync::Mutex<()>>,
    force_fresh: bool,
    cancel: &Cancel,
) -> Result<Zeroizing<String>> {
    let cache_ttl = download_cache_ttl(specs, seg_idx);
    if !force_fresh {
        let guard = cache.lock().unwrap();
        if let Some((seg, at)) = guard.get(&seg_idx)
            && at.elapsed() < cache_ttl
        {
            return Ok(seg.url.clone());
        }
    }
    let _fetch_guard = presign_fetch.lock().await;
    if !force_fresh {
        let guard = cache.lock().unwrap();
        if let Some((seg, at)) = guard.get(&seg_idx)
            && at.elapsed() < cache_ttl
        {
            return Ok(seg.url.clone());
        }
    }
    let indices: Vec<u16> = if force_fresh {
        vec![seg_idx]
    } else {
        let ready = ready_segments.lock().unwrap().clone();
        let guard = cache.lock().unwrap();
        let mut batch = vec![seg_idx];
        for candidate in ready {
            if batch.len() >= GET_BATCH_MAX {
                break;
            }
            if candidate == seg_idx {
                continue;
            }
            let ttl = download_cache_ttl(specs, candidate);
            if guard
                .get(&candidate)
                .is_none_or(|(_, at)| at.elapsed() >= ttl)
            {
                batch.push(candidate);
            }
        }
        batch
    };
    let api_c = api.clone();
    let id_c = id.to_owned();
    let tok_c = token.to_owned();
    let specs_c = specs.to_vec();
    let cancel_c = cancel.clone();
    let signed = tokio::task::spawn_blocking(move || {
        http::patient(&cancel_c, || {
            api_c.presign_batch(&id_c, &indices, &tok_c, true, &specs_c)
        })
    })
    .await
    .context("presign worker stopped")??;
    let now = Instant::now();
    let mut target = None;
    let mut guard = cache.lock().unwrap();
    for seg in signed {
        if seg.segment_index == seg_idx {
            target = Some(seg.url.clone());
        }
        guard.insert(seg.segment_index, (seg, now));
    }
    target.context("missing segment in download presign batch")
}

fn should_discard_checkpoint(error: &anyhow::Error) -> bool {
    if crate::cancelled(error) {
        return true;
    }
    if http::has_status(error, StatusCode::NOT_FOUND)
        || http::has_code(error, ErrorCode::DownloadRetryLimit)
    {
        return true;
    }
    let text = format!("{error:#}");
    text.contains(LINK_NOT_FOUND)
        || text.contains("this link stopped working")
        || text.contains("no longer available")
}

/// The opened details of a transfer.
pub struct Unlocked {
    opened: OpenedTransfer,
    name: String,
}
impl Unlocked {
    /// A file name that is safe on this computer.
    pub fn file_name(&self) -> &str {
        &self.name
    }
    pub fn size(&self) -> u64 {
        self.opened.metadata.total_plaintext_size
    }
    /// Several files or a folder, packed into one ZIP.
    pub fn archive(&self) -> bool {
        matches!(self.opened.metadata.payload_type, PayloadType::ZipStream)
    }
    pub fn mime_type(&self) -> &str {
        &self.opened.metadata.mime_type
    }
}

/// The passphrase was missing or did not open the transfer. No download was spent.
#[derive(Debug)]
pub struct WrongPassphrase;
impl std::fmt::Display for WrongPassphrase {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("that passphrase does not open this file")
    }
}
impl std::error::Error for WrongPassphrase {}

/// True when `error` means the passphrase did not fit.
pub fn wrong_passphrase(error: &anyhow::Error) -> bool {
    error.chain().any(|cause| cause.is::<WrongPassphrase>())
}

/// A name for `path` that does not exist yet: `name.zip`, then `name (2).zip` and so on.
pub fn free_path(folder: &Path, name: &str) -> Result<PathBuf> {
    let candidate = folder.join(name);
    if !candidate.try_exists()? {
        return Ok(candidate);
    }
    let (stem, ext) = match name.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() => (stem, Some(ext)),
        _ => (name, None),
    };
    for n in 2..10_000 {
        let next = match ext {
            Some(ext) => format!("{stem} ({n}).{ext}"),
            None => format!("{stem} ({n})"),
        };
        let candidate = folder.join(next);
        if !candidate.try_exists()? {
            return Ok(candidate);
        }
    }
    bail!("too many files called {name} in {}", folder.display())
}

/// Whether text looks like a Buraq receiving link, without checking it with the server.
pub fn looks_like_link(text: &str) -> bool {
    Url::parse(text.trim()).is_ok_and(|url| {
        matches!(url.scheme(), "https" | "http")
            && url.path().starts_with("/t/")
            && url.fragment().is_some_and(|f| f.len() >= 40)
    })
}

/// A link that cannot be downloaded, for whatever reason, is simply not found.
fn not_found(error: anyhow::Error) -> anyhow::Error {
    if http::has_status(&error, StatusCode::NOT_FOUND) {
        anyhow!(http::LINK_NOT_FOUND)
    } else {
        error
    }
}

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
#![forbid(unsafe_code)]
// The test server and process helpers run on Linux.
#![cfg(target_os = "linux")]

use axum::{
    Json, Router,
    body::Body,
    extract::{Path as AxumPath, State},
    http::{HeaderMap, StatusCode, header},
    response::{
        IntoResponse, Response,
        sse::{Event as SseEvent, KeepAlive, Sse},
    },
    routing::{get, post, put},
};
use buraq_protocol::*;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    convert::Infallible,
    fs,
    io::{BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::{Child, Stdio},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};
use tokio::sync::{Notify, broadcast};
use zeroize::Zeroizing;

mod support;
use support::{cli, parse_transfer_id, pattern_bytes, receive_stdin, test_dir};

fn cli_bin() -> &'static str {
    env!("CARGO_BIN_EXE_buraq")
}

struct TransferRecord {
    envelope: Envelope,
    access_verifier: [u8; 32],
    manage_token: String,
    owner_token: Option<String>,
    max_downloads: u16,
    download_count: u16,
    status: String,
    committed: BTreeSet<u16>,
    sessions: HashSet<String>,
    segments: HashMap<u16, Vec<u8>>,
}

struct MockState {
    origin: Mutex<String>,
    transfers: Mutex<HashMap<String, TransferRecord>>,
    events: broadcast::Sender<String>,
    pause_put_segment: Mutex<Option<u16>>,
    /// A segment whose upload storage reads at this many bytes a second, like a slow uplink.
    slow_put_segment: Mutex<Option<(u16, usize)>>,
    put_paused: AtomicBool,
    put_started: Notify,
    release_put: Notify,
    segment_committed: Notify,
    fail_put_once: Mutex<HashSet<u16>>,
    fail_commit_once: Mutex<HashSet<u16>>,
    drop_commit_once: Mutex<HashSet<u16>>,
    truncate_get_once: Mutex<HashMap<u16, usize>>,
    blackhole_get_once: AtomicBool,
    drop_every_get_bytes: AtomicUsize,
    pause_get: AtomicBool,
    disable_sse: AtomicBool,
    anonymous_paused: AtomicBool,
    transfer_busy: AtomicBool,
    return_first_segment: AtomicBool,
    presign_batches: Mutex<Vec<Vec<u16>>>,
    range_headers: Mutex<Vec<String>>,
    sse_connections: AtomicUsize,
    upload_status_calls: AtomicUsize,
    put_calls: AtomicUsize,
    commit_calls: AtomicUsize,
    finish_session_calls: AtomicUsize,
    last_max_downloads: Mutex<Option<u16>>,
    last_ttl_minutes: Mutex<Option<u32>>,
    deleted_ids: Mutex<Vec<String>>,
}

impl Default for MockState {
    fn default() -> Self {
        Self {
            origin: Mutex::new(String::new()),
            transfers: Mutex::new(HashMap::new()),
            events: broadcast::channel(256).0,
            pause_put_segment: Mutex::new(None),
            slow_put_segment: Mutex::new(None),
            put_paused: AtomicBool::new(false),
            put_started: Notify::new(),
            release_put: Notify::new(),
            segment_committed: Notify::new(),
            fail_put_once: Mutex::new(HashSet::new()),
            fail_commit_once: Mutex::new(HashSet::new()),
            drop_commit_once: Mutex::new(HashSet::new()),
            truncate_get_once: Mutex::new(HashMap::new()),
            blackhole_get_once: AtomicBool::new(false),
            drop_every_get_bytes: AtomicUsize::new(0),
            pause_get: AtomicBool::new(false),
            disable_sse: AtomicBool::new(false),
            anonymous_paused: AtomicBool::new(false),
            transfer_busy: AtomicBool::new(false),
            return_first_segment: AtomicBool::new(false),
            presign_batches: Mutex::new(Vec::new()),
            range_headers: Mutex::new(Vec::new()),
            sse_connections: AtomicUsize::new(0),
            upload_status_calls: AtomicUsize::new(0),
            put_calls: AtomicUsize::new(0),
            commit_calls: AtomicUsize::new(0),
            finish_session_calls: AtomicUsize::new(0),
            last_max_downloads: Mutex::new(None),
            last_ttl_minutes: Mutex::new(None),
            deleted_ids: Mutex::new(Vec::new()),
        }
    }
}

struct TestServer {
    origin: String,
    state: Arc<MockState>,
    rt: tokio::runtime::Runtime,
    shutdown: Option<tokio::sync::oneshot::Sender<()>>,
}

impl TestServer {
    fn start() -> Self {
        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .unwrap();
        let state = Arc::new(MockState::default());
        let storage = Router::new()
            .route("/storage/{id}/{index}", put(storage_put).get(storage_get))
            .layer(axum::extract::DefaultBodyLimit::disable());
        let app = Router::new()
            .route("/v1/me", get(api_me))
            .route(
                "/v1/transfer-options",
                get(|| async {
                    Json(TransferOptions {
                        max_transfer_bytes: MAX_TRANSFER_BYTES,
                        max_segments: MAX_PROTOCOL_SEGMENTS,
                        min_ttl_minutes: 1,
                        max_ttl_minutes: u32::MAX,
                        max_downloads: u16::MAX,
                        default_ttl_minutes: 123,
                        default_downloads: 9,
                        ttl_choices: vec![1, 123, u32::MAX],
                        download_choices: vec![1, 9, u16::MAX],
                        verification_required: false,
                    })
                }),
            )
            .route("/v1/transfers", post(api_create))
            .route("/v1/transfers/{id}", get(api_get).delete(api_delete))
            .route("/v1/transfers/{id}/beat", post(api_beat))
            .route("/v1/transfers/{id}/upload-status", get(api_upload_status))
            .route("/v1/transfers/{id}/segments/presign", post(api_presign))
            .route(
                "/v1/transfers/{id}/segments/{index}/commit",
                post(api_commit),
            )
            .route("/v1/transfers/{id}/complete", post(api_complete))
            .route("/v1/transfers/{id}/sessions", post(api_session))
            .route(
                "/v1/transfers/{id}/sessions/current",
                axum::routing::delete(api_finish_session),
            )
            .route("/v1/transfers/{id}/events", get(api_events))
            .route(
                "/v1/transfers/{id}/segments/download-presign",
                post(api_download_presign),
            )
            .merge(storage)
            .with_state(Arc::clone(&state));
        let (tx, rx) = tokio::sync::oneshot::channel::<()>();
        let addr = rt.block_on(async {
            // A small receive window keeps a slow reader slow end to end, as storage across the
            // internet is, instead of the local socket swallowing megabytes at once.
            let socket = tokio::net::TcpSocket::new_v4().unwrap();
            socket.set_recv_buffer_size(64 * 1024).unwrap();
            socket.bind("127.0.0.1:0".parse().unwrap()).unwrap();
            let listener = socket.listen(1024).unwrap();
            let addr = listener.local_addr().unwrap();
            *state.origin.lock().unwrap() = format!("http://{addr}");
            tokio::spawn(async move {
                axum::serve(listener, app)
                    .with_graceful_shutdown(async {
                        let _ = rx.await;
                    })
                    .await
                    .unwrap();
            });
            addr
        });
        Self {
            origin: format!("http://{addr}"),
            state,
            rt,
            shutdown: Some(tx),
        }
    }

    fn wait_put_started(&self) {
        self.rt.block_on(async {
            let deadline = tokio::time::Instant::now() + Duration::from_secs(60);
            loop {
                let notified = self.state.put_started.notified();
                if self.state.put_paused.load(Ordering::SeqCst) {
                    return;
                }
                tokio::time::timeout_at(deadline, notified)
                    .await
                    .expect("timed out waiting for paused PUT to start");
            }
        });
    }

    fn wait_committed(&self, id: &str, segment: u16) {
        self.rt.block_on(async {
            let deadline = tokio::time::Instant::now() + Duration::from_secs(60);
            loop {
                let notified = self.state.segment_committed.notified();
                let ready = self
                    .state
                    .transfers
                    .lock()
                    .unwrap()
                    .get(id)
                    .is_some_and(|t| t.committed.contains(&segment));
                if ready {
                    return;
                }
                tokio::time::timeout_at(deadline, notified)
                    .await
                    .expect("timed out waiting for segment commit");
            }
        });
    }

    fn wait_completed(&self, id: &str) {
        self.rt.block_on(async {
            let deadline = tokio::time::Instant::now() + Duration::from_secs(60);
            let mut rx = self.state.events.subscribe();
            loop {
                let done = self
                    .state
                    .transfers
                    .lock()
                    .unwrap()
                    .get(id)
                    .is_some_and(|t| t.status == "completed");
                if done {
                    return;
                }
                let _ = tokio::time::timeout_at(deadline, rx.recv())
                    .await
                    .expect("timed out waiting for transfer completion");
            }
        });
    }

    fn release_put(&self) {
        *self.state.pause_put_segment.lock().unwrap() = None;
        self.state.release_put.notify_waiters();
    }
}

impl Drop for TestServer {
    fn drop(&mut self) {
        self.release_put();
        if let Some(tx) = self.shutdown.take() {
            let _ = tx.send(());
        }
    }
}

fn api_err(status: StatusCode, code: ErrorCode) -> Response {
    let busy = matches!(code, ErrorCode::TransferBusy);
    let mut resp = (status, Json(ApiError { code })).into_response();
    if busy {
        resp.headers_mut()
            .insert(header::RETRY_AFTER, "20".parse().unwrap());
    }
    resp
}

fn bearer(headers: &HeaderMap) -> Option<&str> {
    headers
        .get(header::AUTHORIZATION)?
        .to_str()
        .ok()?
        .strip_prefix("Bearer ")
}

fn layout_of(env: &Envelope) -> Layout {
    Layout::for_envelope(env).unwrap()
}

fn authorized_sender(rec: &TransferRecord, headers: &HeaderMap) -> bool {
    let Some(tok) = bearer(headers) else {
        return false;
    };
    tok == rec.manage_token || rec.owner_token.as_deref() == Some(tok)
}

async fn api_create(
    State(st): State<Arc<MockState>>,
    headers: HeaderMap,
    Json(req): Json<CreateTransfer>,
) -> Response {
    let owner_token = bearer(&headers).map(str::to_owned);
    if owner_token.is_none() && st.anonymous_paused.load(Ordering::SeqCst) {
        return api_err(StatusCode::SERVICE_UNAVAILABLE, ErrorCode::AnonymousPaused);
    }
    let id = String::from(req.transfer_id);
    let layout = layout_of(&req.envelope);
    let manage_token = format!("manage-{}", uuid::Uuid::new_v4());
    let first_segment = if st.return_first_segment.load(Ordering::SeqCst) {
        let origin = st.origin.lock().unwrap().clone();
        Some(PresignedSegment {
            segment_index: 0,
            url: Zeroizing::new(format!("{origin}/storage/{id}/0")),
            ciphertext_len: layout.segments()[0].ciphertext_len,
        })
    } else {
        None
    };
    *st.last_max_downloads.lock().unwrap() = req.max_downloads;
    *st.last_ttl_minutes.lock().unwrap() = req.ttl_minutes;
    st.transfers.lock().unwrap().insert(
        id.clone(),
        TransferRecord {
            envelope: req.envelope,
            access_verifier: req.access_verifier,
            manage_token: manage_token.clone(),
            owner_token,
            max_downloads: req.max_downloads.unwrap_or(9),
            download_count: 0,
            status: "uploading".into(),
            committed: BTreeSet::new(),
            sessions: HashSet::new(),
            segments: HashMap::new(),
        },
    );
    (
        StatusCode::CREATED,
        Json(TransferCreated {
            transfer_id: req.transfer_id,
            manage_token: Zeroizing::new(manage_token),
            first_segment,
            parallel_uploads: 2,
            expires_unix: None,
        }),
    )
        .into_response()
}

async fn api_get(State(st): State<Arc<MockState>>, AxumPath(id): AxumPath<String>) -> Response {
    let map = st.transfers.lock().unwrap();
    let Some(rec) = map.get(&id) else {
        return api_err(StatusCode::NOT_FOUND, ErrorCode::NotFound);
    };
    let status = match rec.status.as_str() {
        "uploading" => TransferStatus::Uploading,
        "completed" => TransferStatus::Completed,
        "expired" => TransferStatus::Expired,
        "aborted" => TransferStatus::Aborted,
        _ => return api_err(StatusCode::NOT_FOUND, ErrorCode::NotFound),
    };
    let env = Envelope {
        protocol_version: rec.envelope.protocol_version,
        passphrase_params: rec.envelope.passphrase_params,
        key_commitment: rec.envelope.key_commitment,
        encrypted_metadata: rec.envelope.encrypted_metadata.clone(),
        segment_size_mib: rec.envelope.segment_size_mib,
        segment_count: rec.envelope.segment_count,
        total_encrypted_size: rec.envelope.total_encrypted_size,
    };
    Json(TransferInfo {
        status,
        envelope: env,
        committed_segments: rec.committed.iter().copied().collect(),
    })
    .into_response()
}

async fn api_upload_status(
    State(st): State<Arc<MockState>>,
    AxumPath(id): AxumPath<String>,
    headers: HeaderMap,
) -> Response {
    st.upload_status_calls.fetch_add(1, Ordering::SeqCst);
    let map = st.transfers.lock().unwrap();
    let Some(rec) = map.get(&id) else {
        return api_err(StatusCode::NOT_FOUND, ErrorCode::NotFound);
    };
    if !authorized_sender(rec, &headers) {
        return api_err(StatusCode::UNAUTHORIZED, ErrorCode::Unauthorized);
    }
    Json(UploadStatus {
        committed_segments: rec.committed.iter().copied().collect(),
        status: None,
        download_count: 0,
        max_downloads: 0,
        downloads_remaining: 0,
        expires_unix: None,
    })
    .into_response()
}

async fn api_presign(
    State(st): State<Arc<MockState>>,
    AxumPath(id): AxumPath<String>,
    headers: HeaderMap,
    Json(req): Json<PresignRequest>,
) -> Response {
    st.presign_batches
        .lock()
        .unwrap()
        .push(req.segment_indices.clone());
    let origin = st.origin.lock().unwrap().clone();
    let map = st.transfers.lock().unwrap();
    let Some(rec) = map.get(&id) else {
        return api_err(StatusCode::NOT_FOUND, ErrorCode::NotFound);
    };
    if !authorized_sender(rec, &headers) {
        return api_err(StatusCode::UNAUTHORIZED, ErrorCode::Unauthorized);
    }
    if rec.status != "uploading" {
        return api_err(StatusCode::CONFLICT, ErrorCode::Conflict);
    }
    let layout = layout_of(&rec.envelope);
    let first = (0..layout.segments().len() as u16).find(|n| !rec.committed.contains(n));
    if req.segment_indices.iter().any(|n| {
        first.is_none_or(|first| *n < first || *n >= first + 6 || rec.committed.contains(n))
    }) {
        return api_err(StatusCode::CONFLICT, ErrorCode::Conflict);
    }
    let mut segments = Vec::new();
    for n in req.segment_indices {
        let Some(spec) = layout.segments().get(n as usize) else {
            return api_err(StatusCode::BAD_REQUEST, ErrorCode::InvalidRequest);
        };
        segments.push(PresignedSegment {
            segment_index: n,
            url: Zeroizing::new(format!("{origin}/storage/{id}/{n}")),
            ciphertext_len: spec.ciphertext_len,
        });
    }
    Json(PresignResponse { segments }).into_response()
}

async fn api_beat() -> StatusCode {
    StatusCode::NO_CONTENT
}

async fn api_finish_session(
    State(st): State<Arc<MockState>>,
    AxumPath(id): AxumPath<String>,
    headers: HeaderMap,
) -> Response {
    st.finish_session_calls.fetch_add(1, Ordering::SeqCst);
    let mut map = st.transfers.lock().unwrap();
    if let Some(rec) = map.get_mut(&id)
        && let Some(tok) = bearer(&headers)
    {
        rec.sessions.remove(tok);
    }
    StatusCode::NO_CONTENT.into_response()
}

async fn api_commit(
    State(st): State<Arc<MockState>>,
    AxumPath((id, index)): AxumPath<(String, u16)>,
    headers: HeaderMap,
) -> Response {
    st.commit_calls.fetch_add(1, Ordering::SeqCst);
    if st.drop_commit_once.lock().unwrap().remove(&index) {
        return api_err(
            StatusCode::SERVICE_UNAVAILABLE,
            ErrorCode::ServiceUnavailable,
        );
    }
    if st.fail_commit_once.lock().unwrap().remove(&index) {
        return api_err(StatusCode::CONFLICT, ErrorCode::Conflict);
    }
    let mut map = st.transfers.lock().unwrap();
    let Some(rec) = map.get_mut(&id) else {
        return api_err(StatusCode::NOT_FOUND, ErrorCode::NotFound);
    };
    if !authorized_sender(rec, &headers) {
        return api_err(StatusCode::UNAUTHORIZED, ErrorCode::Unauthorized);
    }
    if rec.status != "uploading" {
        return api_err(StatusCode::CONFLICT, ErrorCode::Conflict);
    }
    let expected = layout_of(&rec.envelope).segments()[index as usize].ciphertext_len;
    if rec.segments.get(&index).map(|b| b.len() as u64) != Some(expected) {
        return api_err(StatusCode::CONFLICT, ErrorCode::Conflict);
    }
    rec.committed.insert(index);
    drop(map);
    st.segment_committed.notify_waiters();
    let _ = st.events.send(id);
    StatusCode::NO_CONTENT.into_response()
}

async fn api_complete(
    State(st): State<Arc<MockState>>,
    AxumPath(id): AxumPath<String>,
    headers: HeaderMap,
) -> Response {
    let mut map = st.transfers.lock().unwrap();
    let Some(rec) = map.get_mut(&id) else {
        return api_err(StatusCode::NOT_FOUND, ErrorCode::NotFound);
    };
    if !authorized_sender(rec, &headers) {
        return api_err(StatusCode::UNAUTHORIZED, ErrorCode::Unauthorized);
    }
    if rec.status != "uploading" || rec.committed.len() != usize::from(rec.envelope.segment_count) {
        return api_err(StatusCode::CONFLICT, ErrorCode::Conflict);
    }
    rec.status = "completed".into();
    drop(map);
    let _ = st.events.send(id);
    StatusCode::NO_CONTENT.into_response()
}

async fn api_me(headers: HeaderMap) -> Response {
    if bearer(&headers) != Some("stranger-bearer-secret") {
        return api_err(StatusCode::UNAUTHORIZED, ErrorCode::Unauthorized);
    }
    Json(serde_json::json!({ "username": "stranger", "tier": "free", "is_new": false }))
        .into_response()
}

async fn api_delete(
    State(st): State<Arc<MockState>>,
    AxumPath(id): AxumPath<String>,
    headers: HeaderMap,
) -> Response {
    let mut map = st.transfers.lock().unwrap();
    let Some(rec) = map.get_mut(&id) else {
        return api_err(StatusCode::NOT_FOUND, ErrorCode::NotFound);
    };
    if !authorized_sender(rec, &headers) {
        return api_err(StatusCode::UNAUTHORIZED, ErrorCode::Unauthorized);
    }
    rec.status = "deleted".into();
    rec.segments.clear();
    drop(map);
    st.deleted_ids.lock().unwrap().push(id.clone());
    let _ = st.events.send(id);
    StatusCode::NO_CONTENT.into_response()
}

async fn api_session(
    State(st): State<Arc<MockState>>,
    AxumPath(id): AxumPath<String>,
    Json(req): Json<StartSession>,
) -> Response {
    if st.transfer_busy.load(Ordering::SeqCst) {
        return api_err(StatusCode::TOO_MANY_REQUESTS, ErrorCode::TransferBusy);
    }
    let mut map = st.transfers.lock().unwrap();
    let Some(rec) = map.get_mut(&id) else {
        return api_err(StatusCode::NOT_FOUND, ErrorCode::NotFound);
    };
    if Sha256::digest(req.access_key.as_slice()).as_slice() != rec.access_verifier {
        return api_err(StatusCode::UNAUTHORIZED, ErrorCode::Unauthorized);
    }
    if !matches!(rec.status.as_str(), "uploading" | "completed") {
        return api_err(StatusCode::NOT_FOUND, ErrorCode::NotFound);
    }
    if rec.download_count >= rec.max_downloads {
        return api_err(StatusCode::GONE, ErrorCode::QuotaExceeded);
    }
    rec.download_count += 1;
    let tok = format!("sess-{}", uuid::Uuid::new_v4());
    rec.sessions.insert(tok.clone());
    Json(SessionCreated {
        session_token: Zeroizing::new(tok),
    })
    .into_response()
}

async fn api_download_presign(
    State(st): State<Arc<MockState>>,
    AxumPath(id): AxumPath<String>,
    headers: HeaderMap,
    Json(req): Json<PresignRequest>,
) -> Response {
    let origin = st.origin.lock().unwrap().clone();
    let map = st.transfers.lock().unwrap();
    let Some(rec) = map.get(&id) else {
        return api_err(StatusCode::NOT_FOUND, ErrorCode::NotFound);
    };
    let Some(tok) = bearer(&headers) else {
        return api_err(StatusCode::UNAUTHORIZED, ErrorCode::Unauthorized);
    };
    if !rec.sessions.contains(tok) {
        return api_err(StatusCode::UNAUTHORIZED, ErrorCode::Unauthorized);
    }
    if !matches!(rec.status.as_str(), "uploading" | "completed") {
        return api_err(StatusCode::NOT_FOUND, ErrorCode::NotFound);
    }
    let layout = layout_of(&rec.envelope);
    let mut segments = Vec::new();
    for n in req.segment_indices {
        if !rec.committed.contains(&n) {
            return api_err(StatusCode::CONFLICT, ErrorCode::Conflict);
        }
        segments.push(PresignedSegment {
            segment_index: n,
            url: Zeroizing::new(format!("{origin}/storage/{id}/{n}")),
            ciphertext_len: layout.segments()[n as usize].ciphertext_len,
        });
    }
    Json(PresignResponse { segments }).into_response()
}

fn encode_sse(event: Event) -> SseEvent {
    let name = match event {
        Event::SegmentReady { .. } => "segment_ready",
        Event::TransferCompleted => "transfer_completed",
        Event::TransferAborted => "transfer_aborted",
        Event::SenderEdge { .. } => "sender_edge",
        Event::SenderResumed => "sender_resumed",
        Event::SenderStalled => "sender_stalled",
    };
    SseEvent::default().event(name).json_data(event).unwrap()
}

async fn api_events(
    State(st): State<Arc<MockState>>,
    AxumPath(id): AxumPath<String>,
    headers: HeaderMap,
) -> Response {
    if st.disable_sse.load(Ordering::SeqCst) {
        return api_err(
            StatusCode::SERVICE_UNAVAILABLE,
            ErrorCode::ServiceUnavailable,
        );
    }
    let mut rx = st.events.subscribe();
    {
        let map = st.transfers.lock().unwrap();
        let Some(rec) = map.get(&id) else {
            return api_err(StatusCode::NOT_FOUND, ErrorCode::NotFound);
        };
        if bearer(&headers).is_none_or(|t| !rec.sessions.contains(t)) {
            return api_err(StatusCode::UNAUTHORIZED, ErrorCode::Unauthorized);
        }
    }
    st.sse_connections.fetch_add(1, Ordering::SeqCst);
    let stream = async_stream::stream! {
        let mut seen = BTreeSet::new();
        let mut completed = false;
        loop {
            let snapshot = {
                let map = st.transfers.lock().unwrap();
                map.get(&id).map(|r| (r.status.clone(), r.committed.clone()))
            };
            let Some((status, committed)) = snapshot else {
                yield Ok::<SseEvent, Infallible>(encode_sse(Event::TransferAborted));
                break;
            };
            if !matches!(status.as_str(), "uploading" | "completed") {
                yield Ok(encode_sse(Event::TransferAborted));
                break;
            }
            for seg in committed {
                if seen.insert(seg) {
                    yield Ok(encode_sse(Event::SegmentReady { segment_index: seg }));
                }
            }
            if status == "completed" && !completed {
                completed = true;
                yield Ok(encode_sse(Event::TransferCompleted));
            }
            loop {
                match rx.recv().await {
                    Ok(changed) if changed == id => break,
                    Ok(_) => continue,
                    Err(broadcast::error::RecvError::Lagged(_)) => break,
                    Err(_) => return,
                }
            }
        }
    };
    Sse::new(stream)
        .keep_alive(
            KeepAlive::new()
                .interval(Duration::from_secs(20))
                .text("heartbeat"),
        )
        .into_response()
}

async fn storage_put(
    State(st): State<Arc<MockState>>,
    AxumPath((id, index)): AxumPath<(String, u16)>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    st.put_calls.fetch_add(1, Ordering::SeqCst);
    let slow = st
        .slow_put_segment
        .lock()
        .unwrap()
        .and_then(|(segment, rate)| (segment == index).then_some(rate));
    let body = {
        use futures_util::StreamExt;
        let mut stream = body.into_data_stream();
        let mut read = Vec::new();
        while let Some(chunk) = stream.next().await {
            let Ok(chunk) = chunk else {
                return StatusCode::BAD_REQUEST.into_response();
            };
            read.extend_from_slice(&chunk);
            if let Some(rate) = slow {
                tokio::time::sleep(Duration::from_secs_f64(chunk.len() as f64 / rate as f64)).await;
            }
        }
        read
    };
    if *st.pause_put_segment.lock().unwrap() == Some(index) {
        let notified = st.release_put.notified();
        st.put_paused.store(true, Ordering::SeqCst);
        st.put_started.notify_waiters();
        notified.await;
        st.put_paused.store(false, Ordering::SeqCst);
    }
    if st.fail_put_once.lock().unwrap().remove(&index) {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }
    let cl: Option<u64> = headers
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok()?.parse().ok());
    let mut map = st.transfers.lock().unwrap();
    let Some(rec) = map.get_mut(&id) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let expected = layout_of(&rec.envelope).segments()[index as usize].ciphertext_len;
    if cl != Some(expected) || body.len() as u64 != expected {
        return StatusCode::BAD_REQUEST.into_response();
    }
    rec.segments.insert(index, body.to_vec());
    StatusCode::OK.into_response()
}

async fn storage_get(
    State(st): State<Arc<MockState>>,
    AxumPath((id, index)): AxumPath<(String, u16)>,
    headers: HeaderMap,
) -> Response {
    if index == 1 && st.pause_get.load(Ordering::SeqCst) {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    let data = {
        let map = st.transfers.lock().unwrap();
        let Some(rec) = map.get(&id) else {
            return StatusCode::NOT_FOUND.into_response();
        };
        let Some(bytes) = rec.segments.get(&index) else {
            return StatusCode::NOT_FOUND.into_response();
        };
        bytes.clone()
    };
    let total = data.len();
    let (status, start, end_inclusive, content_range) =
        if let Some(range) = headers.get(header::RANGE) {
            let s = range.to_str().unwrap().to_owned();
            st.range_headers.lock().unwrap().push(s.clone());
            let spec = s.strip_prefix("bytes=").unwrap();
            let (a, b) = spec.split_once('-').unwrap();
            let start: usize = a.parse().unwrap();
            let end = if b.is_empty() {
                total - 1
            } else {
                b.parse::<usize>().unwrap().min(total - 1)
            };
            (
                StatusCode::PARTIAL_CONTENT,
                start,
                end,
                Some(format!("bytes {start}-{end}/{total}")),
            )
        } else {
            (StatusCode::OK, 0, total.saturating_sub(1), None)
        };
    let slice = if total == 0 {
        Vec::new()
    } else {
        data[start..=end_inclusive].to_vec()
    };
    let advertised_len = slice.len();
    let blackhole = st
        .blackhole_get_once
        .compare_exchange(true, false, Ordering::SeqCst, Ordering::SeqCst)
        .is_ok();
    let truncate_to = st.truncate_get_once.lock().unwrap().remove(&index);
    let drop_every = st.drop_every_get_bytes.load(Ordering::SeqCst);
    let body = if blackhole {
        Body::from_stream(async_stream::stream! {
            tokio::time::sleep(Duration::from_secs(30)).await;
            yield Ok::<_, std::io::Error>(axum::body::Bytes::from(slice));
        })
    } else if let Some(limit) = truncate_to {
        let truncated = slice[..limit.min(slice.len())].to_vec();
        Body::from_stream(async_stream::stream! {
            yield Ok::<_, std::io::Error>(axum::body::Bytes::from(truncated));
            yield Err(std::io::Error::new(std::io::ErrorKind::ConnectionReset, "simulated drop"));
        })
    } else if drop_every > 0 && slice.len() > drop_every {
        let truncated = slice[..drop_every].to_vec();
        Body::from_stream(async_stream::stream! {
            yield Ok::<_, std::io::Error>(axum::body::Bytes::from(truncated));
            yield Err(std::io::Error::new(std::io::ErrorKind::ConnectionReset, "repeated drop"));
        })
    } else {
        Body::from(slice)
    };
    let mut builder = Response::builder()
        .status(status)
        .header(header::CONTENT_LENGTH, advertised_len);
    if let Some(cr) = content_range {
        builder = builder.header(header::CONTENT_RANGE, cr);
    }
    builder.body(body).unwrap()
}

fn spawn_receive_stdin(state_dir: &Path, link: &str, output: &Path) -> Child {
    let mut cmd = cli(state_dir);
    cmd.args(["receive", "-o"])
        .arg(output)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn().unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(format!("{link}\n").as_bytes())
        .unwrap();
    child
}

fn read_zip(bytes: &[u8]) -> BTreeMap<String, Option<Vec<u8>>> {
    let archive = rawzip::ZipArchive::from_slice(bytes).expect("valid zip archive");
    let mut out = BTreeMap::new();
    let mut entries = archive.entries();
    while let Some(entry) = entries.next_entry().expect("entry header") {
        let name = String::from_utf8(entry.file_path().as_bytes().to_vec()).unwrap();
        if entry.is_dir() {
            out.insert(name, None);
        } else {
            let local = archive.get_entry(entry.wayfinder()).expect("local entry");
            let mut content = Vec::new();
            local
                .verifying_reader(local.data())
                .read_to_end(&mut content)
                .unwrap();
            out.insert(name, Some(content));
        }
    }
    out
}

#[test]
fn single_file_and_empty_file_roundtrip() {
    let srv = TestServer::start();
    srv.state.return_first_segment.store(true, Ordering::SeqCst);
    let tmp = test_dir();
    let state = tmp.path().join("state");
    let out_dir = tmp.path().join("out");
    fs::create_dir(&out_dir).unwrap();

    for (name, data) in [
        ("empty.bin", Vec::new()),
        ("hello.dat", pattern_bytes(250_000)),
    ] {
        let src = tmp.path().join(name);
        fs::write(&src, &data).unwrap();
        let sent = cli(&state)
            .args(["send", "--wait", "--no-clipboard", "--server", &srv.origin])
            .arg(&src)
            .output()
            .unwrap();
        assert!(
            sent.status.success(),
            "{}",
            String::from_utf8_lossy(&sent.stderr)
        );
        let link = String::from_utf8(sent.stdout).unwrap().trim().to_owned();
        assert!(link.starts_with(&format!("{}/t/", srv.origin)));

        let recv = receive_stdin(&state, &link, &out_dir, None);
        assert!(
            recv.status.success(),
            "{}",
            String::from_utf8_lossy(&recv.stderr)
        );
        let written = PathBuf::from(String::from_utf8(recv.stdout).unwrap().trim());
        assert_eq!(written, out_dir.join(name));
        assert_eq!(fs::read(&written).unwrap(), data);

        // Non-clobber check when destination already exists.
        let again = receive_stdin(&state, &link, &out_dir, None);
        assert!(!again.status.success());
    }
}

#[test]
fn passphrase_protected_roundtrip_and_wrong_passphrase_rejected() {
    let srv = TestServer::start();
    let tmp = test_dir();
    let state = tmp.path().join("state");
    let src = tmp.path().join("secret.txt");
    fs::write(&src, b"top secret bytes").unwrap();

    let secret_pass = "correct-horse-battery-staple";
    let sent = cli(&state)
        .env("BURAQ_PASSPHRASE", secret_pass)
        .args([
            "send",
            "--wait",
            "--no-clipboard",
            "--passphrase",
            "--server",
            &srv.origin,
        ])
        .arg(&src)
        .output()
        .unwrap();
    assert!(
        sent.status.success(),
        "{}",
        String::from_utf8_lossy(&sent.stderr)
    );
    let link = String::from_utf8(sent.stdout).unwrap().trim().to_owned();

    let wrong_out = tmp.path().join("wrong.txt");
    let bad = receive_stdin(&state, &link, &wrong_out, Some("wrong-passphrase-123"));
    assert!(!bad.status.success());
    assert!(!wrong_out.exists());
    let stderr = String::from_utf8_lossy(&bad.stderr);
    assert!(!stderr.contains("wrong-passphrase-123"));
    assert!(!stderr.contains(link.split('#').nth(1).unwrap()));

    let ok_out = tmp.path().join("ok.txt");
    let ok = receive_stdin(&state, &link, &ok_out, Some(secret_pass));
    assert!(
        ok.status.success(),
        "{}",
        String::from_utf8_lossy(&ok.stderr)
    );
    assert_eq!(fs::read(&ok_out).unwrap(), b"top secret bytes");
}

#[test]
fn folder_and_multi_file_zip_roundtrip() {
    let srv = TestServer::start();
    let tmp = test_dir();
    let state = tmp.path().join("state");
    let folder = tmp.path().join("project");
    fs::create_dir_all(folder.join("sub/empty")).unwrap();
    fs::write(folder.join("readme.txt"), b"hello folder").unwrap();
    fs::write(folder.join("sub/data.bin"), pattern_bytes(12_345)).unwrap();

    let sent = cli(&state)
        .args(["send", "--wait", "--no-clipboard", "--server", &srv.origin])
        .arg(&folder)
        .output()
        .unwrap();
    assert!(
        sent.status.success(),
        "{}",
        String::from_utf8_lossy(&sent.stderr)
    );
    let link = String::from_utf8(sent.stdout).unwrap().trim().to_owned();
    let tid = parse_transfer_id(&link);

    // Confirm encrypted metadata contains the file manifest.
    {
        let map = srv.state.transfers.lock().unwrap();
        let rec = map.get(&tid).unwrap();
        let master =
            buraq_crypto_core::MasterKey::from_fragment(link.split('#').nth(1).unwrap()).unwrap();
        let opened = buraq_crypto_core::open_transfer(
            &master,
            TransferId::try_from(tid.clone()).unwrap(),
            &rec.envelope,
            None,
        )
        .unwrap();
        assert!(matches!(
            opened.metadata.payload_type,
            PayloadType::ZipStream
        ));
        assert_eq!(opened.metadata.manifest.as_ref().unwrap().len(), 2);
    }

    let out_dir = tmp.path().join("recv_folder");
    fs::create_dir(&out_dir).unwrap();
    let recv = receive_stdin(&state, &link, &out_dir, None);
    assert!(
        recv.status.success(),
        "{}",
        String::from_utf8_lossy(&recv.stderr)
    );
    let zip_path = out_dir.join("project.zip");
    let extracted = read_zip(&fs::read(&zip_path).unwrap());
    assert_eq!(extracted.get("project/"), Some(&None));
    assert_eq!(extracted.get("project/sub/empty/"), Some(&None));
    assert_eq!(
        extracted.get("project/readme.txt"),
        Some(&Some(b"hello folder".to_vec()))
    );
    assert_eq!(
        extracted.get("project/sub/data.bin"),
        Some(&Some(pattern_bytes(12_345)))
    );

    // Multi-file send -> files.zip
    let f1 = tmp.path().join("a.txt");
    let f2 = tmp.path().join("b.txt");
    fs::write(&f1, b"aaa").unwrap();
    fs::write(&f2, b"bbb").unwrap();
    let sent = cli(&state)
        .args(["send", "--wait", "--no-clipboard", "--server", &srv.origin])
        .args([&f1, &f2])
        .output()
        .unwrap();
    assert!(
        sent.status.success(),
        "{}",
        String::from_utf8_lossy(&sent.stderr)
    );
    let link = String::from_utf8(sent.stdout).unwrap().trim().to_owned();
    let recv = receive_stdin(&state, &link, &out_dir, None);
    assert!(
        recv.status.success(),
        "{}",
        String::from_utf8_lossy(&recv.stderr)
    );
    let extracted = read_zip(&fs::read(out_dir.join("files.zip")).unwrap());
    assert_eq!(extracted.get("a.txt"), Some(&Some(b"aaa".to_vec())));
    assert_eq!(extracted.get("b.txt"), Some(&Some(b"bbb".to_vec())));
}

#[test]
fn instant_link_detached_background_upload() {
    let srv = TestServer::start();
    *srv.state.pause_put_segment.lock().unwrap() = Some(0);
    let tmp = test_dir();
    let state = tmp.path().join("state");
    let src = tmp.path().join("detached.bin");
    let data = pattern_bytes(64 * 1024);
    fs::write(&src, &data).unwrap();

    // Send WITHOUT --wait while seg 0 PUT is paused; must return immediately with link + QR.
    let start = Instant::now();
    let sent = cli(&state)
        .env(
            "DBUS_SESSION_BUS_ADDRESS",
            "unix:path=/nonexistent-buraq-test-bus",
        )
        .env("BURAQ_PASSPHRASE", "detached-passphrase")
        .args([
            "send",
            "--no-clipboard",
            "--qr",
            "--passphrase",
            "--server",
            &srv.origin,
        ])
        .arg(&src)
        .output()
        .unwrap();
    assert!(
        sent.status.success(),
        "{}",
        String::from_utf8_lossy(&sent.stderr)
    );
    let link = String::from_utf8(sent.stdout).unwrap().trim().to_owned();
    let stderr = String::from_utf8(sent.stderr).unwrap();
    assert!(
        stderr.contains('▀') && stderr.contains('▄'),
        "expected QR code on stderr"
    );
    assert!(stderr.contains(buraq_client::saved_links::FALLBACK_NOTICE));
    let max_wait = if cfg!(debug_assertions) { 30 } else { 5 };
    assert!(start.elapsed() < Duration::from_secs(max_wait));
    let tid = parse_transfer_id(&link);
    assert_eq!(
        srv.state
            .transfers
            .lock()
            .unwrap()
            .get(&tid)
            .unwrap()
            .status,
        "uploading",
        "link must be returned before upload finishes"
    );

    // Background worker is now blocked on seg 0 PUT; release it and verify completion.
    srv.wait_put_started();
    srv.release_put();
    srv.wait_completed(&tid);

    // Detached worker must never write the QR code or share fragment to uploads.log.
    let worker_log = fs::read_to_string(state.join("uploads.log")).unwrap_or_default();
    assert!(!worker_log.contains('▀') && !worker_log.contains(link.split('#').nth(1).unwrap()));

    let out = tmp.path().join("detached_out.bin");
    let recv = receive_stdin(&state, &link, &out, Some("detached-passphrase"));
    assert!(
        recv.status.success(),
        "{}",
        String::from_utf8_lossy(&recv.stderr)
    );
    assert_eq!(fs::read(&out).unwrap(), data);

    let listed = cli(&state).arg("list").output().unwrap();
    assert!(listed.status.success());
    assert!(String::from_utf8_lossy(&listed.stderr).contains(&link));
    let saved = fs::read_to_string(state.join("saved-links.json")).unwrap();
    assert!(!saved.contains(link.split_once('#').unwrap().1));

    let closed = cli(&state).args(["burn", &link]).output().unwrap();
    assert!(closed.status.success());
    let saved: serde_json::Value =
        serde_json::from_slice(&fs::read(state.join("saved-links.json")).unwrap()).unwrap();
    assert!(saved["links"].as_object().unwrap().is_empty());
}

#[test]
fn slow_upload_of_one_piece_finishes_without_being_cut_off() {
    let srv = TestServer::start();
    srv.state.return_first_segment.store(true, Ordering::SeqCst);
    // A 28 MiB file goes up in pieces of 4, 8 and 16 MiB, and a file of 16 MiB or less in one.
    // The second piece holds 8 MiB. Read at 160 KiB a second it takes about 51 seconds: longer
    // than the 45 seconds the upload used to be cut off at, with bytes moving the whole time.
    *srv.state.slow_put_segment.lock().unwrap() = Some((1, 160 * 1024));
    let tmp = test_dir();
    let state = tmp.path().join("state");
    let src = tmp.path().join("slow.bin");
    let data = pattern_bytes(28 * 1024 * 1024);
    fs::write(&src, &data).unwrap();

    let started = Instant::now();
    let mut sender = cli(&state)
        .args(["send", "--wait", "--no-clipboard", "--server", &srv.origin])
        .arg(&src)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let finished = loop {
        if let Some(status) = sender.try_wait().unwrap() {
            break status;
        }
        if started.elapsed() > Duration::from_secs(150) {
            sender.kill().unwrap();
            panic!(
                "the upload did not finish; storage saw {} uploads of its pieces",
                srv.state.put_calls.load(Ordering::SeqCst)
            );
        }
        std::thread::sleep(Duration::from_millis(200));
    };
    let output = sender.wait_with_output().unwrap();
    assert!(
        finished.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(started.elapsed() > Duration::from_secs(45));
    let link = String::from_utf8(output.stdout).unwrap();
    let id = parse_transfer_id(link.trim());
    let pieces = {
        let transfers = srv.state.transfers.lock().unwrap();
        assert_eq!(transfers[&id].status, "completed");
        layout_of(&transfers[&id].envelope).segments().len()
    };
    assert_eq!(
        srv.state.put_calls.load(Ordering::SeqCst),
        pieces,
        "each piece goes to storage once: a piece still moving is never cut off and sent again"
    );
}

#[test]
fn parallel_upload_can_commit_the_second_piece_before_the_first() {
    let srv = TestServer::start();
    srv.state.return_first_segment.store(true, Ordering::SeqCst);
    *srv.state.pause_put_segment.lock().unwrap() = Some(0);
    let tmp = test_dir();
    let state = tmp.path().join("state");
    assert!(cli(&state).arg("list").output().unwrap().status.success());
    fs::write(state.join("uplink-bytes-per-second"), "1000000").unwrap();
    let src = tmp.path().join("parallel.bin");
    fs::File::create(&src)
        .unwrap()
        .set_len(21 * 1024 * 1024)
        .unwrap();

    let mut sender = cli(&state)
        .args(["send", "--wait", "--no-clipboard", "--server", &srv.origin])
        .arg(&src)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut link = String::new();
    BufReader::new(sender.stdout.take().unwrap())
        .read_line(&mut link)
        .unwrap();
    if link.trim().is_empty() {
        let output = sender.wait_with_output().unwrap();
        panic!(
            "sender did not return a link: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
    let id = parse_transfer_id(link.trim());
    srv.wait_put_started();
    // Both segment 1 and segment 2 must commit while segment 0 is still paused (no head-of-line stall).
    srv.wait_committed(&id, 1);
    srv.wait_committed(&id, 2);
    assert_eq!(
        *srv.state.presign_batches.lock().unwrap(),
        vec![vec![1, 2]],
        "segments inside the 6-piece lookahead should be batch-presigned once"
    );
    srv.release_put();
    let output = sender.wait_with_output().unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(srv.state.transfers.lock().unwrap()[&id].status, "completed");
}

#[test]
fn live_upload_while_downloading_over_sse() {
    let srv = TestServer::start();
    *srv.state.pause_put_segment.lock().unwrap() = Some(1);
    let tmp = test_dir();
    let state = tmp.path().join("state");
    // 21 MiB with adaptive native sizing gives 16 MiB segments (4 MiB, 16 MiB, 1 MiB).
    let data = pattern_bytes(21 * 1024 * 1024);
    let src = tmp.path().join("live.bin");
    fs::write(&src, &data).unwrap();

    let mut sender = cli(&state)
        .args(["send", "--wait", "--no-clipboard", "--server", &srv.origin])
        .arg(&src)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut link = String::new();
    BufReader::new(sender.stdout.take().unwrap())
        .read_line(&mut link)
        .unwrap();
    let link = link.trim().to_owned();
    let tid = parse_transfer_id(&link);

    // Wait for seg 0 committed and seg 1 paused in PUT.
    srv.wait_committed(&tid, 0);
    srv.wait_put_started();
    assert_eq!(
        srv.state.transfers.lock().unwrap()[&tid]
            .envelope
            .segment_size_mib,
        16
    );

    // Start receiver while upload is still in progress!
    let out = tmp.path().join("live_out.bin");
    let receiver = spawn_receive_stdin(&state, &link, &out);

    // Wait briefly for SSE to connect, then release seg 1 PUT.
    let deadline = Instant::now() + Duration::from_secs(10);
    while srv.state.sse_connections.load(Ordering::SeqCst) == 0 {
        assert!(
            Instant::now() < deadline,
            "receiver never opened SSE stream"
        );
        std::thread::sleep(Duration::from_millis(20));
    }
    srv.release_put();

    let send_out = sender.wait_with_output().unwrap();
    assert!(
        send_out.status.success(),
        "{}",
        String::from_utf8_lossy(&send_out.stderr)
    );
    let recv_out = receiver.wait_with_output().unwrap();
    assert!(
        recv_out.status.success(),
        "{}",
        String::from_utf8_lossy(&recv_out.stderr)
    );
    assert_eq!(fs::read(&out).unwrap(), data);
    assert!(
        srv.state
            .presign_batches
            .lock()
            .unwrap()
            .iter()
            .any(|b| b.len() > 1),
        "expected batch upload presign"
    );
}

#[test]
fn sse_unavailable_falls_back_to_polling() {
    let srv = TestServer::start();
    srv.state.disable_sse.store(true, Ordering::SeqCst);
    *srv.state.pause_put_segment.lock().unwrap() = Some(1);
    let tmp = test_dir();
    let state = tmp.path().join("state");
    // 17 MiB -> 2 segments (4 MiB + 13 MiB)
    let data = pattern_bytes(17 * 1024 * 1024);
    let src = tmp.path().join("poll.bin");
    fs::write(&src, &data).unwrap();

    let mut sender = cli(&state)
        .args(["send", "--wait", "--no-clipboard", "--server", &srv.origin])
        .arg(&src)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut link = String::new();
    BufReader::new(sender.stdout.take().unwrap())
        .read_line(&mut link)
        .unwrap();
    let link = link.trim().to_owned();
    let tid = parse_transfer_id(&link);

    srv.wait_committed(&tid, 0);
    srv.wait_put_started();

    let out = tmp.path().join("poll_out.bin");
    let receiver = spawn_receive_stdin(&state, &link, &out);
    std::thread::sleep(Duration::from_millis(300));
    srv.release_put();

    assert!(sender.wait_with_output().unwrap().status.success());
    let recv_out = receiver.wait_with_output().unwrap();
    assert!(
        recv_out.status.success(),
        "{}",
        String::from_utf8_lossy(&recv_out.stderr)
    );
    assert_eq!(fs::read(&out).unwrap(), data);
}

#[test]
fn burn_now_aborts_active_download_and_removes_state() {
    let srv = TestServer::start();
    *srv.state.pause_put_segment.lock().unwrap() = Some(1);
    let tmp = test_dir();
    let state = tmp.path().join("state");
    let out_dir = tmp.path().join("out");
    fs::create_dir(&out_dir).unwrap();
    let data = pattern_bytes(17 * 1024 * 1024);
    let src = tmp.path().join("burnable.bin");
    fs::write(&src, &data).unwrap();

    let mut sender = cli(&state)
        .args(["send", "--wait", "--no-clipboard", "--server", &srv.origin])
        .arg(&src)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut link = String::new();
    BufReader::new(sender.stdout.take().unwrap())
        .read_line(&mut link)
        .unwrap();
    let link = link.trim().to_owned();
    let tid = parse_transfer_id(&link);

    srv.wait_committed(&tid, 0);
    srv.wait_put_started();
    assert!(state.join(&tid).exists());

    let out = out_dir.join("burnable.bin");
    let receiver = spawn_receive_stdin(&state, &link, &out);
    let deadline = Instant::now() + Duration::from_secs(10);
    while srv.state.sse_connections.load(Ordering::SeqCst) == 0 {
        assert!(Instant::now() < deadline);
        std::thread::sleep(Duration::from_millis(20));
    }

    // Burn the transfer mid-download!
    let burn = cli(&state).args(["burn", &tid]).output().unwrap();
    assert!(
        burn.status.success(),
        "{}",
        String::from_utf8_lossy(&burn.stderr)
    );
    assert!(!state.join(&tid).exists());
    assert!(srv.state.deleted_ids.lock().unwrap().contains(&tid));

    // Receiver must error cleanly via SSE transfer_aborted and leave no output or temp files.
    let recv_out = receiver.wait_with_output().unwrap();
    assert!(!recv_out.status.success());
    assert!(!out.exists());
    assert_eq!(fs::read_dir(&out_dir).unwrap().count(), 0);

    srv.release_put();
    let _ = sender.wait_with_output();
}

#[test]
fn source_mutation_during_upload_aborts_and_deletes() {
    let srv = TestServer::start();
    *srv.state.pause_put_segment.lock().unwrap() = Some(0);
    let tmp = test_dir();
    let state = tmp.path().join("state");
    let data = pattern_bytes(17 * 1024 * 1024);
    let src = tmp.path().join("mutating.bin");
    fs::write(&src, &data).unwrap();

    let mut sender = cli(&state)
        .args(["send", "--wait", "--no-clipboard", "--server", &srv.origin])
        .arg(&src)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut link = String::new();
    BufReader::new(sender.stdout.take().unwrap())
        .read_line(&mut link)
        .unwrap();
    let tid = parse_transfer_id(link.trim());

    srv.wait_put_started();
    // Mutate the source file while segment 0 is uploading.
    fs::write(&src, b"changed mid-upload!").unwrap();
    srv.release_put();

    let send_out = sender.wait_with_output().unwrap();
    assert!(!send_out.status.success());
    assert!(srv.state.deleted_ids.lock().unwrap().contains(&tid));
    assert!(!state.join(&tid).exists());
}

#[test]
fn mid_segment_range_resume_and_upload_retries() {
    let srv = TestServer::start();
    srv.state.fail_put_once.lock().unwrap().insert(0);
    srv.state.fail_commit_once.lock().unwrap().insert(1);
    // Drop seg 0 download mid-way through frame 1 (after 1 complete frame + 500 bytes).
    srv.state
        .truncate_get_once
        .lock()
        .unwrap()
        .insert(0, CIPHER_FRAME_BYTES as usize + 500);

    let tmp = test_dir();
    let state = tmp.path().join("state");
    let data = pattern_bytes(17 * 1024 * 1024);
    let src = tmp.path().join("resumable.bin");
    fs::write(&src, &data).unwrap();

    let sent = cli(&state)
        .args(["send", "--wait", "--no-clipboard", "--server", &srv.origin])
        .arg(&src)
        .output()
        .unwrap();
    assert!(
        sent.status.success(),
        "{}",
        String::from_utf8_lossy(&sent.stderr)
    );
    assert!(srv.state.upload_status_calls.load(Ordering::SeqCst) >= 2);
    let link = String::from_utf8(sent.stdout).unwrap().trim().to_owned();

    let out = tmp.path().join("resumable_out.bin");
    let recv = receive_stdin(&state, &link, &out, None);
    assert!(
        recv.status.success(),
        "{}",
        String::from_utf8_lossy(&recv.stderr)
    );
    assert_eq!(fs::read(&out).unwrap(), data);
    let ranges = srv.state.range_headers.lock().unwrap().clone();
    assert!(
        ranges
            .iter()
            .any(|r| r.starts_with(&format!("bytes={CIPHER_FRAME_BYTES}-"))),
        "expected mid-segment range resume at frame 1, got {ranges:?}"
    );
}

#[test]
fn restarting_one_use_download_reuses_authenticated_prefix() {
    let srv = TestServer::start();
    let tmp = test_dir();
    let state = tmp.path().join("state");
    let data = pattern_bytes(17 * 1024 * 1024);
    let src = tmp.path().join("source.bin");
    fs::write(&src, &data).unwrap();
    let sent = cli(&state)
        .args([
            "send",
            "--wait",
            "--no-clipboard",
            "--burn-after-reading",
            "--server",
            &srv.origin,
        ])
        .arg(&src)
        .output()
        .unwrap();
    assert!(sent.status.success());
    let link = String::from_utf8(sent.stdout).unwrap();
    let out = tmp.path().join("received.bin");
    srv.state.pause_get.store(true, Ordering::SeqCst);
    let mut child = spawn_receive_stdin(&state, link.trim(), &out);
    let deadline = Instant::now() + Duration::from_secs(60);
    loop {
        let saved = fs::read_dir(&state)
            .unwrap()
            .flatten()
            .filter(|e| {
                e.file_name().to_string_lossy().starts_with("receive-")
                    && e.path().extension().is_some_and(|ext| ext == "json")
            })
            .any(|e| {
                let record: Option<serde_json::Value> = fs::read(e.path())
                    .ok()
                    .and_then(|bytes| serde_json::from_slice(&bytes).ok());
                record.is_some_and(|r| r["completed_frames"].as_u64().is_some_and(|n| n >= 4))
            });
        if saved {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "first segment was not checkpointed"
        );
        std::thread::sleep(Duration::from_millis(50));
    }
    child.kill().unwrap();
    child.wait().unwrap();
    assert!(!out.exists());
    srv.state.pause_get.store(false, Ordering::SeqCst);
    let resumed = receive_stdin(&state, link.trim(), &out, None);
    assert!(
        resumed.status.success(),
        "{}",
        String::from_utf8_lossy(&resumed.stderr)
    );
    assert_eq!(fs::read(out).unwrap(), data);
    assert_eq!(
        srv.state.transfers.lock().unwrap()[&parse_transfer_id(link.trim())].download_count,
        1
    );
}

#[test]
fn errors_burn_after_reading_and_account_burn() {
    let srv = TestServer::start();
    let tmp = test_dir();
    let state = tmp.path().join("state");
    let src = tmp.path().join("once.txt");
    fs::write(&src, b"burn after reading").unwrap();

    // 503 anonymous_paused
    srv.state.anonymous_paused.store(true, Ordering::SeqCst);
    let paused = cli(&state)
        .args(["send", "--wait", "--no-clipboard", "--server", &srv.origin])
        .arg(&src)
        .output()
        .unwrap();
    assert!(!paused.status.success());
    assert!(String::from_utf8_lossy(&paused.stderr).contains("anonymous_paused"));
    srv.state.anonymous_paused.store(false, Ordering::SeqCst);

    // --burn-after-reading sends max_downloads = 1
    let sent = cli(&state)
        .args([
            "send",
            "--wait",
            "--no-clipboard",
            "--burn-after-reading",
            "--server",
            &srv.origin,
        ])
        .arg(&src)
        .output()
        .unwrap();
    assert!(
        sent.status.success(),
        "{}",
        String::from_utf8_lossy(&sent.stderr)
    );
    assert_eq!(*srv.state.last_max_downloads.lock().unwrap(), Some(1));
    let link = String::from_utf8(sent.stdout).unwrap().trim().to_owned();

    // 429 transfer_busy includes Retry-After guidance
    srv.state.transfer_busy.store(true, Ordering::SeqCst);
    let busy = receive_stdin(&state, &link, &tmp.path().join("busy.txt"), None);
    assert!(!busy.status.success());
    let busy_err = String::from_utf8_lossy(&busy.stderr);
    assert!(busy_err.contains("busy") && busy_err.contains("20s"));
    srv.state.transfer_busy.store(false, Ordering::SeqCst);

    // First download succeeds; the second hits this mock's old-style 410 download limit, and the
    // CLI reports it like any link that is not found, without saying why.
    let first = receive_stdin(&state, &link, &tmp.path().join("first.txt"), None);
    assert!(first.status.success());
    let second = receive_stdin(&state, &link, &tmp.path().join("second.txt"), None);
    assert!(!second.status.success());
    let second_err = String::from_utf8_lossy(&second.stderr);
    assert!(second_err.contains("couldn’t find a transfer") && !second_err.contains("limit"));

    // Account-token burn from a different state directory without a local management record.
    let acct_state = tmp.path().join("acct_state");
    let other_state = tmp.path().join("other_state");
    let acct_sent = cli(&acct_state)
        .env("BURAQ_ACCOUNT_TOKEN", "acct-bearer-secret")
        .args(["send", "--wait", "--no-clipboard", "--server", &srv.origin])
        .arg(&src)
        .output()
        .unwrap();
    assert!(acct_sent.status.success());
    let acct_tid = parse_transfer_id(String::from_utf8(acct_sent.stdout).unwrap().trim());
    let acct_burn = cli(&other_state)
        .env("BURAQ_ACCOUNT_TOKEN", "acct-bearer-secret")
        .args(["burn", &acct_tid, "--server", &srv.origin])
        .output()
        .unwrap();
    assert!(
        acct_burn.status.success(),
        "{}",
        String::from_utf8_lossy(&acct_burn.stderr)
    );
    assert!(srv.state.deleted_ids.lock().unwrap().contains(&acct_tid));

    // A live session that doesn't own the transfer is not told it has ended, and a dead one is.
    for (token, expected) in [
        ("stranger-bearer-secret", "did not send that transfer"),
        ("dead-bearer-secret", "session has ended"),
    ] {
        let sent = cli(&acct_state)
            .args(["send", "--wait", "--no-clipboard", "--server", &srv.origin])
            .arg(&src)
            .output()
            .unwrap();
        let tid = parse_transfer_id(String::from_utf8(sent.stdout).unwrap().trim());
        let refused = cli(&other_state)
            .env("BURAQ_ACCOUNT_TOKEN", token)
            .args(["burn", "--server", &srv.origin, "--", &tid])
            .output()
            .unwrap();
        assert!(!refused.status.success());
        let stderr = String::from_utf8_lossy(&refused.stderr).to_lowercase();
        assert!(stderr.contains(expected), "{stderr}");
        assert!(!srv.state.deleted_ids.lock().unwrap().contains(&tid));
    }
}

#[test]
fn uses_server_defaults_and_lost_commit_causes_no_second_put() {
    let srv = TestServer::start();
    let tmp = test_dir();
    let state = tmp.path().join("state");
    let src = tmp.path().join("commit-once.bin");
    let data = pattern_bytes(256 * 1024);
    fs::write(&src, &data).unwrap();

    // First commit fails with 503 (transient/lost response): client must retry commit WITHOUT re-PUTting.
    srv.state.drop_commit_once.lock().unwrap().insert(0);

    let sent = cli(&state)
        .args(["send", "--wait", "--no-clipboard", "--server", &srv.origin])
        .arg(&src)
        .output()
        .unwrap();
    assert!(
        sent.status.success(),
        "{}",
        String::from_utf8_lossy(&sent.stderr)
    );
    assert_eq!(*srv.state.last_ttl_minutes.lock().unwrap(), Some(123));
    assert_eq!(*srv.state.last_max_downloads.lock().unwrap(), Some(9));
    assert_eq!(srv.state.put_calls.load(Ordering::SeqCst), 1);
    assert!(srv.state.commit_calls.load(Ordering::SeqCst) >= 2);
}

#[test]
fn persistent_upload_resume_verifies_source_and_refuses_mutation() {
    let srv = TestServer::start();
    let tmp = test_dir();
    let state = tmp.path().join("state");
    let src = tmp.path().join("resumable.bin");
    // 20 MiB -> 3 growing segments (4, 8 and 8 MiB).
    let data = pattern_bytes(20 * 1024 * 1024);
    fs::write(&src, &data).unwrap();

    *srv.state.pause_put_segment.lock().unwrap() = Some(1);
    let mut child = cli(&state)
        .args(["send", "--wait", "--no-clipboard", "--server", &srv.origin])
        .arg(&src)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();

    let mut link = String::new();
    let mut reader = BufReader::new(child.stdout.take().unwrap());
    reader.read_line(&mut link).unwrap();
    let link = link.trim().to_owned();
    let tid = parse_transfer_id(&link);

    // Wait until segment 0 is committed and segment 1 is paused mid-PUT, then kill the sender.
    srv.wait_committed(&tid, 0);
    srv.wait_put_started();
    let _ = child.kill();
    let _ = child.wait();
    srv.release_put();

    let puts_before_resume = srv.state.put_calls.load(Ordering::SeqCst);

    // 1. Mutate 1 byte in segment 0 (keeping exact same size!). Resume MUST fail with ZERO new PUTs.
    let mut tampered = data.clone();
    tampered[1234] ^= 0xff;
    fs::write(&src, &tampered).unwrap();

    let bad = cli(&state)
        .args(["resume", &tid, "--server", &srv.origin])
        .output()
        .unwrap();
    assert!(!bad.status.success(), "resume should refuse mutated source");
    assert_eq!(
        srv.state.put_calls.load(Ordering::SeqCst),
        puts_before_resume,
        "mutated source must cause zero PUTs"
    );

    // 2. Restore exact original bytes. Resume MUST succeed, uploading only what is uncommitted.
    fs::write(&src, &data).unwrap();
    let missing = {
        let transfers = srv.state.transfers.lock().unwrap();
        let rec = &transfers[&tid];
        assert_eq!(layout_of(&rec.envelope).segments().len(), 3);
        assert!(rec.committed.contains(&0) && !rec.committed.contains(&1));
        3 - rec.committed.len()
    };
    let good = cli(&state)
        .args(["resume", &tid, "--server", &srv.origin])
        .output()
        .unwrap();
    assert!(
        good.status.success(),
        "{}",
        String::from_utf8_lossy(&good.stderr)
    );
    assert_eq!(
        srv.state.put_calls.load(Ordering::SeqCst),
        puts_before_resume + missing,
        "resume should only upload the uncommitted segments"
    );

    // 3. Receive and verify exact bytes + immediate session release.
    let out = tmp.path().join("resumed-out.bin");
    let recv = receive_stdin(&state, &link, &out, None);
    assert!(
        recv.status.success(),
        "{}",
        String::from_utf8_lossy(&recv.stderr)
    );
    assert_eq!(fs::read(&out).unwrap(), data);
    assert_eq!(srv.state.finish_session_calls.load(Ordering::SeqCst), 1);
}

#[test]
fn blackhole_and_repeated_progress_making_drops_recover_cleanly() {
    let srv = TestServer::start();
    let tmp = test_dir();
    let state = tmp.path().join("state");
    let src = tmp.path().join("flaky.bin");
    // 10 MiB -> multiple 4-frame chunks, exercising parallel RangeReader + hedging + repeated drops.
    let data = pattern_bytes(10 * 1024 * 1024);
    fs::write(&src, &data).unwrap();

    let sent = cli(&state)
        .args([
            "send",
            "--wait",
            "--no-clipboard",
            "--max-downloads",
            "1",
            "--server",
            &srv.origin,
        ])
        .arg(&src)
        .output()
        .unwrap();
    assert!(
        sent.status.success(),
        "{}",
        String::from_utf8_lossy(&sent.stderr)
    );
    let link = String::from_utf8(sent.stdout).unwrap().trim().to_owned();
    let tid = parse_transfer_id(&link);

    // First GET connection blackholes for 30s (hedged reader must open a 2nd connection at 7s),
    // and every healthy connection drops after ~1.5 MiB (progress-making repeated drops).
    srv.state.blackhole_get_once.store(true, Ordering::SeqCst);
    srv.state
        .drop_every_get_bytes
        .store(1_500_000, Ordering::SeqCst);

    let out_dir = tmp.path().join("recv-dir");
    fs::create_dir(&out_dir).unwrap();
    let out = out_dir.join("flaky.bin");
    let recv = receive_stdin(&state, &link, &out, None);
    assert!(
        recv.status.success(),
        "{}",
        String::from_utf8_lossy(&recv.stderr)
    );
    assert_eq!(fs::read(&out).unwrap(), data);
    assert_eq!(srv.state.transfers.lock().unwrap()[&tid].download_count, 1);
    assert_eq!(srv.state.finish_session_calls.load(Ordering::SeqCst), 1);
    // Zero leftover .part files beside destination after zero-copy atomic publish.
    let entries: Vec<_> = fs::read_dir(&out_dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(entries, vec!["flaky.bin".to_owned()]);
}

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
use crate::{
    Cancel, Progress,
    http::{self, Api, json, send},
};
use anyhow::{Result, bail, ensure};
use buraq_protocol::{Event, SegmentSpec, TransferInfo, TransferStatus};
use reqwest::{StatusCode, header};
use std::{
    collections::BTreeSet,
    io::{self, BufRead},
    sync::{Arc, Condvar, Mutex},
    time::{Duration, Instant},
};
use zeroize::Zeroizing;

const MAX_SSE_LINE_BYTES: usize = 16 * 1024;
const MAX_SSE_DATA_BYTES: usize = 64 * 1024;
const POLL_INTERVAL: Duration = Duration::from_secs(6);
const SSE_RECONCILE_INTERVAL: Duration = Duration::from_secs(30);
const SSE_HEARTBEAT_TIMEOUT: Duration = Duration::from_secs(35);
const CANCEL_CHECK: Duration = Duration::from_millis(400);

struct EdgeSnapshot {
    segment_index: u16,
    segment_bytes: u64,
    in_flight_bytes: u64,
    bytes_per_sec: u64,
    committed_at_edge: BTreeSet<u16>,
}

struct State {
    committed: BTreeSet<u16>,
    completed: bool,
    aborted: bool,
    sse_connected: bool,
    sender_stalled: bool,
    sender_edge: Option<EdgeSnapshot>,
    poll_now: bool,
    stop: bool,
}

pub struct Monitor {
    token: Zeroizing<String>,
    shared: Arc<(Mutex<State>, Condvar)>,
    cancel: Cancel,
    task: tokio::task::JoinHandle<()>,
}

impl Monitor {
    pub fn start(
        api: &Api,
        root: String,
        session_token: Zeroizing<String>,
        initial: &TransferInfo,
        cancel: Cancel,
    ) -> Self {
        let state = State {
            committed: initial.committed_segments.iter().copied().collect(),
            completed: matches!(initial.status, TransferStatus::Completed),
            aborted: !is_active(&initial.status),
            sse_connected: false,
            sender_stalled: false,
            sender_edge: None,
            poll_now: false,
            stop: false,
        };
        let shared = Arc::new((Mutex::new(state), Condvar::new()));
        let bg = Arc::clone(&shared);
        let client = api.sse_async.clone();
        let url = format!("{root}/events");
        let token = session_token.clone();
        let cancel_bg = cancel.clone();
        let task = api
            .runtime
            .spawn(sse_loop(client, url, session_token, bg, cancel_bg));
        Self {
            shared,
            cancel,
            token,
            task,
        }
    }

    /// Fails if the person cancelled or the link stopped working.
    pub fn check_aborted(&self) -> Result<()> {
        self.cancel.check()?;
        let state = self.shared.0.lock().unwrap();
        ensure!(
            !state.aborted,
            "this link stopped working. Ask the sender for a new one"
        );
        Ok(())
    }

    pub fn is_committed(&self, index: u16) -> bool {
        self.shared.0.lock().unwrap().committed.contains(&index)
    }

    pub fn snapshot_committed(&self) -> BTreeSet<u16> {
        self.shared.0.lock().unwrap().committed.clone()
    }

    pub fn sender_edge_bytes(
        &self,
        specs: &[SegmentSpec],
        total_plain: u64,
    ) -> Option<crate::SenderEdge> {
        let state = self.shared.0.lock().unwrap();
        let total_enc: u64 = specs.iter().map(|s| s.ciphertext_len).sum();
        if total_enc == 0 {
            return None;
        }
        let plain_of =
            |enc: u64| ((enc as f64 / total_enc as f64) * total_plain as f64).round() as u64;
        // The lowest piece not up yet is the one a receiver following along waits for.
        let next_piece_left = specs
            .iter()
            .enumerate()
            .find(|(idx, _)| !state.committed.contains(&(*idx as u16)))
            .map(|(idx, spec)| {
                let done = match &state.sender_edge {
                    Some(edge) if usize::from(edge.segment_index) == idx => {
                        edge.segment_bytes.min(spec.ciphertext_len)
                    }
                    _ => 0,
                };
                plain_of(spec.ciphertext_len - done)
            });
        let ready_bytes: u64 = state
            .committed
            .iter()
            .filter_map(|&idx| specs.get(usize::from(idx)).map(|s| s.ciphertext_len))
            .sum();
        let mut enc_bytes = ready_bytes;
        let mut bytes_per_sec = 0u64;
        if let Some(edge) = &state.sender_edge {
            bytes_per_sec = edge.bytes_per_sec;
            let in_flight = if edge.in_flight_bytes > 0 {
                // Subtract pieces that committed after this beat so in-flight bytes are not counted twice.
                let newly_committed: u64 = state
                    .committed
                    .difference(&edge.committed_at_edge)
                    .filter_map(|&idx| specs.get(usize::from(idx)).map(|s| s.ciphertext_len))
                    .sum();
                edge.in_flight_bytes.saturating_sub(newly_committed)
            } else if !state.committed.contains(&edge.segment_index)
                && let Some(spec) = specs.get(usize::from(edge.segment_index))
            {
                edge.segment_bytes.min(spec.ciphertext_len)
            } else {
                0
            };
            enc_bytes = enc_bytes.saturating_add(in_flight).min(total_enc);
        }
        if enc_bytes == 0 && bytes_per_sec == 0 {
            return None;
        }
        Some(crate::SenderEdge {
            uploaded: plain_of(enc_bytes).min(total_plain),
            ready: plain_of(ready_bytes).min(total_plain),
            next_piece_left,
            bytes_per_sec,
        })
    }

    /// Waits until at least one segment in `wanted` is committed, reporting live sender presence
    /// and distinguishing receiver reconnects from sender silence.
    pub fn wait_for_any(
        &self,
        api: &Api,
        root: &str,
        wanted: &BTreeSet<u16>,
        specs: &[SegmentSpec],
        total_plain: u64,
        progress: &dyn Progress,
    ) -> Result<BTreeSet<u16>> {
        let mut previous_label = "";
        let mut last_poll = Instant::now();
        let mut retry_epoch = self.cancel.retry_epoch();
        loop {
            self.cancel.check()?;
            if let Some(edge) = self.sender_edge_bytes(specs, total_plain) {
                progress.sender_edge(edge);
            }
            let current_epoch = self.cancel.retry_epoch();
            let manual_retry = current_epoch != retry_epoch;
            if manual_retry {
                retry_epoch = current_epoch;
            }
            let need_poll = {
                let mut state = self.shared.0.lock().unwrap();
                ensure!(
                    !state.aborted,
                    "this link stopped working. Ask the sender for a new one"
                );
                let ready: BTreeSet<u16> = wanted.intersection(&state.committed).copied().collect();
                if !ready.is_empty() {
                    return Ok(ready);
                }
                ensure!(!state.completed, "completed transfer has a missing segment");
                let label = if state.sender_stalled {
                    "Waiting for sender"
                } else {
                    "Following live upload"
                };
                if previous_label != label {
                    progress.activity(label);
                    previous_label = label;
                }
                if manual_retry || state.poll_now {
                    state.poll_now = false;
                    true
                } else {
                    let interval = if state.sse_connected {
                        SSE_RECONCILE_INTERVAL
                    } else {
                        POLL_INTERVAL
                    };
                    let elapsed = last_poll.elapsed();
                    if elapsed >= interval {
                        true
                    } else {
                        let wait = interval - elapsed;
                        let (guard, _) = self
                            .shared
                            .1
                            .wait_timeout(state, wait.min(CANCEL_CHECK))
                            .unwrap();
                        state = guard;
                        ensure!(
                            !state.aborted,
                            "this link stopped working. Ask the sender for a new one"
                        );
                        let ready: BTreeSet<u16> =
                            wanted.intersection(&state.committed).copied().collect();
                        if !ready.is_empty() {
                            return Ok(ready);
                        }
                        if state.poll_now {
                            state.poll_now = false;
                            true
                        } else {
                            last_poll.elapsed() >= interval
                        }
                    }
                }
            };
            if need_poll {
                self.poll_once(api, root, Some(progress))?;
                last_poll = Instant::now();
                previous_label = "";
            }
        }
    }

    pub fn wait_for_segment(
        &self,
        api: &Api,
        root: &str,
        index: u16,
        progress: &dyn Progress,
    ) -> Result<()> {
        let mut wanted = BTreeSet::new();
        wanted.insert(index);
        self.wait_for_any(api, root, &wanted, &[], 0, progress)?;
        Ok(())
    }

    pub fn wait_for_completion(
        &self,
        api: &Api,
        root: &str,
        progress: Option<&dyn Progress>,
    ) -> Result<()> {
        let mut last_poll = Instant::now();
        let mut retry_epoch = self.cancel.retry_epoch();
        loop {
            self.cancel.check()?;
            let current_epoch = self.cancel.retry_epoch();
            let manual_retry = current_epoch != retry_epoch;
            if manual_retry {
                retry_epoch = current_epoch;
            }
            let need_poll = {
                let mut state = self.shared.0.lock().unwrap();
                ensure!(
                    !state.aborted,
                    "this link stopped working. Ask the sender for a new one"
                );
                if state.completed {
                    break;
                }
                if manual_retry || state.poll_now {
                    state.poll_now = false;
                    true
                } else {
                    let interval = if state.sse_connected {
                        SSE_RECONCILE_INTERVAL
                    } else {
                        POLL_INTERVAL
                    };
                    let elapsed = last_poll.elapsed();
                    if elapsed >= interval {
                        true
                    } else {
                        let wait = interval - elapsed;
                        let (guard, _) = self
                            .shared
                            .1
                            .wait_timeout(state, wait.min(CANCEL_CHECK))
                            .unwrap();
                        state = guard;
                        ensure!(
                            !state.aborted,
                            "this link stopped working. Ask the sender for a new one"
                        );
                        if state.completed {
                            break;
                        }
                        if state.poll_now {
                            state.poll_now = false;
                            true
                        } else {
                            last_poll.elapsed() >= interval
                        }
                    }
                }
            };
            if need_poll {
                self.poll_once(api, root, progress)?;
                last_poll = Instant::now();
            }
        }
        // Always confirm terminal status with a fresh server check before publishing.
        let latest = self.refresh(api, root, progress)?;
        ensure!(
            matches!(latest.status, TransferStatus::Completed),
            "this link stopped working. Ask the sender for a new one"
        );
        Ok(())
    }

    fn refresh(
        &self,
        api: &Api,
        root: &str,
        progress: Option<&dyn Progress>,
    ) -> Result<TransferInfo> {
        http::patient_with(
            &self.cancel,
            || {
                if let Some(p) = progress {
                    p.activity("Reconnecting");
                }
            },
            || {
                self.check_aborted()?;
                json(send(
                    api.http.get(root).bearer_auth(self.token.as_str()),
                    false,
                )?)
            },
        )
    }

    fn poll_once(&self, api: &Api, root: &str, progress: Option<&dyn Progress>) -> Result<()> {
        let info = self.refresh(api, root, progress)?;
        let active = is_active(&info.status);
        let mut state = self.shared.0.lock().unwrap();
        state.committed.extend(info.committed_segments);
        if matches!(info.status, TransferStatus::Completed) {
            state.completed = true;
        }
        if !active {
            state.aborted = true;
        }
        self.shared.1.notify_all();
        ensure!(
            active,
            "this link stopped working. Ask the sender for a new one"
        );
        Ok(())
    }
}

impl Drop for Monitor {
    fn drop(&mut self) {
        self.task.abort();
        let mut state = self.shared.0.lock().unwrap();
        state.stop = true;
        self.shared.1.notify_all();
    }
}

pub fn fetch_info(api: &Api, root: &str) -> Result<TransferInfo> {
    json(send(api.http.get(root), true)?)
}

pub fn is_active(status: &TransferStatus) -> bool {
    matches!(
        status,
        TransferStatus::Uploading | TransferStatus::Completed
    )
}

struct SseParser {
    line: Vec<u8>,
    data: String,
}
impl SseParser {
    fn new() -> Self {
        Self {
            line: Vec::new(),
            data: String::new(),
        }
    }
    fn push(&mut self, bytes: &[u8]) -> Result<Vec<Event>> {
        let mut events = Vec::new();
        for &b in bytes {
            if b == b'\n' {
                self.finish_line(&mut events)?;
            } else {
                if self.line.len() >= MAX_SSE_LINE_BYTES {
                    bail!("SSE line too large");
                }
                self.line.push(b);
            }
        }
        Ok(events)
    }
    fn finish_line(&mut self, events: &mut Vec<Event>) -> Result<()> {
        let line = std::str::from_utf8(&self.line)?.trim_end_matches('\r');
        if line.is_empty() {
            if !self.data.is_empty() {
                events.push(serde_json::from_str(&self.data)?);
                self.data.clear();
            }
        } else if !line.starts_with(':')
            && let Some(rest) = line.strip_prefix("data:")
        {
            let value = rest.strip_prefix(' ').unwrap_or(rest);
            if !self.data.is_empty() {
                self.data.push('\n');
            }
            if self.data.len() + value.len() > MAX_SSE_DATA_BYTES {
                bail!("SSE event too large");
            }
            self.data.push_str(value);
        }
        self.line.clear();
        Ok(())
    }
}

async fn sse_loop(
    client: reqwest::Client,
    url: String,
    token: Zeroizing<String>,
    shared: Arc<(Mutex<State>, Condvar)>,
    cancel: Cancel,
) {
    let mut backoff_secs = 1u64;
    loop {
        {
            let state = shared.0.lock().unwrap();
            if state.stop || state.aborted || cancel.is_cancelled() {
                return;
            }
        }
        let connect = tokio::select! {
            biased;
            _ = cancel.cancelled_async() => return,
            res = tokio::time::timeout(
                Duration::from_secs(15),
                client
                    .get(&url)
                    .bearer_auth(token.as_str())
                    .header(header::ACCEPT, "text/event-stream")
                    .send(),
            ) => res,
        };
        match connect {
            Ok(Ok(mut resp)) if resp.status() == StatusCode::OK => {
                backoff_secs = 1;
                {
                    let mut state = shared.0.lock().unwrap();
                    if state.stop || state.aborted {
                        return;
                    }
                    state.sse_connected = true;
                    shared.1.notify_all();
                }
                let mut parser = SseParser::new();
                let mut terminal = false;
                loop {
                    let chunk = tokio::select! {
                        biased;
                        _ = cancel.cancelled_async() => return,
                        res = tokio::time::timeout(SSE_HEARTBEAT_TIMEOUT, resp.chunk()) => res,
                    };
                    let Ok(Ok(Some(bytes))) = chunk else {
                        break;
                    };
                    let Ok(events) = parser.push(&bytes) else {
                        break;
                    };
                    if !events.is_empty() {
                        let mut state = shared.0.lock().unwrap();
                        for event in events {
                            match event {
                                Event::SegmentReady { segment_index } => {
                                    state.committed.insert(segment_index);
                                }
                                Event::TransferCompleted => {
                                    state.completed = true;
                                }
                                Event::SenderEdge {
                                    segment_index,
                                    segment_bytes,
                                    in_flight_bytes,
                                    bytes_per_sec,
                                } => {
                                    state.sender_stalled = false;
                                    state.sender_edge = Some(EdgeSnapshot {
                                        segment_index,
                                        segment_bytes,
                                        in_flight_bytes,
                                        bytes_per_sec,
                                        committed_at_edge: state.committed.clone(),
                                    });
                                }
                                Event::SenderResumed => {
                                    state.sender_stalled = false;
                                }
                                Event::SenderStalled => {
                                    state.sender_stalled = true;
                                }
                                Event::TransferAborted => {
                                    state.aborted = true;
                                    terminal = true;
                                }
                            }
                        }
                        shared.1.notify_all();
                        if state.stop || terminal {
                            return;
                        }
                    }
                }
                let mut state = shared.0.lock().unwrap();
                state.sse_connected = false;
                shared.1.notify_all();
                if state.stop || state.aborted {
                    return;
                }
            }
            Ok(Ok(resp))
                if matches!(
                    resp.status(),
                    StatusCode::UNAUTHORIZED | StatusCode::NOT_FOUND | StatusCode::GONE
                ) =>
            {
                let mut state = shared.0.lock().unwrap();
                state.sse_connected = false;
                state.poll_now = true;
                shared.1.notify_all();
                return;
            }
            _ => {
                let mut state = shared.0.lock().unwrap();
                state.sse_connected = false;
                shared.1.notify_all();
            }
        }
        if shared.0.lock().unwrap().stop || shared.0.lock().unwrap().aborted {
            return;
        }
        if cancel
            .wait_async(Duration::from_secs(backoff_secs))
            .await
            .is_err()
        {
            return;
        }
        backoff_secs = (backoff_secs * 2).min(15);
    }
}

fn read_bounded_line(reader: &mut impl BufRead, out: &mut Vec<u8>) -> io::Result<usize> {
    out.clear();
    let mut total = 0;
    loop {
        let available = reader.fill_buf()?;
        if available.is_empty() {
            return Ok(total);
        }
        let newline = available.iter().position(|&b| b == b'\n');
        let take = newline.map_or(available.len(), |i| i + 1);
        if total + take > MAX_SSE_LINE_BYTES {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "SSE line too large",
            ));
        }
        out.extend_from_slice(&available[..take]);
        reader.consume(take);
        total += take;
        if newline.is_some() {
            return Ok(total);
        }
    }
}

#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn read_sse_event(reader: &mut impl BufRead) -> Result<Option<Event>> {
    let mut raw = Vec::new();
    let mut data = String::new();
    loop {
        let n = read_bounded_line(reader, &mut raw)?;
        if n == 0 {
            if data.is_empty() {
                return Ok(None);
            }
            return Ok(Some(serde_json::from_str(&data)?));
        }
        let line = std::str::from_utf8(&raw)?.trim_end_matches(['\r', '\n']);
        if line.is_empty() {
            if !data.is_empty() {
                let event: Event = serde_json::from_str(&data)?;
                return Ok(Some(event));
            }
            continue;
        }
        if line.starts_with(':') {
            continue;
        }
        if let Some(rest) = line.strip_prefix("data:") {
            let value = rest.strip_prefix(' ').unwrap_or(rest);
            if !data.is_empty() {
                data.push('\n');
            }
            if data.len() + value.len() > MAX_SSE_DATA_BYTES {
                bail!("SSE event too large");
            }
            data.push_str(value);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_sse_events_and_ignores_heartbeats() {
        let stream = concat!(
            ": heartbeat\n\n",
            "event: segment_ready\n",
            "data: {\"event\":\"segment_ready\",\"segment_index\":0}\n\n",
            ": keepalive\r\n\r\n",
            "event: segment_ready\r\n",
            "data: {\"event\":\"segment_ready\",\r\n",
            "data: \"segment_index\":1}\r\n\r\n",
            "event: sender_edge\n",
            "data: {\"event\":\"sender_edge\",\"segment_index\":1,\"segment_bytes\":4096,\"in_flight_bytes\":8192,\"bytes_per_sec\":1250000}\n\n",
            "event: transfer_completed\n",
            "data: {\"event\":\"transfer_completed\"}\n\n",
            "event: transfer_aborted\n",
            "data: {\"event\":\"transfer_aborted\"}\n\n",
        );
        let mut cursor = io::Cursor::new(stream.as_bytes());
        assert!(matches!(
            read_sse_event(&mut cursor).unwrap(),
            Some(Event::SegmentReady { segment_index: 0 })
        ));
        assert!(matches!(
            read_sse_event(&mut cursor).unwrap(),
            Some(Event::SegmentReady { segment_index: 1 })
        ));
        assert!(matches!(
            read_sse_event(&mut cursor).unwrap(),
            Some(Event::SenderEdge {
                segment_index: 1,
                segment_bytes: 4096,
                in_flight_bytes: 8192,
                bytes_per_sec: 1_250_000,
            })
        ));
        assert!(matches!(
            read_sse_event(&mut cursor).unwrap(),
            Some(Event::TransferCompleted)
        ));
        assert!(matches!(
            read_sse_event(&mut cursor).unwrap(),
            Some(Event::TransferAborted)
        ));
        assert!(read_sse_event(&mut cursor).unwrap().is_none());

        // Async chunk parser handles irregular chunk splits too.
        let mut parser = SseParser::new();
        let mut parsed = Vec::new();
        for piece in stream.as_bytes().chunks(7) {
            parsed.extend(parser.push(piece).unwrap());
        }
        assert_eq!(parsed.len(), 5);
    }

    #[test]
    fn rejects_oversized_sse_lines() {
        let huge = format!("data: {}\n\n", "a".repeat(MAX_SSE_LINE_BYTES + 10));
        let mut cursor = io::Cursor::new(huge.as_bytes());
        assert!(read_sse_event(&mut cursor).is_err());
    }
}

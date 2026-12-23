// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! The part of Buraq every client shares: talking to the API, encrypting on the way out and in,
//! and the records this computer keeps. The command line and the desktop app are both thin
//! layers over it, so a fix here reaches both.

#![deny(unsafe_code)]

pub mod auth;
pub mod awake;
pub mod backup;
mod checkpoint;
mod download_mark;
pub mod events;
pub mod host;
pub mod http;
pub mod inbox;
pub mod links;
pub mod nearby;
pub mod payload;
mod range_reader;
pub mod receive;
pub mod release;
pub mod saved_links;
pub mod send;
pub mod session;
pub mod state;
pub mod tls;
pub mod upload_checkpoint;
pub mod verify;
#[cfg(windows)]
pub mod win;

use std::{
    sync::{
        Arc, Condvar, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

/// Where a transfer reports how far it has got. Called from several threads at once.
pub trait Progress: Send + Sync {
    /// The transfer knows how many bytes it will move.
    fn start(&self, _total: u64) {}
    /// Bytes moved so far. Can go down when a failed piece is sent again.
    fn set(&self, done: u64);
    fn activity(&self, _label: &'static str) {}
    /// How far the sender has uploaded during a live transfer.
    fn sender_edge(&self, _edge: SenderEdge) {}
}

/// Where the sender stands during a live transfer, in plaintext-proportional bytes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SenderEdge {
    /// How much of the file the sender has uploaded, counting the pieces in progress.
    pub uploaded: u64,
    /// How much is in finished pieces, which a receiver can download now.
    pub ready: u64,
    /// How much of the next piece the receiver still needs is not uploaded yet. `None` once
    /// every piece is up.
    pub next_piece_left: Option<u64>,
    /// Sender's reported upload speed in bytes a second, or 0 when not yet measured.
    pub bytes_per_sec: u64,
}

/// Progress nobody watches.
pub struct Quiet;
impl Progress for Quiet {
    fn set(&self, _done: u64) {}
}

#[derive(Default)]
struct CancelInner {
    cancelled: AtomicBool,
    retry_epoch: AtomicU64,
    lock: Mutex<()>,
    cond: Condvar,
    async_wake: tokio::sync::Notify,
}

/// A switch the person can flip to stop a transfer or wake a retry immediately. Clones share it.
#[derive(Clone, Default)]
pub struct Cancel(Arc<CancelInner>);
impl Cancel {
    pub fn new() -> Self {
        Self::default()
    }
    pub fn cancel(&self) {
        self.0.cancelled.store(true, Ordering::Release);
        let _g = self.0.lock.lock().expect("cancel lock");
        self.0.cond.notify_all();
        self.0.async_wake.notify_waiters();
    }
    /// Wakes any backoff sleep right away so a manual "Retry now" does not wait out its timer.
    pub fn retry_now(&self) {
        self.0.retry_epoch.fetch_add(1, Ordering::Release);
        let _g = self.0.lock.lock().expect("cancel lock");
        self.0.cond.notify_all();
        self.0.async_wake.notify_waiters();
    }
    pub fn retry_epoch(&self) -> u64 {
        self.0.retry_epoch.load(Ordering::Acquire)
    }
    pub fn is_cancelled(&self) -> bool {
        self.0.cancelled.load(Ordering::Acquire)
    }
    pub(crate) fn wait(&self, seconds: u64) -> anyhow::Result<()> {
        self.wait_duration(Duration::from_secs(seconds))
    }
    pub(crate) fn wait_duration(&self, duration: Duration) -> anyhow::Result<()> {
        self.check()?;
        let epoch = self.retry_epoch();
        let deadline = Instant::now() + duration;
        let mut guard = self.0.lock.lock().expect("cancel lock");
        loop {
            self.check()?;
            if self.retry_epoch() != epoch {
                return Ok(());
            }
            let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                return Ok(());
            };
            let (g, _) = self
                .0
                .cond
                .wait_timeout(guard, remaining)
                .expect("cancel wait");
            guard = g;
        }
    }
    pub(crate) async fn wait_async(&self, duration: Duration) -> anyhow::Result<()> {
        self.check()?;
        let epoch = self.retry_epoch();
        let deadline = tokio::time::Instant::now() + duration;
        loop {
            let notified = self.0.async_wake.notified();
            self.check()?;
            if self.retry_epoch() != epoch {
                return Ok(());
            }
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                return Ok(());
            }
            if tokio::time::timeout(remaining, notified).await.is_err() {
                self.check()?;
                return Ok(());
            }
        }
    }
    pub(crate) async fn cancelled_async(&self) {
        loop {
            let notified = self.0.async_wake.notified();
            if self.is_cancelled() {
                return;
            }
            notified.await;
        }
    }
    /// Forwards both cancellation and `retry_now` wakes from `self` into `child` until either
    /// handle is cancelled. Internal fatal cancels on `child` do not affect `self`.
    pub(crate) async fn forward_to(&self, child: &Cancel) {
        let mut last_epoch = self.retry_epoch();
        loop {
            let parent_wake = self.0.async_wake.notified();
            let child_wake = child.0.async_wake.notified();
            if self.is_cancelled() {
                child.cancel();
                return;
            }
            if child.is_cancelled() {
                return;
            }
            let epoch = self.retry_epoch();
            if epoch != last_epoch {
                last_epoch = epoch;
                child.retry_now();
            }
            tokio::select! {
                _ = parent_wake => {}
                _ = child_wake => {}
            }
        }
    }
    /// Fails with [`Cancelled`] once the switch is flipped.
    pub fn check(&self) -> anyhow::Result<()> {
        if self.is_cancelled() {
            Err(Cancelled.into())
        } else {
            Ok(())
        }
    }
}

/// The person stopped the transfer.
#[derive(Debug)]
pub struct Cancelled;
impl std::fmt::Display for Cancelled {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("cancelled")
    }
}
impl std::error::Error for Cancelled {}

/// True when `error` came from the person stopping the transfer.
pub fn cancelled(error: &anyhow::Error) -> bool {
    error.chain().any(|cause| cause.is::<Cancelled>())
}

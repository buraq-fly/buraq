// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! What the app holds while it runs. The engine keeps private records and encrypted links on disk.

use buraq_client::{Cancel, http, payload::Payload, receive::Found, receive::Unlocked};
use serde::Serialize;
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
};

/// The API this build talks to. A build for another server sets BURAQ_DEFAULT_SERVER, and
/// BURAQ_SERVER overrides it at run time (local development).
const DEFAULT_SERVER: &str = match option_env!("BURAQ_DEFAULT_SERVER") {
    Some(server) => server,
    None => "http://api.buraq.localhost",
};

pub struct App {
    pub records: buraq_client::state::StateDir,
    pub server: String,
    next: AtomicU64,
    pub jobs: Mutex<HashMap<u64, Job>>,
    pub chosen: Mutex<HashMap<u64, Arc<Payload>>>,
    pub found: Mutex<HashMap<u64, Arc<Opening>>>,
    pub saved_links_access: Mutex<Option<buraq_client::saved_links::Access>>,
    /// What arrived before the window was ready to hear it.
    pub pending: Mutex<Vec<Arrival>>,
    pub sign_in: Mutex<Option<Cancel>>,
    pub inbox_cancel: Mutex<Option<Cancel>>,
    pub inbox_registration: Mutex<()>,
    pub inbox_enrollment: Mutex<Option<Cancel>>,
    pub inbox_visible: std::sync::atomic::AtomicBool,
    pub inbox_menu: Mutex<Option<tauri::menu::MenuItem<tauri::Wry>>>,
    /// Holds off system sleep while anything is moving.
    pub awake: crate::awake::Awake,
    /// Files served to the network, by the job (ticket) they belong to.
    pub nearby: Mutex<HashMap<u64, crate::nearby::Serving>>,
    /// Tickets closed before their nearby code was ready.
    pub nearby_stopped: Mutex<std::collections::HashSet<u64>>,
    /// Senders found for a typed code, waiting for the person to save.
    pub nearby_incoming: Mutex<HashMap<u64, buraq_client::nearby::Incoming>>,
    pub nearby_finding: Mutex<Option<Cancel>>,
    /// Per-job `(done, total)` bytes for aggregate taskbar progress across concurrent transfers.
    pub taskbar_progress: Mutex<HashMap<u64, (u64, u64)>>,
}

/// A transfer in flight.
pub struct Job {
    pub cancel: Cancel,
}

/// A link being received: looked up, and unlocked once the passphrase fits.
pub struct Opening {
    pub found: Found,
    pub unlocked: Mutex<Option<Arc<Unlocked>>>,
}

/// Something handed to the app from outside: files to send, or a link to receive.
#[derive(Clone, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Arrival {
    Send { paths: Vec<PathBuf> },
    Receive { link: String },
}

impl App {
    pub fn open() -> anyhow::Result<Self> {
        let server = std::env::var("BURAQ_SERVER")
            .ok()
            .filter(|server| !server.is_empty())
            .unwrap_or_else(|| DEFAULT_SERVER.to_owned());
        Ok(Self {
            records: buraq_client::state::StateDir::open_desktop()?,
            server: http::origin(&server)?,
            next: AtomicU64::new(1),
            jobs: Mutex::default(),
            chosen: Mutex::default(),
            found: Mutex::default(),
            saved_links_access: Mutex::default(),
            pending: Mutex::default(),
            sign_in: Mutex::default(),
            inbox_cancel: Mutex::default(),
            inbox_registration: Mutex::default(),
            inbox_enrollment: Mutex::default(),
            inbox_visible: Default::default(),
            inbox_menu: Mutex::default(),
            awake: crate::awake::Awake::new(),
            nearby: Mutex::default(),
            nearby_stopped: Mutex::default(),
            nearby_incoming: Mutex::default(),
            nearby_finding: Mutex::default(),
            taskbar_progress: Mutex::default(),
        })
    }
    /// Starts tracking a transfer; the computer stays awake until the last one ends.
    pub fn track(&self, cancel: Cancel) -> u64 {
        let job = self.next_id();
        let mut jobs = self.jobs.lock().expect("jobs");
        jobs.insert(job, Job { cancel });
        self.awake.set(true);
        job
    }
    /// Stops tracking a transfer. Returns whether any are left.
    pub fn untrack(&self, job: u64) -> bool {
        let mut jobs = self.jobs.lock().expect("jobs");
        jobs.remove(&job);
        let busy = !jobs.is_empty();
        self.awake.set(busy);
        busy
    }
    pub fn next_id(&self) -> u64 {
        self.next.fetch_add(1, Ordering::Relaxed)
    }
    /// A transfer is running, so the app should not go away.
    pub fn busy(&self) -> bool {
        !self.jobs.lock().expect("jobs").is_empty()
    }
    pub fn api(&self) -> anyhow::Result<http::Api> {
        http::Api::new(self.server.clone())
    }
}

/// An error as the window shows it: what happened, and what to do about it.
#[derive(Serialize, Debug, Clone)]
pub struct Problem {
    pub message: String,
    pub hint: Option<String>,
    /// The person stopped it; nothing to report.
    pub cancelled: bool,
    /// The passphrase did not fit; ask again.
    pub passphrase: bool,
    /// The link does not lead to a transfer, for whatever reason (it never says which).
    pub missing: bool,
}

impl From<anyhow::Error> for Problem {
    fn from(error: anyhow::Error) -> Self {
        let message = format!("{error}");
        Self {
            // Messages are written lower case for the terminal; the window starts sentences.
            message: sentence(&message),
            hint: http::hint(&error),
            cancelled: buraq_client::cancelled(&error),
            passphrase: buraq_client::receive::wrong_passphrase(&error),
            missing: error
                .chain()
                .any(|cause| cause.to_string() == http::LINK_NOT_FOUND),
        }
    }
}

impl From<String> for Problem {
    fn from(message: String) -> Self {
        anyhow::Error::msg(message).into()
    }
}

/// Starts a message with a capital letter and ends it with a full stop.
fn sentence(text: &str) -> String {
    let mut chars = text.chars();
    let mut out = match chars.next() {
        Some(first) => first.to_uppercase().chain(chars).collect::<String>(),
        None => return String::new(),
    };
    if !out.ends_with(['.', '!', '?']) {
        out.push('.');
    }
    out
}

pub type Reply<T> = Result<T, Problem>;

#[cfg(test)]
mod tests {
    #[test]
    fn messages_read_as_sentences() {
        assert_eq!(
            super::sentence("that is not a Buraq link"),
            "That is not a Buraq link."
        );
        assert_eq!(super::sentence("done."), "Done.");
    }
}

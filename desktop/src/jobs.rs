// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! Transfers run on their own threads and report to the window through `job` events. Each one
//! also shows on the taskbar or Dock icon, and ends with a notification when the window is not
//! in front, so nobody has to watch it.

use crate::state::{App, Problem};
use buraq_client::{
    Cancel, Progress,
    auth::{self, Purpose},
    http::{self, Api, hinted},
    payload::Payload,
    receive::free_path,
    send::{self, Hooks, Options, Sent},
    session,
};
use serde::Serialize;
use std::{
    path::PathBuf,
    sync::{Arc, Mutex},
    thread,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Manager, window::ProgressBarState, window::ProgressBarStatus};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_opener::OpenerExt;
use zeroize::Zeroizing;

/// One message about one transfer.
#[derive(Serialize, Clone)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Event {
    /// The link exists and is on the clipboard. Uploading starts now.
    Link {
        job: u64,
        link: String,
        sent: Sent,
        copied: bool,
    },
    /// The service wants to see a person first; the browser is open for it.
    Verify {
        job: u64,
        code: String,
        url: String,
        device_url: String,
    },
    Verified {
        job: u64,
    },
    Activity {
        job: u64,
        label: &'static str,
    },
    SenderEdge {
        job: u64,
        done: u64,
        total: u64,
        /// Bytes in finished pieces, which can be downloaded now.
        ready: u64,
        /// Bytes of the next needed piece the sender has yet to upload; `None` once all are up.
        next_left: Option<u64>,
        /// Sender's reported upload speed in bytes a second, or 0 when not yet measured.
        bytes_per_sec: u64,
    },
    Progress {
        job: u64,
        done: u64,
        total: u64,
    },
    Done {
        job: u64,
        /// Where a received file was saved.
        path: Option<PathBuf>,
    },
    Failed {
        job: u64,
        problem: Problem,
    },
    /// This ticket is served to the network: its code, and who is receiving it nearby.
    Nearby {
        job: u64,
        code: Option<String>,
        receiving: u32,
        received: u32,
        stopped: bool,
    },
}

/// Progress reaches the window at most four times a second: each update redraws the send or
/// receive screen, and more often than this only costs the computer without looking smoother.
const PROGRESS_EVERY: Duration = Duration::from_millis(250);

pub fn emit(app: &AppHandle, event: Event) {
    let _ = app.emit("job", event);
}

/// Local storage warnings are shown once, including for a send started from the tray.
pub fn saved_link_warning(app: &AppHandle, message: &str) {
    let _ = app
        .notification()
        .builder()
        .title("Saved links")
        .body(message)
        .show();
}

/// Shows a notification, unless the window is in front where the person can already see it.
pub fn notify(app: &AppHandle, title: &str, body: &str) {
    let focused = app.get_webview_window("main").is_some_and(|window| {
        window.is_focused().unwrap_or(false) && window.is_visible().unwrap_or(false)
    });
    if !focused {
        let _ = app.notification().builder().title(title).body(body).show();
    }
}

/// The taskbar button (Windows), Dock icon (macOS) or launcher entry (Linux) shows progress.
fn taskbar(app: &AppHandle, fraction: Option<f64>) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.set_progress_bar(match fraction {
            Some(fraction) => ProgressBarState {
                status: Some(ProgressBarStatus::Normal),
                progress: Some((fraction * 100.0).round().clamp(0.0, 100.0) as u64),
            },
            None => ProgressBarState {
                status: Some(ProgressBarStatus::None),
                progress: None,
            },
        });
    }
}

fn refresh_taskbar(app: &AppHandle) {
    let state = app.state::<App>();
    let map = state.taskbar_progress.lock().expect("taskbar_progress");
    let mut done_sum = 0u64;
    let mut total_sum = 0u64;
    for &(done, total) in map.values() {
        if total > 0 {
            done_sum = done_sum.saturating_add(done.min(total));
            total_sum = total_sum.saturating_add(total);
        }
    }
    drop(map);
    if total_sum > 0 {
        taskbar(app, Some(done_sum as f64 / total_sum as f64));
    } else {
        taskbar(app, None);
    }
}

/// Reports progress to the window about four times a second, however fast the bytes move.
pub struct Reporter {
    app: AppHandle,
    job: u64,
    total: Mutex<u64>,
    last: Mutex<Option<Instant>>,
    last_edge: Mutex<Option<Instant>>,
    pending_done: Mutex<Option<u64>>,
}
impl Reporter {
    pub fn new(app: AppHandle, job: u64) -> Self {
        Self {
            app,
            job,
            total: Mutex::new(0),
            last: Mutex::new(None),
            last_edge: Mutex::new(None),
            pending_done: Mutex::new(None),
        }
    }
    fn emit_progress(&self, done: u64, total: u64) {
        emit(
            &self.app,
            Event::Progress {
                job: self.job,
                done,
                total,
            },
        );
        if total > 0 {
            self.app
                .state::<App>()
                .taskbar_progress
                .lock()
                .expect("taskbar_progress")
                .insert(self.job, (done, total));
            refresh_taskbar(&self.app);
        }
    }
    fn flush_progress(&self) {
        let Some(done) = self.pending_done.lock().expect("pending_done").take() else {
            return;
        };
        let total = *self.total.lock().expect("total");
        *self.last.lock().expect("last") = Some(Instant::now());
        self.emit_progress(done, total);
    }
}
impl Progress for Reporter {
    fn activity(&self, label: &'static str) {
        self.flush_progress();
        emit(
            &self.app,
            Event::Activity {
                job: self.job,
                label,
            },
        );
    }
    fn sender_edge(&self, edge: buraq_client::SenderEdge) {
        self.flush_progress();
        let done = edge.uploaded;
        let total = *self.total.lock().expect("total");
        {
            let mut last = self.last_edge.lock().expect("last_edge");
            if done < total && last.is_some_and(|at| at.elapsed() < PROGRESS_EVERY) {
                return;
            }
            *last = Some(Instant::now());
        }
        emit(
            &self.app,
            Event::SenderEdge {
                job: self.job,
                done,
                total,
                ready: edge.ready,
                next_left: edge.next_piece_left,
                bytes_per_sec: edge.bytes_per_sec,
            },
        );
    }
    fn start(&self, total: u64) {
        *self.total.lock().expect("total") = total;
        *self.pending_done.lock().expect("pending_done") = None;
        self.set(0);
    }
    fn set(&self, done: u64) {
        let total = *self.total.lock().expect("total");
        {
            let mut last = self.last.lock().expect("last");
            if done < total && last.is_some_and(|at| at.elapsed() < PROGRESS_EVERY) {
                *self.pending_done.lock().expect("pending_done") = Some(done);
                return;
            }
            *last = Some(Instant::now());
            *self.pending_done.lock().expect("pending_done") = None;
        }
        self.emit_progress(done, total);
    }
}

/// What the window chose for a send.
#[derive(serde::Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SendChoice {
    pub ttl_minutes: Option<u32>,
    pub max_downloads: Option<u16>,
    pub passphrase: Option<String>,
    /// Send without the saved account, as a guest.
    #[serde(default)]
    pub guest: bool,
    #[serde(default)]
    pub recipients: Vec<String>,
    #[serde(default)]
    pub include_passphrase: bool,
    #[serde(default)]
    pub include_new_devices: bool,
}

pub fn start_send(
    app: &AppHandle,
    payload: Arc<Payload>,
    choice: SendChoice,
) -> Result<u64, Problem> {
    let state = app.state::<App>();
    let api = state.api()?;
    let session = if choice.guest {
        None
    } else {
        session::read_saved(&state.records, &api.origin)?
    };
    let options = Options {
        ttl_minutes: choice.ttl_minutes,
        max_downloads: choice.max_downloads,
        passphrase: choice
            .passphrase
            .filter(|pass| !pass.is_empty())
            .map(|pass| Zeroizing::new(pass.into_bytes())),
        session,
        turnstile: None,
        keep_failures: false,
        recipients: choice.recipients,
        include_passphrase: choice.include_passphrase,
        include_new_devices: choice.include_new_devices,
        nearby: crate::nearby::enabled(app) && buraq_client::nearby::available(),
    };
    let cancel = Cancel::new();
    let job = state.track(cancel.clone());
    let app = app.clone();
    thread::spawn(move || {
        let state = app.state::<App>();
        let hooks = Desktop {
            app: app.clone(),
            api: api.clone(),
            job,
            cancel: cancel.clone(),
            payload: payload.clone(),
        };
        let progress = Arc::new(Reporter::new(app.clone(), job));
        let result = send::send(
            &api,
            &state.records,
            &payload,
            &options,
            &hooks,
            progress,
            &cancel,
        );
        finish(&app, job);
        match result {
            Ok(sent) => {
                emit(&app, Event::Done { job, path: None });
                notify(
                    &app,
                    "Sent",
                    &format!("{} is uploaded. Its link is ready to share.", sent.name),
                );
            }
            Err(error) => {
                // The link is gone with the upload, so nothing is left to serve.
                crate::nearby::stop_job(&app, job);
                failed(&app, job, error)
            }
        }
    });
    Ok(job)
}

pub fn start_resume(app: &AppHandle, id: String) -> Result<u64, Problem> {
    let state = app.state::<App>();
    let api = match state.records.load(&id)? {
        Some(record) => Api::new(http::origin(&record.origin)?)?,
        None => state.api()?,
    };
    let stream_key = {
        let access = state.saved_links_access.lock().expect("saved-links access");
        buraq_client::saved_links::SavedLinks::new(&state.records)
            .open_resume_key(&id, access.as_ref())?
            .ok_or_else(|| {
                Problem::from(
                    "No saved resume key found for this transfer on this computer.".to_owned(),
                )
            })?
    };
    let cancel = Cancel::new();
    let job = state.track(cancel.clone());
    let app = app.clone();
    thread::spawn(move || {
        let state = app.state::<App>();
        let progress = Arc::new(Reporter::new(app.clone(), job));
        let result =
            send::resume_with_key(&api, &state.records, &id, stream_key, progress, &cancel);
        finish(&app, job);
        match result {
            Ok(sent) => {
                let _ = app.emit("links-changed", ());
                emit(&app, Event::Done { job, path: None });
                notify(
                    &app,
                    "Sent",
                    &format!(
                        "{} finished uploading. Its link is ready to share.",
                        sent.name
                    ),
                );
            }
            Err(error) => failed(&app, job, error),
        }
    });
    Ok(job)
}

pub fn start_receive(app: &AppHandle, opening: u64, folder: PathBuf) -> Result<u64, Problem> {
    let state = app.state::<App>();
    let opening = state
        .found
        .lock()
        .expect("found")
        .get(&opening)
        .cloned()
        .ok_or_else(|| Problem::from("Open the link again.".to_owned()))?;
    let unlocked = opening
        .unlocked
        .lock()
        .expect("unlocked")
        .clone()
        .ok_or_else(|| Problem::from("Unlock the file first.".to_owned()))?;
    let path = free_path(&folder, unlocked.file_name())?;
    let cancel = Cancel::new();
    let job = state.track(cancel.clone());
    let app = app.clone();
    thread::spawn(move || {
        let reporter = Reporter::new(app.clone(), job);
        let result = opening.found.receive(
            &app.state::<App>().records,
            &unlocked,
            &path,
            &reporter,
            &cancel,
            crate::nearby::enabled(&app),
        );
        finish(&app, job);
        match result {
            Ok(()) => {
                notify(
                    &app,
                    "Received",
                    &format!("{} is saved and checked.", unlocked.file_name()),
                );
                emit(
                    &app,
                    Event::Done {
                        job,
                        path: Some(path),
                    },
                );
            }
            Err(error) => failed(&app, job, error),
        }
    });
    Ok(job)
}

pub fn finish(app: &AppHandle, job: u64) {
    let state = app.state::<App>();
    state
        .taskbar_progress
        .lock()
        .expect("taskbar_progress")
        .remove(&job);
    if !state.untrack(job) {
        taskbar(app, None);
    } else {
        refresh_taskbar(app);
    }
}

pub fn failed(app: &AppHandle, job: u64, error: anyhow::Error) {
    let problem = Problem::from(error);
    if !problem.cancelled {
        notify(app, "Something went wrong", &problem.message);
    }
    emit(app, Event::Failed { job, problem });
}

/// What a send needs from the desktop: a person check in the browser, and the link.
struct Desktop {
    app: AppHandle,
    api: Api,
    job: u64,
    cancel: Cancel,
    payload: Arc<Payload>,
}
impl Hooks for Desktop {
    fn verify(&self) -> anyhow::Result<Zeroizing<String>> {
        let request = auth::start(&self.api, Purpose::Guest)?;
        let browser = crate::account::for_this_app(&request.browser_url, false);
        let _ = self.app.opener().open_url(browser.as_str(), None::<&str>);
        emit(
            &self.app,
            Event::Verify {
                job: self.job,
                code: request.code.clone(),
                url: browser,
                device_url: request.device_url.clone(),
            },
        );
        let proof = auth::wait(&self.api, &request, &self.cancel)?;
        emit(&self.app, Event::Verified { job: self.job });
        crate::tray::show(&self.app);
        Ok(proof)
    }
    fn link(&self, link: &str, sent: &Sent) -> anyhow::Result<()> {
        // The link goes on the clipboard straight away: a right-click send needs nothing else.
        let copied = self.app.clipboard().write_text(link.to_owned()).is_ok();
        emit(
            &self.app,
            Event::Link {
                job: self.job,
                link: link.to_owned(),
                sent: sent.clone(),
                copied,
            },
        );
        crate::nearby::serve_link(&self.app, self.job, self.payload.clone(), sent);
        Ok(())
    }
    fn link_warning(&self, message: &str) {
        saved_link_warning(&self.app, message);
    }
    fn signed_out(&self, error: anyhow::Error) -> anyhow::Error {
        if http::has_status(&error, http::Status::UNAUTHORIZED) {
            hinted(
                "your session has ended",
                "Sign in again in Account, or send as a guest.",
            )
        } else {
            error
        }
    }
}

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! Nearby in the desktop app. Every link this app sends is also served to receivers on the same
//! network while its ticket is open, with a six-word code for anyone without the link. Without
//! internet, or for a file larger than the plan allows, it sends by code alone. A code typed
//! into Receive finds the sender here. The transfer itself is `buraq_client::nearby`.

use crate::{
    jobs::{self, Event, Reporter},
    state::{App, Reply},
};
use buraq_client::{
    Cancel,
    nearby::{self, Code, Incoming, LinkSender, Party, Share, Status},
    payload::Payload,
    receive::free_path,
};
use serde::Serialize;
use std::{
    path::PathBuf,
    sync::{Arc, Mutex},
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Manager, State, async_runtime::spawn_blocking};

/// How long Receive looks for a sender before saying what to check.
const LOOK: Duration = Duration::from_secs(20);

/// A file this app is serving, for one ticket.
pub struct Serving {
    share: Share,
    /// The link it also serves, so closing the link stops it.
    link: Option<String>,
    /// Keeps the computer awake while someone is receiving.
    awake: Arc<Mutex<Option<u64>>>,
}

/// Whether links are served nearby and links are fetched nearby. On unless turned off.
pub fn enabled(app: &AppHandle) -> bool {
    !off_marker(app).exists()
}

fn off_marker(app: &AppHandle) -> PathBuf {
    app.state::<App>().records.0.join("nearby-off")
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NearbySetting {
    enabled: bool,
    /// On a network now.
    available: bool,
}

#[tauri::command]
pub fn nearby_setting(app: AppHandle) -> NearbySetting {
    NearbySetting {
        enabled: enabled(&app),
        available: nearby::available(),
    }
}

#[tauri::command]
pub fn set_nearby(app: AppHandle, enabled: bool) -> Reply<NearbySetting> {
    let marker = off_marker(&app);
    if enabled {
        if marker.exists() {
            std::fs::remove_file(&marker).map_err(anyhow::Error::from)?;
        }
    } else {
        std::fs::write(&marker, b"").map_err(anyhow::Error::from)?;
        // Turning it off stops what is being served now.
        let jobs: Vec<u64> = app
            .state::<App>()
            .nearby
            .lock()
            .expect("nearby")
            .keys()
            .copied()
            .collect();
        for job in jobs {
            stop(&app, job);
        }
    }
    Ok(nearby_setting(app))
}

fn emit_status(app: &AppHandle, job: u64, code: Option<&str>, status: Status, stopped: bool) {
    jobs::emit(
        app,
        Event::Nearby {
            job,
            code: code.map(str::to_owned),
            receiving: status.receiving,
            received: status.received,
            stopped,
        },
    );
}

/// Starts serving under `job`: a link's sender (when there is one) and a new code. The code
/// takes a moment to stretch, so this returns at once and reports through `job` events.
fn serve(
    app: &AppHandle,
    job: u64,
    payload: Arc<Payload>,
    link: Option<(String, LinkSender)>,
    until: Option<u64>,
) {
    let app = app.clone();
    thread::spawn(move || {
        let made = nearby::new_code().and_then(|code| Ok((code.key()?, code)));
        let Ok((key, code)) = made else {
            jobs::failed(&app, job, anyhow::anyhow!("could not make a nearby code"));
            return;
        };
        let words = code.words().to_string();
        let mut parties = vec![Party::sender(key, None)];
        let link_id = link.map(|(id, sender)| {
            parties.push(sender.party());
            id
        });
        let awake: Arc<Mutex<Option<u64>>> = Arc::default();
        let watcher = (app.clone(), words.clone(), awake.clone());
        let share = Share::start(parties, payload, move |status| {
            let (app, words, awake) = &watcher;
            // Someone receiving keeps the computer awake, as a transfer of its own does.
            let state = app.state::<App>();
            let mut held = awake.lock().expect("nearby awake");
            match (status.receiving > 0, *held) {
                (true, None) => *held = Some(state.track(Cancel::new())),
                (false, Some(id)) => {
                    state.untrack(id);
                    *held = None;
                }
                _ => {}
            }
            drop(held);
            emit_status(app, job, Some(words), status, false);
        });
        let share = match share {
            Ok(share) => share,
            Err(error) => {
                jobs::failed(&app, job, error);
                return;
            }
        };
        let state = app.state::<App>();
        {
            // The ticket closed while the code was being made.
            if state.nearby_stopped.lock().expect("nearby").remove(&job) {
                emit_status(&app, job, None, Status::default(), true);
                return;
            }
            let mut serving = state.nearby.lock().expect("nearby");
            serving.insert(
                job,
                Serving {
                    share,
                    link: link_id,
                    awake,
                },
            );
        }
        emit_status(&app, job, Some(&words), Status::default(), false);
        // A link's code ends with the link.
        if let Some(until) = until {
            let now = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_or(0, |d| d.as_secs());
            thread::sleep(Duration::from_secs(until.saturating_sub(now)));
            stop(&app, job);
        }
    });
}

/// Serves a link that was just made, alongside its upload.
pub fn serve_link(
    app: &AppHandle,
    job: u64,
    payload: Arc<Payload>,
    sent: &buraq_client::send::Sent,
) {
    if let Some(sender) = sent.nearby.clone() {
        serve(
            app,
            job,
            payload,
            Some((sent.id.clone(), sender)),
            sent.expires_unix,
        );
    }
}

fn stop(app: &AppHandle, job: u64) {
    let state = app.state::<App>();
    let removed = state.nearby.lock().expect("nearby").remove(&job);
    if removed.is_none() {
        let mut stopped = state.nearby_stopped.lock().expect("nearby");
        stopped.retain(|old| job - old.min(&job) < 64);
        stopped.insert(job);
    }
    if let Some(mut serving) = removed {
        serving.share.stop();
        if let Some(id) = serving.awake.lock().expect("nearby awake").take() {
            state.untrack(id);
        }
    }
    emit_status(app, job, None, Status::default(), true);
}

/// Stops serving a ticket's file, for a send that failed.
pub fn stop_job(app: &AppHandle, job: u64) {
    stop(app, job);
}

/// Stops serving whatever `link` is served under.
pub fn stop_link(app: &AppHandle, link: &str) {
    let jobs: Vec<u64> = app
        .state::<App>()
        .nearby
        .lock()
        .expect("nearby")
        .iter()
        .filter(|(_, s)| s.link.as_deref() == Some(link))
        .map(|(job, _)| *job)
        .collect();
    for job in jobs {
        stop(app, job);
    }
}

/// The ticket closed: stop serving it.
#[tauri::command]
pub async fn nearby_stop(app: AppHandle, job: u64) {
    let _ = spawn_blocking(move || stop(&app, job)).await;
}

/// Sends by code alone: nothing is uploaded. For no internet, or a file too large for the plan.
#[tauri::command]
pub fn nearby_send(app: AppHandle, selection: u64) -> Reply<u64> {
    let state = app.state::<App>();
    let payload = state
        .chosen
        .lock()
        .expect("chosen")
        .get(&selection)
        .cloned()
        .ok_or_else(|| "Choose the files again.".to_owned())?;
    if !nearby::available() {
        return Err(buraq_client::http::hinted(
            "this computer is not on a network",
            "Join the same Wi-Fi or wired network as the other computer, then try again.",
        )
        .into());
    }
    let job = state.next_id();
    serve(&app, job, payload, None, None);
    Ok(job)
}

/// A sender found for a code, waiting for the person to choose where to save.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NearbyFound {
    id: u64,
    name: String,
    size: u64,
    archive: bool,
    files: u64,
}

/// Whether text is a nearby code, for the receive box.
#[tauri::command]
pub fn nearby_is_code(text: String) -> bool {
    nearby::looks_like_code(&text)
}

/// Looks for the sender of a code on this network.
#[tauri::command]
pub async fn nearby_find(app: AppHandle, code: String) -> Reply<NearbyFound> {
    let cancel = Cancel::new();
    *app.state::<App>().nearby_finding.lock().expect("finding") = Some(cancel.clone());
    spawn_blocking(move || -> Reply<NearbyFound> {
        let code = Code::parse(&code).map_err(|e| {
            buraq_client::http::hinted(e.to_string(), "Check the six words with the sender.")
        })?;
        if !nearby::available() {
            return Err(buraq_client::http::hinted(
                "this computer is not on a network",
                "Join the same Wi-Fi or wired network as the sender, then try again.",
            )
            .into());
        }
        let party = Party::receiver(code.key().map_err(anyhow::Error::from)?, None);
        let incoming = nearby::find_or_explain(&party, LOOK, &cancel)?;
        let offer = incoming.offer().clone();
        let state = app.state::<App>();
        let id = state.next_id();
        let mut waiting = state.nearby_incoming.lock().expect("incoming");
        // One offer at a time: an older one is declined so its sender stops waiting.
        for (_, old) in waiting.drain() {
            old.decline();
        }
        waiting.insert(id, incoming);
        Ok(NearbyFound {
            id,
            name: buraq_protocol::received_filename(&offer.name),
            size: offer.size,
            archive: offer.archive,
            files: offer.files,
        })
    })
    .await
    .map_err(|error| format!("{error}"))?
}

#[tauri::command]
pub fn nearby_cancel_find(state: State<'_, App>) {
    if let Some(cancel) = state.nearby_finding.lock().expect("finding").take() {
        cancel.cancel();
    }
}

#[tauri::command]
pub fn nearby_decline(state: State<'_, App>, id: u64) {
    if let Some(incoming) = state.nearby_incoming.lock().expect("incoming").remove(&id) {
        incoming.decline();
    }
}

/// Saves what a found sender offers into `folder`. Validates that `folder` is writable before
/// consuming the live offer so choosing an unwritable folder lets the user pick another without
/// re-entering the code.
#[tauri::command]
pub fn nearby_receive(app: AppHandle, id: u64, folder: PathBuf) -> Reply<u64> {
    let state = app.state::<App>();
    let name = {
        let waiting = state.nearby_incoming.lock().expect("incoming");
        let incoming = waiting.get(&id).ok_or_else(|| {
            "This nearby offer expired or was already used. Type the code again.".to_owned()
        })?;
        incoming.file_name()
    };
    let path = free_path(&folder, &name)?;
    let probe = tempfile::Builder::new()
        .prefix(".buraq-probe-")
        .tempfile_in(&folder)
        .map_err(|_| {
            buraq_client::http::hinted(
                "cannot save into this folder",
                "Choose a folder you can write to and try again.",
            )
        })?;
    drop(probe);

    let incoming: Incoming = state
        .nearby_incoming
        .lock()
        .expect("incoming")
        .remove(&id)
        .ok_or_else(|| {
            "This nearby offer expired or was already used. Type the code again.".to_owned()
        })?;
    let cancel = Cancel::new();
    let job = state.track(cancel.clone());
    let app = app.clone();
    thread::spawn(move || {
        let reporter = Reporter::new(app.clone(), job);
        let result = incoming.save(&path, &reporter, &cancel);
        jobs::finish(&app, job);
        match result {
            Ok(()) => {
                jobs::notify(&app, "Received", &format!("{name} is saved and checked."));
                jobs::emit(
                    &app,
                    Event::Done {
                        job,
                        path: Some(path),
                    },
                );
            }
            Err(error) => jobs::failed(&app, job, error),
        }
    });
    Ok(job)
}

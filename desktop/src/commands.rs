// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! What the window can ask for. Anything slow runs off the main thread, so the window never
//! stalls while a folder is scanned or the network answers.

use crate::{
    jobs::{self, SendChoice},
    state::{App, Arrival, Opening, Reply},
};
use buraq_client::{
    backup, links,
    payload::Payload,
    receive::{Link, looks_like_link},
    saved_links::{FALLBACK_NOTICE, SavedLinks},
    session,
    state::now,
};
use buraq_protocol::{PayloadType, TransferStatus};
use serde::Serialize;
use std::{
    path::PathBuf,
    sync::{Arc, Mutex},
    thread,
    time::Duration,
};
use tauri::{AppHandle, Emitter, Manager, State, async_runtime::spawn_blocking};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;
use zeroize::Zeroizing;

/// Runs blocking work on a worker thread and hands back its result.
async fn off_main<T: Send + 'static>(work: impl FnOnce() -> Reply<T> + Send + 'static) -> Reply<T> {
    spawn_blocking(work)
        .await
        .map_err(|error| format!("{error}"))?
}

/// Files or links handed over before or since the window last asked.
#[tauri::command]
pub fn pending(state: State<'_, App>) -> Vec<Arrival> {
    std::mem::take(&mut *state.pending.lock().expect("pending"))
}

/// What was chosen, as the window describes it.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Selection {
    id: u64,
    name: String,
    files: usize,
    folders: usize,
    size: u64,
    /// One file sends as it is; anything more travels as one ZIP.
    packed: bool,
    paths: Vec<PathBuf>,
}

#[tauri::command]
pub async fn scan(app: AppHandle, paths: Vec<PathBuf>) -> Reply<Selection> {
    off_main(move || choose(&app, paths)).await
}

fn choose(app: &AppHandle, paths: Vec<PathBuf>) -> Reply<Selection> {
    let payload = Payload::scan(&paths)?;
    let state = app.state::<App>();
    let id = state.next_id();
    let selection = Selection {
        id,
        name: payload.metadata.display_name.clone(),
        files: payload.files(),
        folders: payload.folders(),
        size: payload.content_size(),
        packed: matches!(payload.metadata.payload_type, PayloadType::ZipStream),
        paths,
    };
    let mut chosen = state.chosen.lock().expect("chosen");
    // Only the latest few choices matter; older ones were replaced in the window.
    chosen.retain(|kept, _| id - kept < 8);
    chosen.insert(id, Arc::new(payload));
    Ok(selection)
}

/// The system's file or folder picker. `None` when the person closes it.
/// When `existing` is given, the picked items are added to that selection instead of replacing it.
#[tauri::command]
pub async fn pick(
    app: AppHandle,
    folder: bool,
    existing: Option<Vec<PathBuf>>,
) -> Reply<Option<Selection>> {
    off_main(move || {
        let adding = existing.as_ref().is_some_and(|list| !list.is_empty());
        let dialog = app.dialog().file().set_title(match (folder, adding) {
            (true, true) => "Add a folder to send",
            (true, false) => "Choose a folder to send",
            (false, true) => "Add files to send",
            (false, false) => "Choose files to send",
        });
        let picked: Vec<PathBuf> = if folder {
            dialog
                .blocking_pick_folders()
                .unwrap_or_default()
                .into_iter()
                .filter_map(|path| path.into_path().ok())
                .collect()
        } else {
            dialog
                .blocking_pick_files()
                .unwrap_or_default()
                .into_iter()
                .filter_map(|path| path.into_path().ok())
                .collect()
        };
        if picked.is_empty() {
            return Ok(None);
        }
        let mut paths = existing.unwrap_or_default();
        for path in picked {
            if !paths.contains(&path) {
                paths.push(path);
            }
        }
        choose(&app, paths).map(Some)
    })
    .await
}

#[tauri::command]
pub fn send(app: AppHandle, selection: u64, choice: SendChoice) -> Reply<u64> {
    let payload = app
        .state::<App>()
        .chosen
        .lock()
        .expect("chosen")
        .get(&selection)
        .cloned()
        .ok_or_else(|| "Choose the files again.".to_owned())?;
    jobs::start_send(&app, payload, choice)
}

#[tauri::command]
pub fn cancel(state: State<'_, App>, job: u64) {
    if let Some(job) = state.jobs.lock().expect("jobs").get(&job) {
        job.cancel.cancel();
    }
}

#[tauri::command]
pub fn retry_job(state: State<'_, App>, job: u64) {
    if let Some(job) = state.jobs.lock().expect("jobs").get(&job) {
        job.cancel.retry_now();
    }
}

#[tauri::command]
pub fn resume_upload(app: AppHandle, id: String) -> Reply<u64> {
    jobs::start_resume(&app, id)
}

/// One link this computer sent, with how it is doing.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkRow {
    id: String,
    name: String,
    size: u64,
    created: u64,
    /// When the link ends, in seconds since 1970; 0 when not known.
    expires: u64,
    state: &'static str,
    downloads: Option<u32>,
    max_downloads: Option<u16>,
    exhausted: bool,
    link: Option<Zeroizing<String>>,
    note: Option<String>,
    locked: bool,
    resumable: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkList {
    rows: Vec<LinkRow>,
    protected: bool,
    locked: bool,
    storage_issue: Option<String>,
}

/// Every link this computer can close, newest first. Ended links are forgotten.
/// How often a link this computer sent was downloaded, for the send screen to show while the
/// upload is still going: people can download as the pieces arrive.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkDownloads {
    downloads: u32,
    max_downloads: u16,
    exhausted: bool,
    expires_unix: Option<u64>,
}

/// Asks the service about one link only. `None` once it ended or this computer doesn't know it.
/// Transport errors return `Err` so callers distinguish offline uncertainty from confirmed end.
#[tauri::command]
pub async fn link_downloads(app: AppHandle, id: String) -> Reply<Option<LinkDownloads>> {
    off_main(move || {
        let state = app.state::<App>();
        let Some(record) = state.records.load(&id)? else {
            return Ok(None);
        };
        if record.pending_close || record.error.is_some() {
            return Ok(None);
        }
        Ok(links::status(&id, &record)?
            .filter(|status| !links::ended(status))
            .map(|status| LinkDownloads {
                downloads: status.download_count,
                max_downloads: status.max_downloads,
                exhausted: links::exhausted(&status),
                expires_unix: status.expires_unix,
            }))
    })
    .await
}

#[tauri::command]
pub async fn links(app: AppHandle) -> Reply<LinkList> {
    off_main(move || {
        let state = app.state::<App>();
        links::drain_pending_closes(&state.records);
        let records = state.records.records()?;
        // Ask about each link at once; a slow answer should not hold up the others.
        let rows = Mutex::new(Vec::new());
        thread::scope(|scope| {
            for (id, record) in &records {
                let rows = &rows;
                let state = &state;
                scope.spawn(move || {
                    let mut row = LinkRow {
                        id: id.clone(),
                        name: record.name.clone(),
                        size: record.size,
                        created: record.created,
                        expires: record.expires,
                        state: "active",
                        downloads: None,
                        max_downloads: None,
                        exhausted: false,
                        link: None,
                        note: None,
                        locked: record.locked,
                        resumable: false,
                    };
                    if let Some(error) = &record.error {
                        row.state = "failed";
                        row.note = Some(error.clone());
                    } else if record.pending_close {
                        match links::refresh(&state.records, id, record) {
                            Ok(None) => return,
                            Ok(Some(status)) if links::ended(&status) => return,
                            _ => {
                                row.state = "closing";
                                row.note = Some(
                                    "Cancelled while offline. Retry close once back online.".into(),
                                );
                            }
                        }
                    } else {
                        match links::refresh(&state.records, id, record) {
                            Ok(Some(status)) if !links::ended(&status) => {
                                row.exhausted = links::exhausted(&status);
                                row.state = if row.exhausted {
                                    "exhausted"
                                } else {
                                    match status.status {
                                        Some(TransferStatus::Uploading) => "uploading",
                                        _ => "active",
                                    }
                                };
                                row.resumable = row.state == "uploading"
                                    && buraq_client::upload_checkpoint::exists(&state.records, id);
                                row.expires = status.expires_unix.unwrap_or(row.expires);
                                row.downloads = Some(status.download_count);
                                row.max_downloads = Some(status.max_downloads);
                            }
                            // Ended or unknown to the service: nothing left to close.
                            Ok(_) => {
                                return;
                            }
                            Err(_) => row.state = "unknown",
                        }
                    }
                    rows.lock().expect("rows").push(row);
                });
            }
        });
        let mut rows = rows.into_inner().expect("rows");
        rows.sort_by_key(|row| std::cmp::Reverse(row.created));
        let mut list = LinkList {
            rows,
            protected: false,
            locked: false,
            storage_issue: None,
        };
        let mut access = state.saved_links_access.lock().expect("saved-links access");
        match SavedLinks::new(&state.records).snapshot(access.as_ref()) {
            Ok(mut saved) => {
                list.protected = saved.protected;
                list.locked = saved.locked;
                if !saved.protected || saved.locked {
                    *access = None;
                }
                for row in &mut list.rows {
                    row.link = saved.links.remove(&row.id);
                }
                for (id, entry) in saved.recovered {
                    let managed = entry.token.is_some();
                    let exhausted = entry
                        .max_downloads
                        .zip(entry.downloads_remaining)
                        .is_some_and(|(max, left)| {
                            max != buraq_protocol::UNLIMITED_DOWNLOADS && left == 0
                        });
                    list.rows.push(LinkRow {
                        id,
                        name: if entry.name.is_empty() {
                            "Recovered link".into()
                        } else {
                            entry.name
                        },
                        size: entry.size.unwrap_or(0),
                        created: entry.created.unwrap_or(0) / 1000,
                        expires: entry.expires / 1000,
                        state: if managed {
                            "recovered_managed"
                        } else {
                            "recovered"
                        },
                        downloads: entry
                            .max_downloads
                            .zip(entry.downloads_remaining)
                            .map(|(max, left)| u32::from(max.saturating_sub(left))),
                        max_downloads: entry.max_downloads,
                        exhausted,
                        link: Some(entry.url),
                        note: None,
                        locked: entry.locked,
                        resumable: false,
                    });
                }
            }
            Err(error) => {
                list.storage_issue = Some(format!("Could not open saved links: {error}."))
            }
        }
        Ok(list)
    })
    .await
}

/// How many links this computer can close, for the header's badge. No network: records only.
#[tauri::command]
pub fn link_count(state: State<'_, App>) -> usize {
    state
        .records
        .records()
        .map(|records| {
            records
                .iter()
                .filter(|(_, record)| {
                    record.error.is_none() && (record.expires == 0 || record.expires > now())
                })
                .count()
        })
        .unwrap_or(0)
        .saturating_add(
            SavedLinks::new(&state.records)
                .recovered_count()
                .unwrap_or(0),
        )
}

#[tauri::command]
pub async fn close_link(app: AppHandle, id: String) -> Reply<()> {
    off_main(move || {
        let state = app.state::<App>();
        if state.records.load(&id)?.is_none() {
            let saved = SavedLinks::new(&state.records);
            let access = state.saved_links_access.lock().expect("saved-links access");
            let snapshot = saved.snapshot(access.as_ref())?;
            if let Some(entry) = snapshot.recovered.get(&id) {
                drop(access);
                backup::remove_recovered(&saved, &state.api()?.origin, entry)?;
                let _ = app.emit("link-closed", &id);
                let _ = app.emit("links-changed", ());
                return Ok(());
            }
        }
        links::close(&state.records, &id)?;
        crate::nearby::stop_link(&app, &id);
        let _ = app.emit("link-closed", &id);
        let _ = app.emit("links-changed", ());
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn export_links_backup(app: AppHandle, passphrase: String) -> Reply<Vec<u8>> {
    let passphrase = Zeroizing::new(passphrase);
    off_main(move || {
        let state = app.state::<App>();
        let api = state.api()?;
        let account = session::read_saved(&state.records, &api.origin)?
            .and_then(|token| session::profile(&api, &token).ok());
        let access = state.saved_links_access.lock().expect("saved-links access");
        let snapshot = SavedLinks::new(&state.records).snapshot(access.as_ref())?;
        Ok(backup::export(
            &state.records,
            &api.origin,
            account.as_ref().map(|a| a.username.as_str()),
            snapshot,
            &passphrase,
        )?)
    })
    .await
}

#[tauri::command]
pub async fn import_links_backup(
    app: AppHandle,
    bytes: Vec<u8>,
    passphrase: String,
) -> Reply<Vec<&'static str>> {
    let passphrase = Zeroizing::new(passphrase);
    off_main(move || {
        let state = app.state::<App>();
        let api = state.api()?;
        let result = backup::restore(
            &SavedLinks::new(&state.records),
            &bytes,
            &passphrase,
            &api.origin,
            || {
                session::read_saved(&state.records, &api.origin)?
                    .map(|token| session::profile(&api, &token).map(|account| account.username))
                    .transpose()
            },
        )?;
        Ok(result
            .into_iter()
            .map(|outcome| match outcome {
                backup::Outcome::Restored => "restored",
                backup::Outcome::Existing => "existing",
                backup::Outcome::Invalid => "invalid",
                backup::Outcome::Ended => "ended",
            })
            .collect())
    })
    .await
}

#[tauri::command]
pub async fn unlock_saved_links(app: AppHandle, passphrase: String) -> Reply<()> {
    let passphrase = Zeroizing::new(passphrase);
    off_main(move || {
        let state = app.state::<App>();
        let mut access = state.saved_links_access.lock().expect("saved-links access");
        *access = Some(SavedLinks::new(&state.records).unlock(passphrase.as_bytes())?);
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn hide_saved_links(app: AppHandle) -> Reply<()> {
    off_main(move || {
        let state = app.state::<App>();
        *state.saved_links_access.lock().expect("saved-links access") = None;
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn set_saved_links_passphrase(
    app: AppHandle,
    current: Option<String>,
    passphrase: Option<String>,
) -> Reply<()> {
    let current = current.map(Zeroizing::new);
    let passphrase = passphrase.map(Zeroizing::new);
    off_main(move || {
        let state = app.state::<App>();
        let mut access = state.saved_links_access.lock().expect("saved-links access");
        if SavedLinks::new(&state.records).set_passphrase(
            current.as_ref().map(|pass| pass.as_bytes()),
            passphrase.as_ref().map(|pass| pass.as_bytes()),
        )? {
            jobs::saved_link_warning(&app, FALLBACK_NOTICE);
        }
        *access = None;
        Ok(())
    })
    .await
}

/// Reconciles saved links while Buraq is open, including in the tray.
pub fn watch_saved_links(app: &AppHandle, data: Option<PathBuf>) {
    let app = app.clone();
    thread::spawn(move || {
        let state = app.state::<App>();
        let saved = SavedLinks::new(&state.records);
        if let Some(data) = data {
            match saved.import_desktop(&data.join("links.json")) {
                Ok(true) => jobs::saved_link_warning(&app, FALLBACK_NOTICE),
                Ok(false) => {}
                Err(error) => jobs::saved_link_warning(
                    &app,
                    &format!("Could not move the old desktop links: {error}."),
                ),
            }
        }
        let mut previous = Vec::new();
        loop {
            links::drain_pending_closes(&state.records);
            if let Ok(mut ids) = saved.ids() {
                let before = ids.len();
                ids.retain(|id| match state.records.load(id) {
                    Ok(Some(record)) if record.error.is_none() => {
                        let ended = links::refresh(&state.records, id, &record)
                            .is_ok_and(|status| status.as_ref().is_none_or(links::ended));
                        !ended
                    }
                    Ok(_) => saved.forget(id).is_err(),
                    Err(_) => true,
                });
                if ids.len() != before || ids != previous {
                    let _ = app.emit("links-changed", ());
                }
                previous = ids;
            }
            thread::sleep(Duration::from_secs(30));
        }
    });
}

#[tauri::command]
pub fn copy(app: AppHandle, text: String) -> Reply<()> {
    app.clipboard()
        .write_text(text)
        .map_err(|error| format!("Could not copy: {error}").into())
}

/// A Buraq link on the clipboard, if there is one, to offer receiving it.
#[tauri::command]
pub fn clipboard_link(app: AppHandle) -> Option<String> {
    app.clipboard()
        .read_text()
        .ok()
        .map(|text| text.trim().to_owned())
        .filter(|text| looks_like_link(text))
}

/// A link that was looked up.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FoundLink {
    id: u64,
    locked: bool,
    live: bool,
    /// Set when no passphrase is needed: the details are open already.
    file: Option<FileDetails>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileDetails {
    name: String,
    size: u64,
    archive: bool,
}

#[tauri::command]
pub async fn find(app: AppHandle, link: String) -> Reply<FoundLink> {
    off_main(move || {
        let found = Link::parse(&link)?.find()?;
        let locked = found.locked();
        let live = found.live();
        let unlocked = if locked {
            None
        } else {
            Some(Arc::new(found.unlock(None)?))
        };
        let file = unlocked.as_ref().map(|unlocked| FileDetails {
            name: unlocked.file_name().to_owned(),
            size: unlocked.size(),
            archive: unlocked.archive(),
        });
        let state = app.state::<App>();
        let id = state.next_id();
        let mut found_links = state.found.lock().expect("found");
        found_links.retain(|kept, _| id - kept < 8);
        found_links.insert(
            id,
            Arc::new(Opening {
                found,
                unlocked: Mutex::new(unlocked),
            }),
        );
        Ok(FoundLink {
            id,
            locked,
            live,
            file,
        })
    })
    .await
}

/// Tries a passphrase. A wrong one spends nothing.
#[tauri::command]
pub async fn unlock(app: AppHandle, id: u64, passphrase: String) -> Reply<FileDetails> {
    let passphrase = Zeroizing::new(passphrase);
    off_main(move || {
        let opening = app
            .state::<App>()
            .found
            .lock()
            .expect("found")
            .get(&id)
            .cloned()
            .ok_or_else(|| "Open the link again.".to_owned())?;
        let unlocked = Arc::new(opening.found.unlock(Some(passphrase.as_bytes()))?);
        let details = FileDetails {
            name: unlocked.file_name().to_owned(),
            size: unlocked.size(),
            archive: unlocked.archive(),
        };
        *opening.unlocked.lock().expect("unlocked") = Some(unlocked);
        Ok(details)
    })
    .await
}

#[tauri::command]
pub fn receive(app: AppHandle, id: u64, folder: PathBuf) -> Reply<u64> {
    jobs::start_receive(&app, id, folder)
}

/// Where received files go unless the person picks somewhere else.
#[tauri::command]
pub fn downloads_folder(app: AppHandle) -> Option<PathBuf> {
    app.path().download_dir().ok()
}

#[tauri::command]
pub async fn choose_folder(app: AppHandle) -> Reply<Option<PathBuf>> {
    off_main(move || {
        Ok(app
            .dialog()
            .file()
            .set_title("Where should Buraq save it?")
            .blocking_pick_folder()
            .and_then(|path| path.into_path().ok()))
    })
    .await
}

/// Shows a saved file selected in the file manager.
#[tauri::command]
pub fn reveal(app: AppHandle, path: PathBuf) -> Reply<()> {
    app.opener()
        .reveal_item_in_dir(path)
        .map_err(|error| format!("Could not show the file: {error}").into())
}

/// Opens a page of the Buraq website in the browser.
#[tauri::command]
pub fn open_url(app: AppHandle, url: String) -> Reply<()> {
    let parsed = buraq_client::http::safe_url(&url)?;
    app.opener()
        .open_url(parsed.as_str(), None::<&str>)
        .map_err(|error| format!("Could not open the browser: {error}").into())
}

/// Opens a new message in the person's own mail app. Only a message with no address filled in:
/// the window supplies the subject and body, and the person types who it goes to there.
#[tauri::command]
pub fn open_mail(app: AppHandle, href: String) -> Reply<()> {
    let parsed = tauri::Url::parse(&href).map_err(|_| "That isn't a mail message.".to_owned())?;
    if parsed.scheme() != "mailto" || !parsed.path().is_empty() || href.len() > 8_000 {
        return Err("That isn't a mail message.".to_owned().into());
    }
    app.opener()
        .open_url(parsed.as_str(), None::<&str>)
        .map_err(|error| format!("Could not open your mail app: {error}").into())
}

/// The link as a QR code, for opening it on a phone. An SVG path, drawn by the window.
#[derive(Serialize)]
pub struct Qr {
    size: i32,
    path: String,
}

#[tauri::command]
pub fn qr(text: String) -> Reply<Qr> {
    use std::fmt::Write;
    let code = qrcodegen::QrCode::encode_text(&text, qrcodegen::QrCodeEcc::Medium)
        .map_err(|_| "That link is too long for a QR code.".to_owned())?;
    let size = code.size();
    let mut path = String::with_capacity((size * size) as usize * 8);
    for y in 0..size {
        for x in 0..size {
            if code.get_module(x, y) {
                let _ = write!(path, "M{x},{y}h1v1h-1z");
            }
        }
    }
    Ok(Qr { size, path })
}

/// Saves a rendered QR code PNG via the system save dialog. Returns false if cancelled.
#[tauri::command]
pub async fn save_qr_png(app: AppHandle, name: String, png: Vec<u8>) -> Reply<bool> {
    if png.is_empty() || png.len() > 4 * 1024 * 1024 {
        return Err("Invalid QR image.".to_owned().into());
    }
    off_main(move || {
        let base = buraq_protocol::sanitize_filename(&name);
        let stem = base.trim_end_matches(".png");
        let suggested = if stem.is_empty() {
            "buraq-qr.png".to_owned()
        } else {
            format!("{stem}-qr.png")
        };
        let picked = app
            .dialog()
            .file()
            .set_title("Save QR code")
            .set_file_name(&suggested)
            .add_filter("PNG image", &["png"])
            .blocking_save_file();
        let Some(target) = picked else {
            return Ok(false);
        };
        let path = target
            .into_path()
            .map_err(|_| "Could not use that file path.".to_owned())?;
        std::fs::write(&path, &png)
            .map_err(|error| format!("Could not save the QR code: {error}"))?;
        Ok(true)
    })
    .await
}

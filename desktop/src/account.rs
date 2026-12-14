// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! The account. Signing in happens on the real website, where passkeys work: the browser opens
//! the approval page, the person enters the short code shown in this app, and the app is signed
//! in. The app keeps its own saved session.

use crate::state::{App, Reply};
use buraq_client::{
    Cancel,
    auth::{self, Purpose},
    http,
    session::{self, Account},
};
use serde::Serialize;
use std::thread;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_opener::OpenerExt;

/// How sign-in is going, for the window.
#[derive(Serialize, Clone)]
#[serde(tag = "type", rename_all = "camelCase")]
enum Event {
    Code {
        code: String,
        url: String,
        device_url: String,
        expires_in: u64,
    },
    SignedIn {
        account: Account,
    },
    Failed {
        problem: crate::state::Problem,
    },
}

/// The signed-in account, or `None` for a guest. A session the service has ended is dropped.
#[tauri::command]
pub async fn account(app: AppHandle) -> Reply<Option<Account>> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<App>();
        let api = state.api()?;
        let Some(token) = session::read_saved(&state.records, &api.origin)? else {
            return Ok(None);
        };
        match session::profile(&api, &token) {
            Ok(account) => Ok(Some(account)),
            Err(error) if http::has_status(&error, http::Status::UNAUTHORIZED) => {
                let _ = session::remove_if_matches(&api, &state.records, &token);
                Ok(None)
            }
            Err(error) => Err(error.into()),
        }
    })
    .await
    .map_err(|error| format!("{error}"))?
}

#[tauri::command]
pub async fn acknowledge_gift(app: AppHandle, gift_id: i64) -> Reply<()> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<App>();
        let api = state.api()?;
        let Some(token) = session::read_saved(&state.records, &api.origin)? else {
            return Ok(());
        };
        session::acknowledge_gift(&api, &token, gift_id)?;
        Ok(())
    })
    .await
    .map_err(|error| format!("{error}"))?
}

#[tauri::command]
pub async fn transfer_options(
    app: AppHandle,
    signed_in: bool,
) -> Reply<Option<buraq_protocol::TransferOptions>> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<App>();
        let api = state.api()?;
        let token = if signed_in {
            session::read_saved(&state.records, &api.origin)?
        } else {
            None
        };
        Ok(buraq_client::send::transfer_options(
            &api,
            token.as_ref().map(|s| s.as_str()),
        )?)
    })
    .await
    .map_err(|error| format!("{error}"))?
}

#[tauri::command]
pub fn upload_speed(app: AppHandle) -> Option<u64> {
    buraq_client::send::last_upload_speed(&app.state::<App>().records)
}

/// What each plan offers, for the account sheet and upgrade prompts.
#[tauri::command]
pub async fn plans(app: AppHandle) -> Reply<Option<buraq_protocol::PlanCatalog>> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<App>();
        Ok(buraq_client::send::plans(&state.api()?)?)
    })
    .await
    .map_err(|error| format!("{error}"))?
}

/// Marks the browser address as the desktop app's, so the website keeps the person on connecting
/// this app (and starts on making an account when they have none) instead of its usual pages.
pub(crate) fn for_this_app(url: &tauri::Url, create: bool) -> String {
    let mut marked = url.clone();
    if let Some(fragment) = url.fragment() {
        let marker = if create { "desktop-new" } else { "desktop" };
        marked.set_fragment(Some(&format!("{fragment}/{marker}")));
    }
    marked.to_string()
}

#[tauri::command]
pub fn sign_in(app: AppHandle, create: Option<bool>) -> Reply<()> {
    let state = app.state::<App>();
    let cancel = Cancel::new();
    if let Some(earlier) = state
        .sign_in
        .lock()
        .expect("sign in")
        .replace(cancel.clone())
    {
        earlier.cancel();
    }
    let api = state.api()?;
    thread::spawn(move || {
        let result = (|| {
            let request = auth::start(&api, Purpose::Login)?;
            let browser = for_this_app(&request.browser_url, create.unwrap_or(false));
            let _ = app.opener().open_url(browser.as_str(), None::<&str>);
            let _ = app.emit(
                "account",
                Event::Code {
                    code: request.code.clone(),
                    url: browser.clone(),
                    device_url: request.device_url.clone(),
                    expires_in: request.expires_in,
                },
            );
            let token = auth::wait(&api, &request, &cancel)?;
            let state = app.state::<App>();
            session::keep(&api, &state.records, &token)
        })();
        let _ = app.emit(
            "account",
            match result {
                Ok(kept) => {
                    crate::inbox::watch(&app);
                    crate::tray::show(&app);
                    Event::SignedIn {
                        account: kept.account,
                    }
                }
                Err(error) => Event::Failed {
                    problem: error.into(),
                },
            },
        );
    });
    Ok(())
}

#[tauri::command]
pub fn cancel_sign_in(state: State<'_, App>) {
    if let Some(cancel) = state.sign_in.lock().expect("sign in").take() {
        cancel.cancel();
    }
}

#[tauri::command]
pub async fn sign_out(app: AppHandle) -> Reply<()> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<App>();
        let api = state.api()?;
        if let Some(cancel) = state.inbox_cancel.lock().expect("inbox monitor").take() {
            cancel.cancel();
        }
        if let Some(cancel) = state
            .inbox_enrollment
            .lock()
            .expect("inbox enrollment")
            .take()
        {
            cancel.cancel();
        }
        let _setup = state.inbox_registration.lock().expect("inbox setup");
        // The inbox key stays, so signing back in opens the same inbox.
        session::forget(&api, &state.records)?;
        crate::tray::inbox_count(&app, 0);
        Ok(())
    })
    .await
    .map_err(|error| format!("{error}"))?
}

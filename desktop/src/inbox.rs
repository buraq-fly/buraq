// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! Native inbox: the webview never owns device secrets or talks to the API.
use crate::state::{App, Reply};
use buraq_client::{
    Cancel,
    inbox::{self, DecryptedItem, InboxDevice, InboxMonitor},
    session,
};
use buraq_protocol::{ClientKind, DeliveryState, InboxPolicy};
use serde_json::{Value, json};
use std::{collections::HashSet, sync::atomic::Ordering, time::Duration};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_opener::OpenerExt;
fn credentials(
    app: &AppHandle,
) -> anyhow::Result<(buraq_client::http::Api, zeroize::Zeroizing<String>)> {
    let state = app.state::<App>();
    let api = state.api()?;
    let token = session::read_saved(&state.records, &api.origin)?
        .ok_or_else(|| anyhow::anyhow!("Sign in to receive inbox links"))?;
    Ok((api, token))
}
pub fn watch(app: &AppHandle) {
    let state = app.state::<App>();
    let cancel = Cancel::new();
    if let Some(old) = state
        .inbox_cancel
        .lock()
        .expect("inbox monitor")
        .replace(cancel.clone())
    {
        old.cancel();
    }
    let app = app.clone();
    std::thread::spawn(move || {
        let Ok((api, token)) = credentials(&app) else {
            return;
        };
        let state = app.state::<App>();
        let Ok(Some(device)) = InboxDevice::load(&state.records, &api) else {
            return;
        };
        if device.device_id.is_empty() || cancel.is_cancelled() {
            return;
        }
        let share = buraq_client::http::share_origin(&api.origin).unwrap_or_default();
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        let _monitor = InboxMonitor::start(&api, token.clone(), move || {
            let _ = tx.try_send(());
        });
        let mut known: Option<HashSet<String>> = None;
        while !cancel.is_cancelled() {
            if let Ok(list) = inbox::list_inbox(&api, &token, &device) {
                if let Some(previous) = &known {
                    let focused = app
                        .get_webview_window("main")
                        .is_some_and(|w| w.is_focused().unwrap_or(false))
                        && state.inbox_visible.load(Ordering::Relaxed);
                    if !focused {
                        let pins = buraq_client::verify::to_pinned(
                            buraq_client::verify::pins(
                                &state.records,
                                &api.origin,
                                &device.account_id,
                            )
                            .unwrap_or_default(),
                        );
                        for item in &list.items {
                            if item.state == DeliveryState::Inbox
                                && item.read_unix.is_none()
                                && !previous.contains(&item.delivery_id)
                            {
                                let (opened, confirmed) = device
                                    .decrypt_item_with_sender(item, &share)
                                    .unwrap_or((DecryptedItem::OtherDevice, false));
                                let own = device.proven_self(item, confirmed, &pins);
                                if own == Some(true) {
                                    continue;
                                }
                                let name = match opened {
                                    DecryptedItem::Ready { name, .. } => name,
                                    DecryptedItem::Locked { .. } => "Passphrase protected".into(),
                                    _ => "Open Buraq to see it".into(),
                                };
                                let body: String = buraq_protocol::sanitize_filename(&name)
                                    .chars()
                                    .take(64)
                                    .collect();
                                let title = if own == Some(false) {
                                    "Arrived from your other device".to_owned()
                                } else if item.is_self
                                    || item.sender_account_id == device.account_id
                                {
                                    "New inbox delivery".to_owned()
                                } else {
                                    let who: String =
                                        buraq_protocol::sanitize_filename(&item.sender_handle)
                                            .chars()
                                            .take(32)
                                            .collect();
                                    format!("@{who} sent you a file")
                                };
                                let _ = app.notification().builder().title(title).body(body).show();
                            }
                        }
                    }
                }
                known = Some(list.items.iter().map(|i| i.delivery_id.clone()).collect());
                crate::tray::inbox_count(&app, list.unread_count);
                let _ = app.emit("inbox-changed", list.unread_count);
            }
            while !cancel.is_cancelled() {
                match rx.recv_timeout(Duration::from_secs(1)) {
                    Ok(()) => break,
                    Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => return,
                    Err(_) => (),
                }
            }
        }
    });
}
async fn run<T: Send + 'static>(
    app: AppHandle,
    f: impl FnOnce(&AppHandle, &buraq_client::http::Api, &str) -> anyhow::Result<T> + Send + 'static,
) -> Reply<T> {
    tauri::async_runtime::spawn_blocking(move || {
        let (api, token) = credentials(&app)?;
        f(&app, &api, &token).map_err(crate::state::Problem::from)
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn inbox_enroll(app: AppHandle) -> Reply<()> {
    run(app, |app, api, token| {
        let state = app.state::<App>();
        let cancel = Cancel::new();
        {
            let mut active = state.inbox_enrollment.lock().expect("inbox enrollment");
            anyhow::ensure!(active.is_none(), "Inbox setup is already open.");
            *active = Some(cancel.clone());
        }
        let result = {
            let _guard = state.inbox_registration.lock().expect("inbox setup");
            cancel.check().and_then(|()| {
                InboxDevice::ensure_registered(
                    api,
                    &state.records,
                    token,
                    ClientKind::Desktop,
                    "Desktop app",
                    |request| {
                        app.emit(
                            "inbox-approval",
                            json!({
                                "code": request.code,
                                "deviceUrl": request.device_url,
                            }),
                        )?;
                        let browser = crate::account::for_this_app(&request.browser_url, false);
                        let _ = app.opener().open_url(browser.as_str(), None::<&str>);
                        Ok(())
                    },
                    &cancel,
                )
            })
        };
        *state.inbox_enrollment.lock().expect("inbox enrollment") = None;
        result?;
        if !cancel.is_cancelled() {
            watch(app);
        }
        Ok(())
    })
    .await
}

/// Stops an inbox setup still waiting for approval in the browser.
#[tauri::command]
pub fn inbox_cancel_enroll(state: tauri::State<'_, App>) {
    if let Some(cancel) = state
        .inbox_enrollment
        .lock()
        .expect("inbox enrollment")
        .take()
    {
        cancel.cancel();
    }
}

#[tauri::command]
pub async fn inbox_list(app: AppHandle) -> Reply<Value> {
    run(app,|app,api,token|{
    let state=app.state::<App>();
    let Some(device) = InboxDevice::load(&state.records, api)?.filter(|d| !d.device_id.is_empty()) else {
        return Ok(json!({"setupRequired": true}));
    };
    let list = match inbox::list_inbox(api, token, &device) {
        Err(error) if buraq_client::http::has_status(&error, buraq_client::http::Status::NOT_FOUND) => {
            return Ok(json!({"setupRequired": true}));
        }
        result => result?,
    };
    let share=buraq_client::http::share_origin(&api.origin)?;
    let pins = buraq_client::verify::to_pinned(buraq_client::verify::pins(&state.records, &api.origin, &device.account_id)?);
    let rows:Vec<Value>=list.items.iter().map(|item|{
        let (opened, confirmed) = match device.decrypt_item_with_sender(item, &share) {
            Ok((opened, confirmed)) => (Some(opened), confirmed),
            Err(_) => (None, false),
        };
        let trust = buraq_client::verify::sender_trust(item, confirmed, &pins);
        let own = device.proven_self(item, confirmed, &pins);
        let sender = if own.is_none() && (item.is_self || item.sender_account_id == device.account_id) {
            ""
        } else {
            &item.sender_handle
        };
        let (name,size)=match &opened {Some(DecryptedItem::Ready{name,size,..})=>(Some(name.as_str()),Some(*size)),_=>(None,None)};
        json!({
            "id": item.delivery_id,
            "transferId": item.transfer_id,
            "sender": sender,
            "self": own.is_some(),
            "fromHere": own == Some(true),
            "request": item.state == DeliveryState::Request,
            "unread": item.read_unix.is_none(),
            "created": item.created_unix,
            "expires": item.expires_unix,
            "downloadsLeft": u32::from(item.max_downloads).saturating_sub(item.download_count),
            "maxDownloads": item.max_downloads,
            "name": name,
            "size": size,
            "locked": matches!(opened, Some(DecryptedItem::Locked { .. })),
            "elsewhere": item.ciphertext.is_none(),
            "invalid": item.ciphertext.is_some() && opened.is_none(),
            "link": opened.as_ref().and_then(|o| o.link()),
            "senderTrust": trust.as_str(),
        })
    }).collect();
    Ok(json!({"items":rows,"unread":list.unread_count,"requests":list.requests_count,"newDevices":list.unacknowledged_devices}))
}).await
}
macro_rules! item_command {
    ($name:ident,$action:path) => {
        #[tauri::command]
        pub async fn $name(app: AppHandle, id: String) -> Reply<()> {
            run(app, move |_, api, token| $action(api, token, &id)).await
        }
    };
}
item_command!(inbox_read, inbox::mark_read);
item_command!(inbox_accept, inbox::accept_request);
item_command!(inbox_dismiss, inbox::dismiss);
item_command!(inbox_revoke_device, inbox::revoke_device);
#[tauri::command]
pub async fn inbox_settings(app: AppHandle) -> Reply<Value> {
    run(app, |_, api, token| {
        Ok(serde_json::to_value(inbox::get_settings(api, token)?)?)
    })
    .await
}
#[tauri::command]
pub async fn inbox_devices(app: AppHandle) -> Reply<Value> {
    run(app, |app, api, token| {
        let mut listed = serde_json::to_value(inbox::list_devices(api, token)?)?;
        let here = InboxDevice::load(&app.state::<App>().records, api)?.map(|d| d.device_id);
        listed["current"] = json!(here);
        Ok(listed)
    })
    .await
}

/// Whether each handle can take a delivery, checked once as the sender adds it.
#[tauri::command]
pub async fn inbox_check(app: AppHandle, handles: Vec<String>) -> Reply<Value> {
    run(app, move |_, api, token| {
        Ok(serde_json::to_value(inbox::check_recipients(
            api, token, &handles,
        )?)?)
    })
    .await
}
#[tauri::command]
pub async fn inbox_set_policy(app: AppHandle, policy: String) -> Reply<()> {
    run(app, move |_, api, token| {
        inbox::set_policy(
            api,
            token,
            InboxPolicy::parse(&policy).ok_or_else(|| anyhow::anyhow!("Invalid inbox policy"))?,
        )
    })
    .await
}
#[tauri::command]
pub async fn inbox_ack_devices(app: AppHandle) -> Reply<()> {
    run(app, |_, api, token| inbox::acknowledge_devices(api, token)).await
}
#[tauri::command]
pub async fn inbox_block(app: AppHandle, handle: String) -> Reply<()> {
    run(app, move |_, api, token| {
        inbox::block_handle(api, token, &handle)
    })
    .await
}
#[tauri::command]
pub async fn inbox_unblock(app: AppHandle, handle: String) -> Reply<()> {
    run(app, move |_, api, token| {
        inbox::unblock_handle(api, token, &handle)
    })
    .await
}
#[tauri::command]
pub fn inbox_visible(state: tauri::State<'_, App>, visible: bool) {
    state.inbox_visible.store(visible, Ordering::Relaxed);
}

#[tauri::command]
pub async fn inbox_deliver(
    app: AppHandle,
    link: String,
    recipients: Vec<String>,
    include_new_devices: Option<bool>,
) -> Reply<Value> {
    run(app, move |app, api, token| {
        let state = app.state::<App>();
        let device = InboxDevice::load(&state.records, api)?;
        let result = inbox::deliver_link(
            api,
            token,
            &state.records,
            &link,
            &recipients,
            device.as_ref(),
            include_new_devices.unwrap_or(false),
        )?;
        Ok(json!({ "results": result.results, "heldBack": result.held_back }))
    })
    .await
}

/// The safety number with a contact, their devices and any change since they were verified.
#[tauri::command]
pub async fn verify_prepare(app: AppHandle, handle: String) -> Reply<Value> {
    run(app, move |app, api, token| {
        let state = app.state::<App>();
        let found = buraq_client::verify::prepare(api, token, &state.records, &handle).map_err(|e| {
            if buraq_client::http::has_status(&e, buraq_client::http::Status::NOT_FOUND) {
                anyhow::anyhow!(
                    "You can verify people you have exchanged deliveries with, accepted, or can deliver to."
                )
            } else {
                e
            }
        })?;
        Ok(serde_json::to_value(found)?)
    })
    .await
}

/// Pins the devices the safety number was computed from. Recomputes it first, and refuses if
/// the devices changed since the number was shown.
#[tauri::command]
pub async fn verify_confirm(app: AppHandle, handle: String, safety_number: String) -> Reply<Value> {
    run(app, move |app, api, token| {
        let state = app.state::<App>();
        let fresh = buraq_client::verify::prepare(api, token, &state.records, &handle)?;
        anyhow::ensure!(
            fresh.safety_number == safety_number,
            "Their devices changed while you were comparing. Compare the new number."
        );
        Ok(serde_json::to_value(buraq_client::verify::confirm(
            &state.records,
            &api.origin,
            &fresh,
        )?)?)
    })
    .await
}

#[tauri::command]
pub async fn verify_forget(app: AppHandle, account_id: String) -> Reply<bool> {
    run(app, move |app, api, token| {
        let state = app.state::<App>();
        let me = inbox::account_id(api, token)?;
        buraq_client::verify::forget(&state.records, &api.origin, &me, &account_id)
    })
    .await
}

/// Everyone verified on this computer, keyed by account id.
#[tauri::command]
pub async fn verify_list(app: AppHandle) -> Reply<Value> {
    run(app, move |app, api, token| {
        let state = app.state::<App>();
        let me = inbox::account_id(api, token)?;
        Ok(serde_json::to_value(buraq_client::verify::pins(
            &state.records,
            &api.origin,
            &me,
        )?)?)
    })
    .await
}

#[tauri::command]
pub async fn inbox_remove_approved(app: AppHandle, handle: String) -> Reply<()> {
    run(app, move |_, api, token| {
        inbox::remove_approved(api, token, &handle)
    })
    .await
}

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! The tray icon: send or receive without opening the window first, and the place Buraq lives
//! while a transfer finishes in the background.

use crate::state::{App, Arrival};
use tauri::{
    AppHandle, Emitter, Manager,
    image::Image,
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_dialog::DialogExt;

pub fn build(app: &AppHandle) -> tauri::Result<()> {
    let item = |id: &str, text: &str| MenuItem::with_id(app, id, text, true, None::<&str>);
    let inbox_item = item("inbox", "Inbox")?;
    *app.state::<App>().inbox_menu.lock().expect("inbox menu") = Some(inbox_item.clone());
    let menu = Menu::with_items(
        app,
        &[
            &item("send-files", "Send files…")?,
            &item("send-folder", "Send a folder…")?,
            &inbox_item,
            &item("receive", "Receive a link…")?,
            &PredefinedMenuItem::separator(app)?,
            &item("show", "Show Buraq")?,
            &item("quit", "Quit Buraq")?,
        ],
    )?;
    // macOS draws menu bar icons itself from a black template, in light and dark alike.
    let (icon, template) = if cfg!(target_os = "macos") {
        (
            Image::from_bytes(include_bytes!("../icons/tray-template.png"))?,
            true,
        )
    } else {
        (
            Image::from_bytes(include_bytes!("../icons/tray.png"))?,
            false,
        )
    };
    TrayIconBuilder::with_id("main")
        .icon(icon)
        .icon_as_template(template)
        .tooltip("Buraq")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "send-files" => pick(app, false),
            "send-folder" => pick(app, true),
            "receive" => receive(app),
            "inbox" => {
                let _ = app.emit("navigate", "inbox");
                show(app);
            }
            "show" => show(app),
            "quit" => quit(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show(tray.app_handle());
            }
        })
        .build(app)?;
    Ok(())
}

/// Brings the window forward, wherever it was.
pub fn show(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    let _ = app.set_activation_policy(tauri::ActivationPolicy::Regular);
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// The picker opens straight from the tray; the window appears with the choice in it.
pub fn pick(app: &AppHandle, folder: bool) {
    let app = app.clone();
    std::thread::spawn(move || {
        let dialog = app.dialog().file().set_title(if folder {
            "Choose a folder to send"
        } else {
            "Choose files to send"
        });
        let chosen = if folder {
            dialog.blocking_pick_folders()
        } else {
            dialog.blocking_pick_files()
        };
        let paths: Vec<_> = chosen
            .unwrap_or_default()
            .into_iter()
            .filter_map(|path| path.into_path().ok())
            .collect();
        if !paths.is_empty() {
            crate::launch::deliver(&app, vec![Arrival::Send { paths }]);
        }
    });
}

/// Opens receiving, with a copied link already filled in.
fn receive(app: &AppHandle) {
    let copied = app
        .clipboard()
        .read_text()
        .ok()
        .map(|text| text.trim().to_owned())
        .filter(|text| buraq_client::receive::looks_like_link(text));
    match copied {
        Some(link) => crate::launch::deliver(app, vec![Arrival::Receive { link }]),
        None => {
            let _ = app.emit("navigate", "receive");
            show(app);
        }
    }
}

/// Stops anything in flight first, so no half-sent link is left behind.
fn quit(app: &AppHandle) {
    let state = app.state::<App>();
    let jobs: Vec<_> = state
        .jobs
        .lock()
        .expect("jobs")
        .values()
        .map(|job| job.cancel.clone())
        .collect();
    for cancel in &jobs {
        cancel.cancel();
    }
    let app = app.clone();
    std::thread::spawn(move || {
        // A cancelled send deletes its transfer; give that a moment to reach the service.
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while app.state::<App>().busy() && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        app.exit(0);
    });
}

/// The window was closed: Buraq stays in the tray. Said once, the first time, so nobody wonders
/// where it went or thinks it quit.
pub fn closed_window(app: &AppHandle) {
    let busy = app.state::<App>().busy();
    let told = app
        .path()
        .app_config_dir()
        .ok()
        .map(|dir| dir.join("told-about-tray"));
    let first = told.as_ref().is_some_and(|path| !path.exists());
    let place = if cfg!(target_os = "macos") {
        "menu bar"
    } else {
        "tray"
    };
    if busy {
        crate::jobs::notify(
            app,
            "Transfer still running",
            &format!("Your transfer carries on. Buraq stays in the {place} until it finishes."),
        );
    } else if first {
        crate::jobs::notify(
            app,
            "Buraq is still running",
            &format!(
                "It stays in the {place}, so Send with Buraq works from any folder. Quit it from there."
            ),
        );
    }
    if first && let Some(path) = told {
        if let Some(dir) = path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        let _ = std::fs::write(path, b"");
    }
}

pub fn inbox_count(app: &AppHandle, count: u32) {
    if let Some(item) = app
        .state::<App>()
        .inbox_menu
        .lock()
        .expect("inbox menu")
        .as_ref()
    {
        let _ = item.set_text(if count == 0 {
            "Inbox".to_owned()
        } else {
            format!("Inbox ({count} unread)")
        });
    }
}

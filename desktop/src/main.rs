// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! Buraq for the desktop. The window is the same design as the web app; everything that touches
//! files, the network or the operating system happens here, in Rust, through `buraq_client`,
//! the engine the command line uses too.

// No console window behind the app on Windows.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod account;
mod autostart;
mod awake;
mod commands;
mod inbox;
mod integration;
mod jobs;
mod launch;
mod nearby;
mod state;
mod tray;
mod update;
mod window;

use state::App;
use tauri::{Manager, RunEvent, WindowEvent};

fn main() {
    buraq_client::http::identify(buraq_protocol::App::Desktop, env!("CARGO_PKG_VERSION"));
    let app = tauri::Builder::default()
        // A right-click, an "Open With" or a second launch lands in the window already open.
        .plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
            launch::arrived(app, argv.into_iter().skip(1), Some(cwd.into()));
        }))
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let initial_args: Vec<String> = std::env::args().skip(1).collect();
            let background = launch::is_background(initial_args.iter().map(String::as_str))
                && !initial_args.iter().any(|arg| arg == "--pick")
                && launch::parse(initial_args.clone(), None).is_empty();
            app.manage(App::open()?);
            if let Some(main) = app.get_webview_window("main") {
                // Hidden until sized, so it never jumps on screen.
                window::place(&main);
                if !background {
                    let _ = main.show();
                }
            }
            #[cfg(target_os = "macos")]
            if background {
                let _ = app
                    .handle()
                    .set_activation_policy(tauri::ActivationPolicy::Accessory);
            }
            app.manage(update::UpdateCheck::default());
            commands::watch_saved_links(app.handle(), app.path().app_data_dir().ok());
            tray::build(app.handle())?;
            inbox::watch(app.handle());
            integration::refresh(app.handle(), background);
            autostart::refresh(app.handle());
            update::watch(app.handle());
            launch::arrived(app.handle(), initial_args, None);
            Ok(())
        })
        .on_window_event(|window, event| {
            // Closing the window keeps Buraq running in the tray, ready for a right-click, on
            // every system. It quits only from the tray (or the app menu on macOS).
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                window::remember(window);
                let _ = window.hide();
                tray::closed_window(window.app_handle());
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::pending,
            commands::scan,
            commands::pick,
            commands::send,
            commands::cancel,
            commands::retry_job,
            commands::resume_upload,
            commands::links,
            commands::link_downloads,
            commands::link_count,
            commands::close_link,
            commands::export_links_backup,
            commands::import_links_backup,
            commands::unlock_saved_links,
            commands::hide_saved_links,
            commands::set_saved_links_passphrase,
            commands::copy,
            commands::clipboard_link,
            commands::find,
            commands::unlock,
            commands::receive,
            commands::downloads_folder,
            commands::choose_folder,
            commands::reveal,
            commands::open_url,
            commands::open_mail,
            commands::qr,
            commands::save_qr_png,
            nearby::nearby_setting,
            nearby::set_nearby,
            nearby::nearby_stop,
            nearby::nearby_send,
            nearby::nearby_is_code,
            nearby::nearby_find,
            nearby::nearby_cancel_find,
            nearby::nearby_decline,
            nearby::nearby_receive,
            inbox::inbox_list,
            inbox::inbox_enroll,
            inbox::inbox_cancel_enroll,
            inbox::inbox_deliver,
            inbox::inbox_check,
            inbox::inbox_read,
            inbox::inbox_accept,
            inbox::inbox_dismiss,
            inbox::inbox_settings,
            inbox::inbox_set_policy,
            inbox::inbox_devices,
            inbox::inbox_revoke_device,
            inbox::inbox_ack_devices,
            inbox::inbox_block,
            inbox::inbox_unblock,
            inbox::inbox_remove_approved,
            inbox::inbox_visible,
            inbox::verify_prepare,
            inbox::verify_confirm,
            inbox::verify_forget,
            inbox::verify_list,
            account::account,
            account::acknowledge_gift,
            account::transfer_options,
            account::upload_speed,
            account::plans,
            account::sign_in,
            account::cancel_sign_in,
            account::sign_out,
            integration::integration,
            integration::set_integration,
            integration::add_extension,
            autostart::autostart_setting,
            autostart::set_autostart,
            update::check_update,
            update::install_update,
        ])
        .build(tauri::generate_context!())
        .expect("Buraq could not start");
    app.run(|app, event| match event {
        // Finder's "Open With", a file dropped on the Dock icon, or a link opened with Buraq.
        #[cfg(target_os = "macos")]
        RunEvent::Opened { urls } => launch::opened(app, urls),
        // Clicking the Dock icon with no window showing.
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => tray::show(app),
        // Without a window the app lives on in the tray while a transfer runs.
        RunEvent::ExitRequested { api, code, .. }
            if code.is_none() && app.state::<App>().busy() =>
        {
            api.prevent_exit();
        }
        _ => {}
    });
}

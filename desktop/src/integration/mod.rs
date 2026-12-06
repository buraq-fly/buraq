// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! "Send with Buraq" where people already are: the file manager's right-click menu.
//!
//! It is on unless the person turns it off, and every launch checks it again, so it survives
//! updates, a moved AppImage or a file manager that rewrote its settings. Nothing needs admin
//! rights: everything lives in the person's own settings, and comes out again when turned off.

#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "macos")]
pub mod macos;
#[cfg(windows)]
mod windows;

#[cfg(target_os = "linux")]
use linux as platform;
#[cfg(target_os = "macos")]
use macos as platform;
#[cfg(windows)]
use windows as platform;

use crate::state::Reply;
use serde::Serialize;
use std::{fs, path::PathBuf};
use tauri::{AppHandle, Manager};

/// What the settings screen shows.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    /// The person can switch it; on macOS the system owns the switch.
    pub switchable: bool,
    pub enabled: bool,
    /// Where "Send with Buraq" appears, in words.
    pub places: Vec<String>,
    /// Anything the person should know, such as a file manager to restart.
    pub note: Option<String>,
    /// One system package would make it better (Linux: Files' extension support).
    pub upgrade: bool,
}

/// Strips Windows' `\\?\` extended-length path prefix (`\\?\C:\...` -> `C:\...`,
/// `\\?\UNC\server\share` -> `\\server\share`) so ShellExecute / File Explorer verbs work.
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn strip_windows_verbatim(path: &str) -> String {
    if let Some(rest) = path.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = path.strip_prefix(r"\\?\") {
        rest.to_owned()
    } else {
        path.to_owned()
    }
}

/// The program a right-click should start: the AppImage itself when running from one.
#[cfg(not(target_os = "macos"))]
pub fn program() -> std::io::Result<PathBuf> {
    if let Some(image) = std::env::var_os("APPIMAGE") {
        return Ok(PathBuf::from(image));
    }
    #[cfg(windows)]
    {
        let exe = std::env::current_exe()?;
        Ok(PathBuf::from(strip_windows_verbatim(
            &exe.to_string_lossy(),
        )))
    }
    #[cfg(not(windows))]
    {
        std::env::current_exe()?.canonicalize()
    }
}

fn switch_file(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_config_dir()
        .ok()
        .map(|dir| dir.join("file-manager-off"))
}

/// The person turned it off.
fn turned_off(app: &AppHandle) -> bool {
    switch_file(app).is_some_and(|path| path.exists())
}

/// Puts the menu entries back as they should be. Runs at every launch, quietly.
pub fn refresh(
    app: &AppHandle,
    #[cfg_attr(not(target_os = "linux"), allow(unused_variables))] background: bool,
) {
    #[cfg(target_os = "macos")]
    macos::register(app);
    // buraq:// opens the app from the website. macOS takes it from Info.plist, Linux packages
    // from their desktop entry; Windows needs it written for this person.
    #[cfg(windows)]
    if let Err(error) = windows::register_scheme() {
        eprintln!("could not register buraq:// links: {error:#}");
    }
    if turned_off(app) {
        return;
    }
    if let Err(error) = platform::install() {
        eprintln!("could not add Send with Buraq to the file manager: {error:#}");
    }
    // Linux: once, without being asked, add what Files needs for a top-level menu item. The
    // system shows its own password prompt; the window says why. Cancelling is remembered.
    // Never interrupt a silent background login launch with a system password prompt.
    #[cfg(target_os = "linux")]
    if !background
        && linux::can_add_extension()
        && let Some(asked) = app
            .path()
            .app_config_dir()
            .ok()
            .map(|dir| dir.join("files-extension-asked"))
        && !asked.exists()
    {
        if let Some(dir) = asked.parent() {
            let _ = fs::create_dir_all(dir);
        }
        let _ = fs::write(&asked, b"");
        let app = app.clone();
        std::thread::spawn(move || {
            use tauri::Emitter;
            let _ = app.emit("setup", "files");
            let done = linux::add_extension();
            let _ = app.emit(
                "setup",
                if matches!(done, Ok(true)) {
                    "files-done"
                } else {
                    "files-skipped"
                },
            );
        });
    }
}

/// Settings' "Add to Files" button: the same step, asked for again.
#[tauri::command]
pub async fn add_extension(app: AppHandle) -> Reply<Status> {
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(target_os = "linux")]
        linux::add_extension()?;
        Ok(platform::status(!turned_off(&app)))
    })
    .await
    .map_err(|error| format!("{error}"))?
}

#[tauri::command]
pub fn integration(app: AppHandle) -> Status {
    platform::status(!turned_off(&app))
}

#[tauri::command]
pub async fn set_integration(app: AppHandle, enabled: bool) -> Reply<Status> {
    tauri::async_runtime::spawn_blocking(move || {
        let switch = switch_file(&app).ok_or_else(|| "No settings folder.".to_owned())?;
        if enabled {
            let _ = fs::remove_file(&switch);
            platform::install()?;
        } else {
            if let Some(dir) = switch.parent() {
                fs::create_dir_all(dir).map_err(anyhow::Error::from)?;
            }
            fs::write(&switch, b"").map_err(anyhow::Error::from)?;
            platform::remove()?;
        }
        Ok(platform::status(enabled))
    })
    .await
    .map_err(|error| format!("{error}"))?
}

#[cfg(test)]
mod tests {
    use super::strip_windows_verbatim;

    #[test]
    fn strips_windows_verbatim_prefixes() {
        assert_eq!(
            strip_windows_verbatim(r"\\?\C:\Users\ADMIN\AppData\Local\Buraq\buraq-desktop.exe"),
            r"C:\Users\ADMIN\AppData\Local\Buraq\buraq-desktop.exe"
        );
        assert_eq!(
            strip_windows_verbatim(r"\\?\UNC\fileserver\share\buraq-desktop.exe"),
            r"\\fileserver\share\buraq-desktop.exe"
        );
        assert_eq!(
            strip_windows_verbatim(r"C:\Program Files\Buraq\buraq-desktop.exe"),
            r"C:\Program Files\Buraq\buraq-desktop.exe"
        );
    }
}

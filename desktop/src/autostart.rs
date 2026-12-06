// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! Starts Buraq quietly in the tray (or menu bar on macOS) when the person signs into their
//! computer, so inbox notifications, Nearby transfers, and right-click sends are ready right away.
//!
//! Enabled by default unless the person turns it off. Every launch refreshes the entry so it
//! follows updates or a moved AppImage without needing admin rights.

use crate::state::Reply;
use serde::Serialize;
use std::{
    fs, io,
    path::{Path, PathBuf},
};
use tauri::{AppHandle, Manager};

/// What the desktop settings screen shows.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub enabled: bool,
    pub available: bool,
    pub place: String,
    pub note: Option<String>,
}

fn switch_file(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_config_dir()
        .ok()
        .map(|dir| dir.join("autostart-off"))
}

fn turned_off(app: &AppHandle) -> bool {
    switch_file(app).is_some_and(|path| path.exists())
}

fn place_name() -> &'static str {
    if cfg!(target_os = "macos") {
        "menu bar"
    } else {
        "tray"
    }
}

/// Ensures the OS login entry matches this executable when autostart is enabled.
/// Runs quietly on every launch.
pub fn refresh(app: &AppHandle) {
    if turned_off(app) {
        return;
    }
    if let Err(error) = platform::install(false) {
        eprintln!("could not configure Buraq to start at login: {error:#}");
    }
}

#[tauri::command]
pub fn autostart_setting(app: AppHandle) -> Status {
    platform::status(!turned_off(&app))
}

#[tauri::command]
pub async fn set_autostart(app: AppHandle, enabled: bool) -> Reply<Status> {
    tauri::async_runtime::spawn_blocking(move || {
        let switch = switch_file(&app).ok_or_else(|| "No settings folder.".to_owned())?;
        if enabled {
            let _ = fs::remove_file(&switch);
            platform::install(true).map_err(|e| format!("{e}"))?;
        } else {
            if let Some(dir) = switch.parent() {
                fs::create_dir_all(dir).map_err(|e| format!("{e}"))?;
            }
            fs::write(&switch, b"").map_err(|e| format!("{e}"))?;
            platform::remove().map_err(|e| format!("{e}"))?;
        }
        Ok(platform::status(enabled))
    })
    .await
    .map_err(|error| format!("{error}"))?
}

#[cfg_attr(windows, allow(dead_code))]
fn write_if_changed(path: &Path, body: &str) -> io::Result<()> {
    if fs::read_to_string(path).ok().as_deref() == Some(body) {
        return Ok(());
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension("buraq-tmp");
    fs::write(&tmp, body)?;
    fs::rename(&tmp, path)?;
    Ok(())
}

/// Quotes an executable path per the FreeDesktop Desktop Entry Exec specification.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn desktop_exec_quote(path: &str) -> String {
    let mut out = String::with_capacity(path.len() + 2);
    out.push('"');
    for ch in path.chars() {
        match ch {
            '\\' | '"' | '`' | '$' => {
                out.push('\\');
                out.push(ch);
            }
            '%' => out.push_str("%%"),
            _ => out.push(ch),
        }
    }
    out.push('"');
    out
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn desktop_entry(program: &str) -> String {
    let exec = desktop_exec_quote(program);
    let try_exec = if program.contains('\n') || program.contains('\r') || program.contains('\0') {
        String::new()
    } else {
        format!("TryExec={program}\n")
    };
    format!(
        "[Desktop Entry]\n\
         Type=Application\n\
         Version=1.0\n\
         Name=Buraq\n\
         Comment=Encrypted file handoff\n\
         Exec={exec} --background\n\
         {try_exec}\
         Icon=buraq-desktop\n\
         Terminal=false\n\
         StartupNotify=false\n\
         X-GNOME-Autostart-enabled=true\n\
         X-KDE-autostart-after=panel\n"
    )
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn xml_escape(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            _ => out.push(ch),
        }
    }
    out
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn launch_agent_plist(program: &str) -> String {
    let escaped = xml_escape(program);
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
         <!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n\
         <plist version=\"1.0\">\n\
         <dict>\n\
         \t<key>Label</key>\n\
         \t<string>fly.buraq.desktop</string>\n\
         \t<key>ProgramArguments</key>\n\
         \t<array>\n\
         \t\t<string>{escaped}</string>\n\
         \t\t<string>--background</string>\n\
         \t</array>\n\
         \t<key>RunAtLoad</key>\n\
         \t<true/>\n\
         \t<key>KeepAlive</key>\n\
         \t<false/>\n\
         \t<key>LimitLoadToSessionType</key>\n\
         \t<string>Aqua</string>\n\
         \t<key>ProcessType</key>\n\
         \t<string>Interactive</string>\n\
         </dict>\n\
         </plist>\n"
    )
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn is_ephemeral_macos_path(path: &str) -> bool {
    path.starts_with("/Volumes/") || path.contains("/AppTranslocation/")
}

#[cfg(target_os = "linux")]
mod platform {
    use super::*;

    fn autostart_file() -> Option<PathBuf> {
        let config = std::env::var_os("XDG_CONFIG_HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config")))?;
        Some(config.join("autostart").join("buraq-desktop.desktop"))
    }

    pub fn install(_explicit: bool) -> io::Result<()> {
        let Some(path) = autostart_file() else {
            return Ok(());
        };
        let program = crate::integration::program()?;
        let body = desktop_entry(&program.to_string_lossy());
        write_if_changed(&path, &body)
    }

    pub fn remove() -> io::Result<()> {
        if let Some(path) = autostart_file() {
            match fs::remove_file(path) {
                Ok(()) => {}
                Err(e) if e.kind() == io::ErrorKind::NotFound => {}
                Err(e) => return Err(e),
            }
        }
        Ok(())
    }

    pub fn status(enabled: bool) -> Status {
        let available = autostart_file().is_some();
        Status {
            enabled: enabled && available,
            available,
            place: place_name().into(),
            note: None,
        }
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use super::*;

    const INSTALLED_BINARY: &str = "/Applications/Buraq.app/Contents/MacOS/buraq-desktop";

    fn plist_path() -> Option<PathBuf> {
        let home = std::env::var_os("HOME")?;
        Some(
            PathBuf::from(home)
                .join("Library")
                .join("LaunchAgents")
                .join("fly.buraq.desktop.plist"),
        )
    }

    fn stable_program() -> io::Result<Option<PathBuf>> {
        let exe = std::env::current_exe()?.canonicalize()?;
        let text = exe.to_string_lossy();
        if is_ephemeral_macos_path(&text) {
            let installed = PathBuf::from(INSTALLED_BINARY);
            if installed.exists() {
                return Ok(Some(installed));
            }
            return Ok(None);
        }
        Ok(Some(exe))
    }

    pub fn install(explicit: bool) -> io::Result<()> {
        let Some(plist) = plist_path() else {
            return Ok(());
        };
        let Some(program) = stable_program()? else {
            if explicit {
                return Err(io::Error::other(
                    "Move Buraq to Applications before turning on start at login.",
                ));
            }
            return Ok(());
        };
        let body = launch_agent_plist(&program.to_string_lossy());
        write_if_changed(&plist, &body)
    }

    pub fn remove() -> io::Result<()> {
        if let Some(plist) = plist_path() {
            match fs::remove_file(plist) {
                Ok(()) => {}
                Err(e) if e.kind() == io::ErrorKind::NotFound => {}
                Err(e) => return Err(e),
            }
        }
        Ok(())
    }

    pub fn status(enabled: bool) -> Status {
        let stable = stable_program().ok().flatten().is_some();
        let available = plist_path().is_some() && stable;
        let note = if !stable {
            Some("Move Buraq to Applications to start it automatically at login.".into())
        } else {
            None
        };
        Status {
            enabled: enabled && available,
            available,
            place: place_name().into(),
            note,
        }
    }
}

#[cfg(windows)]
mod platform {
    use super::*;
    use winreg::{RegKey, enums::*};

    const RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
    const APPROVED_KEY: &str =
        r"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run";
    const VALUE_NAME: &str = "Buraq";

    fn disabled_in_windows_settings() -> bool {
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let Ok(key) = hkcu.open_subkey_with_flags(APPROVED_KEY, KEY_READ) else {
            return false;
        };
        let Ok(raw) = key.get_raw_value(VALUE_NAME) else {
            return false;
        };
        raw.bytes.first().is_some_and(|b| b & 1 == 1)
    }

    pub fn install(explicit: bool) -> io::Result<()> {
        let program = crate::integration::program()?;
        let cmd = format!("\"{}\" --background", program.to_string_lossy());
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let (key, _) = hkcu.create_subkey(RUN_KEY)?;
        let current: Option<String> = key.get_value(VALUE_NAME).ok();
        if current.as_deref() != Some(cmd.as_str()) {
            key.set_value(VALUE_NAME, &cmd)?;
        }
        if explicit && let Ok(approved) = hkcu.open_subkey_with_flags(APPROVED_KEY, KEY_WRITE) {
            let _ = approved.delete_value(VALUE_NAME);
        }
        Ok(())
    }

    pub fn remove() -> io::Result<()> {
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        if let Ok(key) = hkcu.open_subkey_with_flags(RUN_KEY, KEY_WRITE) {
            let _ = key.delete_value(VALUE_NAME);
        }
        if let Ok(approved) = hkcu.open_subkey_with_flags(APPROVED_KEY, KEY_WRITE) {
            let _ = approved.delete_value(VALUE_NAME);
        }
        Ok(())
    }

    pub fn status(enabled: bool) -> Status {
        if enabled && disabled_in_windows_settings() {
            return Status {
                enabled: false,
                available: true,
                place: place_name().into(),
                note: Some(
                    "Turned off in Windows Startup apps. Switch it on here or in Task Manager."
                        .into(),
                ),
            };
        }
        Status {
            enabled,
            available: true,
            place: place_name().into(),
            note: None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn desktop_entry_quotes_spaces_and_special_chars() {
        let body = desktop_entry("/home/a user/Apps/Buraq$100%.AppImage");
        assert!(body.contains(r#"Exec="/home/a user/Apps/Buraq\$100%%.AppImage" --background"#));
        assert!(body.contains("TryExec=/home/a user/Apps/Buraq$100%.AppImage\n"));
        assert!(body.contains("StartupNotify=false\n"));
        assert!(body.contains("X-GNOME-Autostart-enabled=true\n"));
        assert!(body.contains("X-KDE-autostart-after=panel\n"));
    }

    #[test]
    fn macos_plist_escapes_xml_and_sets_background_args() {
        let plist = launch_agent_plist("/Applications/Buraq & Co.app/Contents/MacOS/buraq-desktop");
        assert!(plist.contains("<string>fly.buraq.desktop</string>"));
        assert!(plist.contains(
            "<string>/Applications/Buraq &amp; Co.app/Contents/MacOS/buraq-desktop</string>"
        ));
        assert!(plist.contains("<string>--background</string>"));
        assert!(plist.contains("<key>RunAtLoad</key>\n\t<true/>"));
        assert!(plist.contains("<key>KeepAlive</key>\n\t<false/>"));
        assert!(plist.contains("<key>LimitLoadToSessionType</key>\n\t<string>Aqua</string>"));
    }

    #[test]
    fn detects_ephemeral_macos_mounts() {
        assert!(is_ephemeral_macos_path(
            "/Volumes/Buraq/Buraq.app/Contents/MacOS/buraq-desktop"
        ));
        assert!(is_ephemeral_macos_path(
            "/private/var/folders/xx/yy/T/AppTranslocation/ABC/d/Buraq.app/Contents/MacOS/buraq-desktop"
        ));
        assert!(!is_ephemeral_macos_path(
            "/Applications/Buraq.app/Contents/MacOS/buraq-desktop"
        ));
    }
}

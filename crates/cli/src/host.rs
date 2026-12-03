// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! What this computer can do: open a browser, reach a clipboard, or neither.

use base64::{Engine, engine::general_purpose::STANDARD};
use reqwest::Url;
use std::{
    env,
    io::{self, IsTerminal, Write},
    path::Path,
    process::{Command, Stdio},
    thread,
};

fn set(name: &str) -> bool {
    env::var_os(name).is_some_and(|value| !value.is_empty())
}
fn wsl() -> bool {
    cfg!(target_os = "linux") && set("WSL_DISTRO_NAME")
}
/// Over SSH, or in a hosted or containerized workspace.
pub fn remote() -> bool {
    [
        "SSH_CONNECTION",
        "SSH_CLIENT",
        "SSH_TTY",
        "CODESPACES",
        "GITPOD_WORKSPACE_ID",
        "REMOTE_CONTAINERS",
    ]
    .into_iter()
    .any(set)
        || Path::new("/.dockerenv").exists()
        || Path::new("/run/.containerenv").exists()
}
/// Why this computer should not open a browser, if it should not.
pub fn no_browser() -> Option<&'static str> {
    if set("BURAQ_NO_BROWSER") {
        Some("BURAQ_NO_BROWSER is set")
    } else if remote() {
        Some("this is a remote session")
    } else if cfg!(all(unix, not(target_os = "macos")))
        && !wsl()
        && !set("DISPLAY")
        && !set("WAYLAND_DISPLAY")
    {
        Some("there is no desktop here")
    } else {
        None
    }
}

pub fn open_browser(url: &Url) -> bool {
    let launchers: &[(&str, &[&str])] = if cfg!(windows) {
        &[("rundll32.exe", &["url.dll,FileProtocolHandler"])]
    } else if cfg!(target_os = "macos") {
        &[("open", &[])]
    } else if wsl() {
        &[
            ("wslview", &[]),
            ("rundll32.exe", &["url.dll,FileProtocolHandler"]),
        ]
    } else {
        &[("xdg-open", &[]), ("gio", &["open"])]
    };
    for (name, args) in launchers {
        let child = Command::new(name)
            .args(*args)
            .arg(url.as_str())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn();
        // A launcher may wait until the window closes.
        if let Ok(mut child) = child {
            thread::spawn(move || {
                let _ = child.wait();
            });
            return true;
        }
    }
    false
}

pub enum Copied {
    Yes,
    /// Sent to the terminal, which puts it on the clipboard of the computer in front of you.
    Asked,
    No,
}

pub fn copy(text: &str) -> Copied {
    if !remote() && copy_here(text) {
        return Copied::Yes;
    }
    let mut err = io::stderr();
    if remote() && err.is_terminal() {
        // OSC 52 crosses SSH, which clipboard programs cannot.
        let sequence = format!("\x1b]52;c;{}\x07", STANDARD.encode(text));
        if err
            .write_all(sequence.as_bytes())
            .and_then(|()| err.flush())
            .is_ok()
        {
            return Copied::Asked;
        }
    }
    Copied::No
}

fn copy_here(text: &str) -> bool {
    let commands: &[(&str, &[&str])] = if cfg!(target_os = "macos") {
        &[("pbcopy", &[])]
    } else if cfg!(windows) || wsl() {
        &[("clip.exe", &[])]
    } else {
        &[
            ("wl-copy", &[]),
            ("xclip", &["-selection", "clipboard"]),
            ("xsel", &["--clipboard", "--input"]),
        ]
    };
    commands.iter().any(|(name, args)| {
        let Ok(mut child) = Command::new(name)
            .args(*args)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
        else {
            return false;
        };
        let wrote = child
            .stdin
            .take()
            .is_some_and(|mut pipe| pipe.write_all(text.as_bytes()).is_ok());
        child.wait().is_ok_and(|status| status.success()) && wrote
    })
}

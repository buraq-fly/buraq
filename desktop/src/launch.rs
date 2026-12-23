// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! Everything the operating system hands Buraq: files from a right-click, "Open With", the Dock
//! or a drop on the app icon, and links opened with it. All of it ends up in the one window.
//!
//! A file manager may start Buraq once per selected file (Explorer does, with more than one
//! selected). Each of those launches forwards its paths here, and the window gathers paths that
//! arrive close together into a single selection.

use crate::state::{App, Arrival};
use buraq_client::receive::looks_like_link;
use std::path::PathBuf;
use tauri::{AppHandle, Emitter, Manager};

/// Reads command-line arguments: `--send <paths>`, `--receive <link>`, or bare paths and
/// links, as file managers pass them.
pub fn parse(args: impl IntoIterator<Item = String>, cwd: Option<PathBuf>) -> Vec<Arrival> {
    let args: Vec<String> = args.into_iter().collect();
    // buraq://, which the website uses to bring this window forward. It carries nothing, and any
    // page can open it, so nothing that comes with it counts either: on Windows a quote in the
    // address could otherwise add arguments of its own, such as a path on someone else's server,
    // where only looking for the file signs this computer in to it.
    if args.iter().any(|arg| is_scheme(arg)) {
        return Vec::new();
    }
    let mut paths = Vec::new();
    let mut links = Vec::new();
    for arg in args {
        match arg.as_str() {
            "--send" | "--receive" | "--" => continue,
            // Flags the platform adds, such as macOS's -psn_ process number.
            flag if flag.starts_with('-') => continue,
            link if looks_like_link(link) => links.push(link.to_owned()),
            uri if uri.starts_with("file://") => {
                // Launchers pass %U as percent-encoded URIs: file:///home/me/My%20File.txt
                if let Some(path) = tauri::Url::parse(uri)
                    .ok()
                    .and_then(|url| url.to_file_path().ok())
                    && path.exists()
                {
                    paths.push(path);
                }
            }
            path => {
                let path = PathBuf::from(path);
                let path = match (&cwd, path.is_relative()) {
                    (Some(cwd), true) => cwd.join(path),
                    _ => path,
                };
                if path.exists() {
                    paths.push(path);
                }
            }
        }
    }
    let mut arrivals: Vec<Arrival> = links
        .into_iter()
        .map(|link| Arrival::Receive { link })
        .collect();
    if !paths.is_empty() {
        arrivals.push(Arrival::Send { paths });
    }
    arrivals
}

/// Scheme names ignore case.
fn is_scheme(arg: &str) -> bool {
    arg.get(..6)
        .is_some_and(|start| start.eq_ignore_ascii_case("buraq:"))
}

/// True when launched with `--background` (e.g. from OS login autostart).
pub fn is_background<'a>(args: impl IntoIterator<Item = &'a str>) -> bool {
    args.into_iter().any(|arg| arg == "--background")
}

/// Hands arguments from this or another launch to the window, and brings it forward unless
/// launched silently with `--background` and nothing to open.
/// `--pick` (the app menu's "Send files…") opens the file picker straight away.
pub fn arrived(app: &AppHandle, args: impl IntoIterator<Item = String>, cwd: Option<PathBuf>) {
    let args: Vec<String> = args.into_iter().collect();
    if args.iter().any(|arg| arg == "--pick") && !args.iter().any(|arg| is_scheme(arg)) {
        crate::tray::show(app);
        crate::tray::pick(app, false);
        return;
    }
    let background = is_background(args.iter().map(String::as_str));
    let arrivals = parse(args, cwd);
    if background && arrivals.is_empty() {
        return;
    }
    deliver(app, arrivals);
}

/// macOS hands over opened files and links as URLs.
#[cfg(target_os = "macos")]
pub fn opened(app: &AppHandle, urls: Vec<tauri::Url>) {
    let mut paths = Vec::new();
    let mut arrivals = Vec::new();
    for url in urls {
        if url.scheme() == "file" {
            if let Ok(path) = url.to_file_path() {
                paths.push(path);
            }
        } else if looks_like_link(url.as_str()) {
            arrivals.push(Arrival::Receive {
                link: url.to_string(),
            });
        }
    }
    if !paths.is_empty() {
        arrivals.push(Arrival::Send { paths });
    }
    deliver(app, arrivals);
}

pub fn deliver(app: &AppHandle, arrivals: Vec<Arrival>) {
    if arrivals.is_empty() {
        // A plain second launch: just show the window that is already open.
        crate::tray::show(app);
        return;
    }
    // Kept until the window asks, in case it is still loading; the event covers a window
    // that is already listening, and it takes them then.
    app.state::<App>()
        .pending
        .lock()
        .expect("pending")
        .extend(arrivals);
    let _ = app.emit("arrived", ());
    crate::tray::show(app);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_manager_arguments_become_one_selection() {
        let dir = std::env::temp_dir();
        let here = dir.to_string_lossy().into_owned();
        let arrivals = parse(
            ["--send".to_owned(), here.clone(), "-psn_0_1234".to_owned()],
            None,
        );
        assert!(
            matches!(&arrivals[..], [Arrival::Send { paths }] if paths == std::slice::from_ref(&dir))
        );
        assert!(parse(["/no/such/file/anywhere".to_owned()], None).is_empty());
    }

    #[test]
    fn launcher_uris_are_decoded() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("My File é.txt");
        std::fs::write(&file, b"x").unwrap();
        let uri = tauri::Url::from_file_path(&file).unwrap().to_string();
        assert!(uri.contains("%20"));
        let arrivals = parse([uri], None);
        assert!(
            matches!(&arrivals[..], [Arrival::Send { paths }] if paths == std::slice::from_ref(&file))
        );
    }

    #[test]
    fn a_web_page_can_only_bring_the_window_forward() {
        let here = std::env::temp_dir().to_string_lossy().into_owned();
        let link = format!("https://s.example/t/{}#{}", "a".repeat(22), "b".repeat(43));
        for scheme in ["buraq://open", "BURAQ:x"] {
            let args = [scheme.to_owned(), here.clone(), link.clone()];
            assert!(parse(args, None).is_empty(), "{scheme}");
        }
    }

    #[test]
    fn links_are_received() {
        let link = format!("https://s.example/t/{}#{}", "a".repeat(22), "b".repeat(43));
        let arrivals = parse([link.clone()], None);
        assert!(matches!(&arrivals[..], [Arrival::Receive { link: got }] if got == &link));
    }
}

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! Tells the system that a received file came from someone else, as browsers do. Windows
//! (SmartScreen, Office's Protected View) and macOS (Gatekeeper) then check it before it first
//! runs. The mark never holds the link or the sender. Linux has nothing that reads one.

use std::{fs::File, path::Path};

/// Marks `file`, which is open at `path`, before it appears under its final name. Some drives
/// (FAT, some network shares) can't hold a mark, and a file is still worth saving there.
pub(crate) fn set(file: &File, path: &Path) {
    #[cfg(windows)]
    {
        let _ = file;
        let _ = std::fs::write(zone_stream(path), "[ZoneTransfer]\r\nZoneId=3\r\n");
    }
    #[cfg(target_os = "macos")]
    {
        let _ = path;
        // Downloaded, at this time, by this app. The last field is an event ID, left out.
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_secs());
        let _ = rustix::fs::fsetxattr(
            file,
            QUARANTINE,
            format!("0081;{now:08x};Buraq;").as_bytes(),
            rustix::fs::XattrFlags::empty(),
        );
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    let _ = (file, path);
}

#[cfg(target_os = "macos")]
const QUARANTINE: &str = "com.apple.quarantine";

#[cfg(windows)]
fn zone_stream(path: &Path) -> std::path::PathBuf {
    let mut stream = path.as_os_str().to_owned();
    stream.push(":Zone.Identifier");
    stream.into()
}

/// What the system will see on a saved file, for tests here and in other modules.
#[cfg(all(test, any(windows, target_os = "macos")))]
pub(crate) fn is_set(path: &Path) -> bool {
    #[cfg(windows)]
    return std::fs::read_to_string(zone_stream(path)).is_ok_and(|s| s.contains("ZoneId=3"));
    #[cfg(target_os = "macos")]
    {
        let mut value = [0u8; 128];
        rustix::fs::getxattr(path, QUARANTINE, &mut value)
            .is_ok_and(|n| value[..n].starts_with(b"0081;"))
    }
}

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! "Send with Buraq" on files and folders in File Explorer, written for this person only, so no
//! admin rights are needed. The uninstaller takes it out again (packaging/windows/hooks.nsh).
//!
//! Windows 11 lists it under "Show more options". Its shorter first menu only takes apps with a
//! signed package identity, which needs a code-signing certificate Buraq does not have yet.
//! When several items are chosen, Explorer starts Buraq once for each; every launch hands its
//! path to the running window, which gathers them into one selection.

use super::{Status, program};
use anyhow::Result;
use winreg::{RegKey, enums::HKEY_CURRENT_USER};

const LABEL: &str = "Send with Buraq";
/// Files, and folders. `Directory\shell` covers folders in both panes of Explorer.
const KEYS: [&str; 2] = [
    r"Software\Classes\*\shell\Buraq",
    r"Software\Classes\Directory\shell\Buraq",
];

pub fn install() -> Result<()> {
    let program = super::strip_windows_verbatim(&program()?.to_string_lossy());
    let user = RegKey::predef(HKEY_CURRENT_USER);
    for key in KEYS {
        let (verb, _) = user.create_subkey(key)?;
        verb.set_value("MUIVerb", &LABEL)?;
        verb.set_value("Icon", &format!("\"{program}\",0"))?;
        // Shown for any number of selected items, not only up to fifteen.
        verb.set_value("MultiSelectModel", &"Player")?;
        let (command, _) = verb.create_subkey("command")?;
        command.set_value("", &format!("\"{program}\" --send \"%1\""))?;
    }
    Ok(())
}

/// `buraq://` brings the window forward, for the website's "Open Buraq" after a sign-in. It is
/// registered for this person whatever the right-click setting, and carries no data.
pub fn register_scheme() -> Result<()> {
    let program = super::strip_windows_verbatim(&program()?.to_string_lossy());
    let user = RegKey::predef(HKEY_CURRENT_USER);
    let (scheme, _) = user.create_subkey(r"Software\Classes\buraq")?;
    scheme.set_value("", &"URL:Buraq")?;
    scheme.set_value("URL Protocol", &"")?;
    let (icon, _) = scheme.create_subkey("DefaultIcon")?;
    icon.set_value("", &format!("\"{program}\",0"))?;
    let (command, _) = scheme.create_subkey(r"shell\open\command")?;
    command.set_value("", &format!("\"{program}\" \"%1\""))?;
    Ok(())
}

pub fn remove() -> Result<()> {
    let user = RegKey::predef(HKEY_CURRENT_USER);
    for key in KEYS {
        match user.delete_subkey_all(key) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
    }
    Ok(())
}

pub fn status(enabled: bool) -> Status {
    Status {
        switchable: true,
        enabled,
        places: vec!["File Explorer".to_owned()],
        upgrade: false,
        note: Some("On Windows 11 it is under Show more options.".to_owned()),
    }
}

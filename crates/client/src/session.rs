// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! Saved sessions, scoped to a client state directory and API origin.

use crate::{
    http::{self, Api, hinted},
    state::StateDir,
};
use anyhow::{Context, Result, ensure};
use reqwest::StatusCode;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    env, fs,
    fs::{File, OpenOptions},
    io::{self, Read, Write},
    path::PathBuf,
};
use zeroize::Zeroizing;

pub const TOKEN_VAR: &str = "BURAQ_ACCOUNT_TOKEN";

pub fn token_from_env() -> Option<Zeroizing<String>> {
    env::var(TOKEN_VAR)
        .ok()
        .filter(|token| !token.is_empty())
        .map(Zeroizing::new)
}

pub fn token(state: &StateDir, origin: &str) -> Result<Option<Zeroizing<String>>> {
    match token_from_env() {
        Some(token) => Ok(Some(token)),
        None => read_saved(state, origin),
    }
}

pub fn session_file(state: &StateDir, origin: &str) -> PathBuf {
    state
        .0
        .join(format!("session-{:x}", Sha256::digest(origin)))
}

pub fn check_state_dir(state: &StateDir) -> Result<()> {
    let directory = fs::symlink_metadata(&state.0)?;
    ensure!(directory.is_dir(), "invalid state directory");
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        let owner = directory.uid();
        if owner != 0 && owner != rustix::process::geteuid().as_raw() {
            return Err(hinted(
                format!("{} belongs to another user", state.0.display()),
                "Use a folder of your own, for example by setting BURAQ_STATE_DIR.",
            ));
        }
        if directory.permissions().mode() & 0o022 != 0 {
            return Err(hinted(
                format!(
                    "other people on this computer can write to {}",
                    state.0.display()
                ),
                format!("Fix it with: chmod 700 {}", state.0.display()),
            ));
        }
    }
    #[cfg(windows)]
    if crate::win::untrusted(&state.0, crate::win::WRITE)? {
        return Err(hinted(
            format!(
                "other people on this computer can write to {}",
                state.0.display()
            ),
            format!("Fix it with: {}", crate::win::repair(&state.0, true)),
        ));
    }
    Ok(())
}

/// Opens a secret file of the state directory for reading, without following a link, once it
/// is a plain file that belongs to you and nobody else can read. `None` when it does not exist.
pub(crate) fn open_private(path: &std::path::Path) -> Result<Option<File>> {
    let mut options = File::options();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(rustix::fs::OFlags::NOFOLLOW.bits() as i32);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = match options.open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error).with_context(|| format!("cannot read {}", path.display())),
    };
    let metadata = file.metadata()?;
    ensure!(metadata.is_file(), "{} is not a plain file", path.display());
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        ensure!(
            metadata.uid() == rustix::process::geteuid().as_raw(),
            "{} belongs to another user",
            path.display()
        );
        if metadata.permissions().mode() & 0o077 != 0 {
            return Err(hinted(
                format!("other people on this computer can read {}", path.display()),
                format!("Fix it with: chmod 600 {}", path.display()),
            ));
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        ensure!(
            metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0,
            "{} is not a plain file",
            path.display()
        );
        if crate::win::untrusted(path, crate::win::READ | crate::win::WRITE)? {
            return Err(hinted(
                format!("other people on this computer can read {}", path.display()),
                format!("Fix it with: {}", crate::win::repair(path, false)),
            ));
        }
    }
    Ok(Some(file))
}

pub fn read_saved(state: &StateDir, origin: &str) -> Result<Option<Zeroizing<String>>> {
    check_state_dir(state)?;
    let path = session_file(state, origin);
    let Some(file) = open_private(&path).context("cannot read your saved session")? else {
        return Ok(None);
    };
    let mut token = Zeroizing::new(String::new());
    file.take(1025).read_to_string(&mut token)?;
    if !valid_token(&token) {
        return Err(hinted(
            "your saved session is damaged",
            "Run `buraq login` to sign in again.",
        ));
    }
    Ok(Some(token))
}

pub fn lock_session(state: &StateDir, origin: &str) -> Result<File> {
    check_state_dir(state)?;
    let mut opts = OpenOptions::new();
    opts.create(true).truncate(false).read(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let lock = opts.open(session_file(state, origin).with_extension("lock"))?;
    crate::state::lock_exclusive(&lock)?;
    Ok(lock)
}

pub fn valid_token(token: &str) -> bool {
    !token.is_empty() && token.len() <= 1024 && token.bytes().all(|b| b.is_ascii_graphic())
}

/// The signed-in account, as `/v1/me` describes it.
#[derive(Deserialize, Serialize, Clone)]
pub struct Account {
    pub username: String,
    pub tier: String,
    /// When Pro paid by hand runs out. Absent or null for renewing subscriptions.
    #[serde(default)]
    pub pro_until: Option<String>,
    /// In the account's first week. Older servers leave it out.
    #[serde(default)]
    pub is_new: bool,
    /// How many other people one send can deliver to.
    #[serde(default)]
    pub max_delivery_recipients: usize,
    /// Whether this account delivers to its own devices. Older servers leave it out.
    #[serde(default)]
    pub deliver_to_self: bool,
    #[serde(default)]
    pub remaining_daily_bytes: Option<u64>,
    #[serde(default)]
    pub remaining_live_bytes: Option<u64>,
    #[serde(default)]
    pub quota: Option<Quota>,
    #[serde(default)]
    pub inbox_policy: buraq_protocol::InboxPolicy,
    #[serde(default)]
    pub inbox_unread_count: u32,
    #[serde(default)]
    pub inbox_requests_count: u32,
    #[serde(default)]
    pub inbox_unacknowledged_devices: u32,
    #[serde(default)]
    pub unseen_gift: Option<Box<UnseenGift>>,
}

/// A Pro pass someone gifted to this account that has not yet been acknowledged.
#[derive(Deserialize, Serialize, Clone)]
pub struct UnseenGift {
    pub id: i64,
    pub period: String,
    #[serde(default)]
    pub from_handle: Option<String>,
    #[serde(default)]
    pub note: String,
    pub starts_at: String,
    pub ends_at: String,
}

/// What the account may do.
#[derive(Deserialize, Serialize, Clone)]
pub struct Quota {
    pub max_transfer_bytes: u64,
    pub max_ttl_minutes: u32,
    pub max_downloads: u32,
    pub daily_bytes: u64,
    pub live_bytes: u64,
}
impl Account {
    pub fn plan(&self) -> &str {
        match self.tier.as_str() {
            "free" => "Free",
            "pro" => "Pro",
            _ => &self.tier,
        }
    }
}

pub fn profile(api: &Api, token: &str) -> Result<Account> {
    let response = http::send(
        api.http
            .get(format!("{}/v1/me", api.origin))
            .bearer_auth(token),
        false,
    );
    http::json(response?)
}

pub fn acknowledge_gift(api: &Api, token: &str, gift_id: i64) -> Result<()> {
    http::send(
        api.http
            .post(format!(
                "{}/v1/billing/gifts/{gift_id}/acknowledge",
                api.origin
            ))
            .bearer_auth(token),
        false,
    )?;
    Ok(())
}

pub fn revoke(api: &Api, token: &str) -> Result<()> {
    match http::send(
        api.http
            .post(format!("{}/v1/auth/logout", api.origin))
            .bearer_auth(token),
        false,
    ) {
        Ok(_) => Ok(()),
        Err(error) if http::has_status(&error, StatusCode::UNAUTHORIZED) => Ok(()),
        Err(error) => Err(error),
    }
}

/// Saves a session and returns the one it replaced.
pub fn save(
    api: &Api,
    state: &StateDir,
    token: &Zeroizing<String>,
) -> Result<(Account, Option<Zeroizing<String>>)> {
    let me = profile(api, token)?;
    let _lock = lock_session(state, &api.origin)?;
    let mut file = tempfile::NamedTempFile::new_in(&state.0)?;
    // Unix makes temporary files private. On Windows they inherit the folder's access list.
    #[cfg(windows)]
    crate::win::make_private(file.path(), false)?;
    file.write_all(token.as_bytes())?;
    file.as_file().sync_all()?;
    let previous = read_saved(state, &api.origin).ok().flatten();
    file.persist(session_file(state, &api.origin))?;
    Ok((me, previous))
}

/// Outcome of signing out on this device.
pub struct Forgotten {
    pub had_session: bool,
    pub remote_revoked: bool,
}

/// Removes the saved session on this device durably first, then revokes it on the server
/// best-effort so signing out offline never restores the same account on restart.
pub fn forget_local_first(api: &Api, state: &StateDir) -> Result<Forgotten> {
    let _lock = lock_session(state, &api.origin)?;
    let Some(saved) = read_saved(state, &api.origin)? else {
        return Ok(Forgotten {
            had_session: false,
            remote_revoked: true,
        });
    };
    let path = session_file(state, &api.origin);
    match fs::remove_file(&path) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error).context("could not remove the saved session"),
    }
    let remote_revoked = revoke(api, &saved).is_ok();
    Ok(Forgotten {
        had_session: true,
        remote_revoked,
    })
}

/// Removes the saved session only if it still matches `token` (used after a confirmed 401 so a
/// racing fresh sign-in is never deleted).
pub fn remove_if_matches(api: &Api, state: &StateDir, token: &str) -> Result<bool> {
    let _lock = lock_session(state, &api.origin)?;
    let Some(saved) = read_saved(state, &api.origin)? else {
        return Ok(false);
    };
    if saved.as_str() != token {
        return Ok(false);
    }
    match fs::remove_file(session_file(state, &api.origin)) {
        Ok(()) => Ok(true),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error).context("could not remove the invalid session"),
    }
}

/// Ends the saved session for `api`, on this computer and on the server. Returns whether there was one.
pub fn forget(api: &Api, state: &StateDir) -> Result<bool> {
    Ok(forget_local_first(api, state)?.had_session)
}

/// Saves a freshly approved session, ending the one it replaces. If saving fails, the new
/// session is ended too, so it never outlives this computer's record of it.
pub fn keep(api: &Api, state: &StateDir, token: &Zeroizing<String>) -> Result<Kept> {
    match save(api, state, token) {
        Ok((account, previous)) => {
            let previous_ended = previous.is_none_or(|previous| revoke(api, &previous).is_ok());
            Ok(Kept {
                account,
                previous_ended,
            })
        }
        Err(error) => {
            let _ = revoke(api, token);
            Err(error)
        }
    }
}

/// A saved session.
pub struct Kept {
    pub account: Account,
    /// False when the session it replaced could not be ended now. It expires by itself.
    pub previous_ended: bool,
}

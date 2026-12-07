// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! Private files on this computer: saved sessions, and what is needed to revoke a transfer.

use anyhow::{Context, Result, anyhow, ensure};
use buraq_protocol::TransferId;
use serde::{Deserialize, Serialize};
use std::{
    env,
    fs::{self, File},
    io,
    path::PathBuf,
    time::{SystemTime, UNIX_EPOCH},
};
use zeroize::Zeroizing;

/// One transfer this computer can revoke. Never the link or its key.
#[derive(Serialize, Deserialize)]
pub struct Record {
    pub origin: String,
    pub manage_token: Zeroizing<String>,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub size: u64,
    #[serde(default)]
    pub created: u64,
    #[serde(default)]
    pub segments: u16,
    /// When the link ends, in seconds since 1970, when the sender chose a length. 0: unknown.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub expires: u64,
    /// Whether the transfer needs a passphrase to open.
    #[serde(default, skip_serializing_if = "is_false")]
    pub locked: bool,
    /// Why a background upload stopped. The transfer is already gone.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

fn is_zero(value: &u64) -> bool {
    *value == 0
}

fn is_false(value: &bool) -> bool {
    !*value
}

pub fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |time| time.as_secs())
}

pub struct StateDir(pub PathBuf);
impl StateDir {
    pub fn open() -> Result<Self> {
        Self::for_client("buraq", None)
    }

    pub fn open_desktop() -> Result<Self> {
        Self::for_client("buraq-desktop", Some("desktop"))
    }

    /// Opens an explicit private state directory, used by mobile apps where the OS provides
    /// an app-private no-backup folder.
    pub fn open_at(path: PathBuf) -> Result<Self> {
        Self::create(path)
    }

    fn for_client(name: &str, subdirectory: Option<&str>) -> Result<Self> {
        let path = env::var_os("BURAQ_STATE_DIR")
            .map(PathBuf::from)
            .map(|path| match subdirectory {
                Some(subdirectory) => path.join(subdirectory),
                None => path,
            })
            .or_else(|| env::var_os("XDG_STATE_HOME").map(|p| PathBuf::from(p).join(name)))
            .or_else(|| env::var_os("LOCALAPPDATA").map(|p| PathBuf::from(p).join(name)))
            .or_else(|| {
                env::var_os("HOME").map(|p| PathBuf::from(p).join(".local/state").join(name))
            })
            .context("set BURAQ_STATE_DIR to a private directory")?;
        Self::create(path)
    }

    pub(crate) fn create(path: PathBuf) -> Result<Self> {
        let mut dir = fs::DirBuilder::new();
        dir.recursive(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            dir.mode(0o700);
        }
        #[cfg(windows)]
        let existed = fs::symlink_metadata(&path).is_ok();
        dir.create(&path)
            .with_context(|| format!("cannot create {}", path.display()))?;
        // Windows has no mode to create it with, so it gets a private access list instead.
        #[cfg(windows)]
        if !existed {
            crate::win::make_private(&path, true)
                .with_context(|| format!("cannot make {} private", path.display()))?;
        }
        ensure!(
            fs::symlink_metadata(&path)?.is_dir(),
            "{} is not a directory",
            path.display()
        );
        Ok(Self(path))
    }

    fn temporary(&self, record: &Record) -> Result<tempfile::NamedTempFile> {
        let mut file = tempfile::NamedTempFile::new_in(&self.0)?;
        serde_json::to_writer(&mut file, record)?;
        file.as_file().sync_all()?;
        Ok(file)
    }
    /// Where a transfer's record lives. Only a transfer id names one, so nothing else in the
    /// folder, or outside it, can be read or replaced as a record.
    fn record(&self, id: &str) -> Result<PathBuf> {
        ensure!(
            TransferId::try_from(id.to_owned()).is_ok(),
            "invalid transfer ID"
        );
        Ok(self.0.join(id))
    }
    pub fn store(&self, id: &str, record: &Record) -> Result<()> {
        let path = self.record(id)?;
        self.temporary(record)?.persist_noclobber(path)?;
        Ok(())
    }
    pub fn replace(&self, id: &str, record: &Record) -> Result<()> {
        let path = self.record(id)?;
        self.temporary(record)?.persist(path)?;
        Ok(())
    }
    pub fn remove(&self, id: &str) {
        if TransferId::try_from(id.to_owned()).is_ok() {
            let _ = fs::remove_file(self.0.join(id));
            crate::upload_checkpoint::remove(self, id);
            if let Err(error) = crate::saved_links::SavedLinks::new(self).forget(id) {
                eprintln!("Could not forget the saved link: {error}");
            }
        }
    }
    pub fn load(&self, id: &str) -> Result<Option<Record>> {
        match File::open(self.record(id)?) {
            Ok(file) => serde_json::from_reader(file)
                .map(Some)
                .map_err(|_| anyhow!("the saved record for {id} is damaged")),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e).context("cannot read the saved record"),
        }
    }
    /// Saved transfers, newest first.
    pub fn records(&self) -> Result<Vec<(String, Record)>> {
        let mut found = Vec::new();
        for entry in fs::read_dir(&self.0)? {
            let Ok(name) = entry?.file_name().into_string() else {
                continue;
            };
            if TransferId::try_from(name.clone()).is_ok()
                && let Ok(Some(record)) = self.load(&name)
            {
                found.push((name, record));
            }
        }
        found.sort_by_key(|(_, record)| std::cmp::Reverse(record.created));
        Ok(found)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn records_are_named_only_by_transfer_ids() {
        let tmp = tempfile::tempdir().unwrap();
        let state = StateDir(tmp.path().join("state"));
        fs::create_dir(&state.0).unwrap();
        let record = Record {
            origin: "https://api.test".into(),
            manage_token: Zeroizing::new("token".into()),
            name: "a.txt".into(),
            size: 1,
            created: 0,
            segments: 1,
            expires: 0,
            locked: false,
            error: None,
        };
        let id = String::from(TransferId([7; 16]));
        state.store(&id, &record).unwrap();
        assert_eq!(state.load(&id).unwrap().unwrap().name, "a.txt");
        for bad in ["../outside", "session", "", "AAAAAAAAAAAAAAAAAAAAA/"] {
            assert!(state.store(bad, &record).is_err(), "{bad}");
            assert!(state.replace(bad, &record).is_err(), "{bad}");
            assert!(state.load(bad).is_err(), "{bad}");
        }
        assert!(!tmp.path().join("outside").exists());
    }
}

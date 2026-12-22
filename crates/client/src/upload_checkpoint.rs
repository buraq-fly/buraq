// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! Persistent checkpoints for resumable uploads.
//! Stores source paths, layout settings, and the SHA-256 digest of every segment whose ciphertext
//! was permitted to leave this process. The transfer stream key stays encrypted in [`SavedLinks`],
//! and transfer passphrases are never stored.

use crate::{
    saved_links::SavedLinks,
    state::{StateDir, now},
};
use anyhow::{Context, Result, anyhow, ensure};
use buraq_protocol::TransferId;
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs::{self, File, OpenOptions},
    io,
    path::{Path, PathBuf},
};

/// A checkpoint's version is the envelope version of its upload, which says how its segments
/// are cut: 1 even, 2 growing. A version this client does not know is never resumed, so an older
/// app can't misread a newer upload.
#[cfg(test)]
const VERSION: u8 = buraq_protocol::ENVELOPE_EVEN;

fn known(version: u8) -> bool {
    buraq_protocol::Growth::of_envelope(version).is_some()
}
const PREFIX: &str = "upload-";
const STALE_UPLOAD_SECS: u64 = 7 * 24 * 60 * 60;

/// Metadata for an in-progress upload that can be resumed after a crash or restart.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SavedUpload {
    pub version: u8,
    pub id: String,
    pub origin: String,
    pub name: String,
    pub size: u64,
    pub segment_size_mib: u16,
    pub parallel_uploads: u8,
    #[serde(default)]
    pub locked: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ttl_minutes: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_downloads: Option<u16>,
    #[serde(default)]
    pub expires: u64,
    #[serde(default)]
    pub created: u64,
    #[serde(default)]
    pub updated: u64,
    pub source_paths: Vec<PathBuf>,
    /// Lowercase hex SHA-256 of the exact plaintext bytes for each segment emitted to the network.
    #[serde(default)]
    pub emitted_digests: BTreeMap<u16, String>,
}

impl SavedUpload {
    /// The layout of this upload's segments.
    pub fn layout(&self) -> anyhow::Result<buraq_protocol::Layout> {
        let growth = buraq_protocol::Growth::of_envelope(self.version)
            .ok_or_else(|| anyhow::anyhow!("unknown upload form"))?;
        buraq_protocol::Layout::with_growth(
            self.size,
            self.segment_size_mib,
            buraq_protocol::MAX_PROTOCOL_SEGMENTS,
            growth,
        )
        .map_err(|_| anyhow::anyhow!("invalid transfer layout"))
    }
    pub fn is_expired(&self, current: u64) -> bool {
        (self.expires > 0 && self.expires <= current)
            || (self.updated > 0 && current.saturating_sub(self.updated) > STALE_UPLOAD_SECS)
    }
}

/// An exclusively locked upload checkpoint on disk.
pub struct UploadCheckpoint {
    dir: PathBuf,
    path: PathBuf,
    saved: SavedUpload,
    _lock: File,
}

impl UploadCheckpoint {
    pub(crate) fn dir(&self) -> &Path {
        &self.dir
    }

    /// Creates and durably persists a new upload checkpoint under an exclusive process lock.
    pub fn create(state: &StateDir, mut saved: SavedUpload) -> Result<Self> {
        ensure!(
            TransferId::try_from(saved.id.clone()).is_ok(),
            "invalid transfer ID"
        );
        sweep_stale(state);
        ensure!(known(saved.version), "unknown upload form");
        let ts = now();
        if saved.created == 0 {
            saved.created = ts;
        }
        saved.updated = ts;
        let lock = acquire_lock(state, &saved.id)?;
        let path = checkpoint_path(state, &saved.id);
        let cp = Self {
            dir: state.0.clone(),
            path,
            saved,
            _lock: lock,
        };
        cp.save()?;
        Ok(cp)
    }

    /// Opens an existing upload checkpoint under an exclusive process lock.
    pub fn open(state: &StateDir, id: &str) -> Result<Self> {
        ensure!(
            TransferId::try_from(id.to_owned()).is_ok(),
            "invalid transfer ID"
        );
        let lock = acquire_lock(state, id)?;
        let path = checkpoint_path(state, id);
        let file = File::open(&path).with_context(|| {
            format!("no resumable upload checkpoint found for {id} on this computer")
        })?;
        let saved: SavedUpload = serde_json::from_reader(file)
            .with_context(|| format!("the upload checkpoint for {id} is damaged"))?;
        ensure!(
            known(saved.version) && saved.id == id,
            "the upload checkpoint for {id} is not compatible with this version"
        );
        Ok(Self {
            dir: state.0.clone(),
            path,
            saved,
            _lock: lock,
        })
    }

    pub fn data(&self) -> &SavedUpload {
        &self.saved
    }

    pub fn max_emitted(&self) -> Option<u16> {
        self.saved.emitted_digests.keys().next_back().copied()
    }

    pub fn emitted_digest(&self, segment_index: u16) -> Result<Option<[u8; 32]>> {
        match self.saved.emitted_digests.get(&segment_index) {
            Some(hex) => Ok(Some(decode_hex(hex).with_context(|| {
                format!("upload checkpoint digest for segment {segment_index} is damaged")
            })?)),
            None => Ok(None),
        }
    }

    /// Durably records the SHA-256 digest of a segment's plaintext BEFORE its ciphertext may leave
    /// this process.
    pub fn record_emitted(&mut self, segment_index: u16, digest: [u8; 32]) -> Result<()> {
        let hex = encode_hex(&digest);
        if self.saved.emitted_digests.get(&segment_index) == Some(&hex) {
            return Ok(());
        }
        self.saved.emitted_digests.insert(segment_index, hex);
        self.saved.updated = now();
        self.save()
    }

    /// Removes the checkpoint file once the upload completes or is explicitly cancelled.
    pub fn finish(self) {
        let Self {
            path, _lock: lock, ..
        } = self;
        let _ = fs::remove_file(&path);
        drop(lock);
        let _ = fs::remove_file(path.with_extension("lock"));
    }

    fn save(&self) -> Result<()> {
        let mut temp = tempfile::NamedTempFile::new_in(&self.dir)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            temp.as_file()
                .set_permissions(fs::Permissions::from_mode(0o600))?;
        }
        serde_json::to_writer(&mut temp, &self.saved)?;
        temp.as_file().sync_all()?;
        let persisted = temp.persist(&self.path).map_err(|e| e.error)?;
        #[cfg(windows)]
        {
            crate::win::make_private(&self.path, false)
                .context("cannot make upload checkpoint private")?;
            persisted.sync_all()?;
        }
        // The new name must survive a power cut too. Going back to a checkpoint without a digest
        // that was already sent could encrypt different bytes under the same nonce.
        #[cfg(unix)]
        {
            drop(persisted);
            File::open(&self.dir)?.sync_all()?;
        }
        Ok(())
    }
}

/// Removes an upload checkpoint file (for example when a transfer is revoked or burned).
pub fn remove(state: &StateDir, id: &str) {
    if TransferId::try_from(id.to_owned()).is_ok() {
        let _ = fs::remove_file(checkpoint_path(state, id));
        let lock_path = lock_path(state, id);
        if let Ok(file) = OpenOptions::new().write(true).open(&lock_path)
            && crate::state::try_lock_exclusive(&file).is_ok()
        {
            drop(file);
            let _ = fs::remove_file(&lock_path);
        }
    }
}

/// True when a local upload checkpoint exists for `id`.
pub fn exists(state: &StateDir, id: &str) -> bool {
    TransferId::try_from(id.to_owned()).is_ok() && checkpoint_path(state, id).is_file()
}

/// Lists active, non-expired resumable uploads recorded on this computer, newest first.
pub fn list(state: &StateDir) -> Result<Vec<SavedUpload>> {
    sweep_stale(state);
    let current = now();
    let mut found = Vec::new();
    for entry in fs::read_dir(&state.0)? {
        let Ok(name) = entry?.file_name().into_string() else {
            continue;
        };
        let Some(id) = name
            .strip_prefix(PREFIX)
            .and_then(|rest| rest.strip_suffix(".json"))
        else {
            continue;
        };
        if TransferId::try_from(id.to_owned()).is_err() {
            continue;
        }
        let Ok(file) = File::open(checkpoint_path(state, id)) else {
            continue;
        };
        let Ok(saved) = serde_json::from_reader::<_, SavedUpload>(file) else {
            continue;
        };
        if known(saved.version) && saved.id == id && !saved.is_expired(current) {
            found.push(saved);
        }
    }
    found.sort_by_key(|u| std::cmp::Reverse(u.updated));
    Ok(found)
}

/// Removes expired or orphaned upload checkpoints and their sealed resume keys, skipping any
/// transfer currently held by a live process.
pub fn sweep_stale(state: &StateDir) {
    let Ok(entries) = fs::read_dir(&state.0) else {
        return;
    };
    let current = now();
    for entry in entries.flatten() {
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        let Some(id) = name
            .strip_prefix(PREFIX)
            .and_then(|rest| rest.strip_suffix(".json"))
        else {
            continue;
        };
        if TransferId::try_from(id.to_owned()).is_err() {
            continue;
        }
        let Ok(lock) = try_lock_only(state, id) else {
            continue;
        };
        let path = checkpoint_path(state, id);
        let stale = match File::open(&path)
            .ok()
            .and_then(|f| serde_json::from_reader::<_, SavedUpload>(f).ok())
        {
            Some(saved) => saved.is_expired(current) || !state.0.join(id).is_file(),
            None => true,
        };
        if stale {
            let _ = fs::remove_file(&path);
            let _ = SavedLinks::new(state).forget_resume_key(id);
            drop(lock);
            let _ = fs::remove_file(lock_path(state, id));
        }
    }
}

/// Constant-time comparison of two SHA-256 digests.
pub fn digests_equal(a: &[u8; 32], b: &[u8; 32]) -> bool {
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn checkpoint_path(state: &StateDir, id: &str) -> PathBuf {
    state.0.join(format!("{PREFIX}{id}.json"))
}

fn lock_path(state: &StateDir, id: &str) -> PathBuf {
    state.0.join(format!("{PREFIX}{id}.lock"))
}

fn acquire_lock(state: &StateDir, id: &str) -> Result<File> {
    try_lock_only(state, id).map_err(|err| {
        if err.kind() == io::ErrorKind::WouldBlock {
            anyhow!("another Buraq process is already uploading this transfer")
        } else {
            anyhow!("could not lock upload checkpoint: {err}")
        }
    })
}

fn try_lock_only(state: &StateDir, id: &str) -> io::Result<File> {
    let path = lock_path(state, id);
    let file = open_private(&path)?;
    crate::state::try_lock_exclusive(&file)?;
    Ok(file)
}

fn open_private(path: &Path) -> io::Result<File> {
    let mut opts = OpenOptions::new();
    opts.create(true).read(true).write(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let file = opts.open(path)?;
    #[cfg(windows)]
    {
        crate::win::make_private(path, false)?;
    }
    Ok(file)
}

fn encode_hex(bytes: &[u8; 32]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(64);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

fn decode_hex(s: &str) -> Result<[u8; 32]> {
    let raw = s.as_bytes();
    ensure!(raw.len() == 64, "digest has unexpected length");
    let mut out = [0u8; 32];
    for (i, pair) in raw.chunks_exact(2).enumerate() {
        let hi = hex_nibble(pair[0])?;
        let lo = hex_nibble(pair[1])?;
        out[i] = (hi << 4) | lo;
    }
    Ok(out)
}

fn hex_nibble(b: u8) -> Result<u8> {
    match b {
        b'0'..=b'9' => Ok(b - b'0'),
        b'a'..=b'f' => Ok(b - b'a' + 10),
        b'A'..=b'F' => Ok(b - b'A' + 10),
        _ => Err(anyhow!("invalid hex digit")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::Record;
    use buraq_crypto_core::new_transfer_id;
    use rand_core::OsRng;
    use zeroize::Zeroizing;

    fn sample_upload(id: &str, expires: u64) -> SavedUpload {
        SavedUpload {
            version: VERSION,
            id: id.to_owned(),
            origin: "https://api.example.test".into(),
            name: "archive.bin".into(),
            size: 16 * 1024 * 1024,
            segment_size_mib: 4,
            parallel_uploads: 2,
            locked: false,
            ttl_minutes: Some(60),
            max_downloads: Some(1),
            expires,
            created: now(),
            updated: now(),
            source_paths: vec![PathBuf::from("/tmp/archive.bin")],
            emitted_digests: BTreeMap::new(),
        }
    }

    #[test]
    fn persists_digests_enforces_lock_and_sweeps_expired() {
        let dir = tempfile::tempdir().unwrap();
        let state = StateDir(dir.path().to_path_buf());
        let id = String::from(new_transfer_id(&mut OsRng).unwrap());
        state
            .store(
                &id,
                &Record {
                    origin: "https://api.example.test".into(),
                    manage_token: Zeroizing::new("tok".into()),
                    name: "archive.bin".into(),
                    size: 16 * 1024 * 1024,
                    created: now(),
                    expires: now() + 3600,
                    segments: 4,
                    locked: false,
                    error: None,
                    pending_close: false,
                },
            )
            .unwrap();

        let mut cp = UploadCheckpoint::create(&state, sample_upload(&id, now() + 3600)).unwrap();
        let d0 = [0x11u8; 32];
        let d1 = [0x22u8; 32];
        cp.record_emitted(0, d0).unwrap();
        cp.record_emitted(1, d1).unwrap();

        // A second opener is rejected while the first lock is active.
        assert!(UploadCheckpoint::open(&state, &id).is_err());
        drop(cp);

        let reopened = UploadCheckpoint::open(&state, &id).unwrap();
        assert_eq!(reopened.max_emitted(), Some(1));
        assert_eq!(reopened.emitted_digest(0).unwrap(), Some(d0));
        assert_eq!(reopened.emitted_digest(1).unwrap(), Some(d1));
        assert_eq!(reopened.emitted_digest(2).unwrap(), None);
        assert!(digests_equal(&d0, &d0));
        assert!(!digests_equal(&d0, &d1));
        drop(reopened);

        // An expired checkpoint is removed by sweep_stale.
        let expired_id = String::from(new_transfer_id(&mut OsRng).unwrap());
        let expired_cp =
            UploadCheckpoint::create(&state, sample_upload(&expired_id, now().saturating_sub(10)))
                .unwrap();
        drop(expired_cp);
        sweep_stale(&state);
        assert!(!exists(&state, &expired_id));
        assert!(exists(&state, &id));

        let listed = list(&state).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, id);

        // Finishing leaves nothing behind, the lock file included.
        UploadCheckpoint::open(&state, &id).unwrap().finish();
        assert!(!exists(&state, &id));
        assert!(!lock_path(&state, &id).exists());
    }
}

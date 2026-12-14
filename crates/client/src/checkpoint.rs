// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! Resume only frames that were authenticated and durably written.
//! Checkpoint credentials and frame maps stay in the private state directory, while the
//! private partial file lives beside the destination so completion publishes in O(1) without
//! requiring a second copy of the file on disk.
use crate::state::{StateDir, now};
use anyhow::{Context, Result, anyhow, ensure};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use buraq_protocol::{FRAME_BYTES, frame_plain_len};
use rand_core::{OsRng, RngCore};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    io::{self, Read, Seek, Write},
    path::{Path, PathBuf},
};
use zeroize::Zeroizing;

const MAP_MAGIC: &[u8; 4] = b"BQFM";
const MAP_VERSION: u8 = 1;
const STALE_CHECKPOINT_SECS: u64 = 7 * 24 * 60 * 60;

#[derive(Serialize, Deserialize)]
struct Saved {
    retry: Zeroizing<String>,
    session: Option<Zeroizing<String>>,
    part: PathBuf,
    total_size: u64,
    total_frames: u64,
    #[serde(default)]
    completed_frames: u64,
    updated: u64,
}

pub(crate) struct FrameMap {
    total_frames: u64,
    bitmap: Vec<u8>,
    hashes: Vec<[u8; 32]>,
    completed: u64,
}

impl FrameMap {
    fn empty(total_frames: u64) -> Self {
        let bitmap_len = total_frames.div_ceil(8) as usize;
        Self {
            total_frames,
            bitmap: vec![0u8; bitmap_len],
            hashes: vec![[0u8; 32]; total_frames as usize],
            completed: 0,
        }
    }

    fn load(path: &Path, total_frames: u64) -> Result<Self> {
        let mut raw = Vec::new();
        match File::open(path) {
            Ok(mut file) => {
                file.read_to_end(&mut raw)?;
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Self::empty(total_frames)),
            Err(e) => return Err(e.into()),
        }
        let bitmap_len = total_frames.div_ceil(8) as usize;
        let expected_len = 16 + bitmap_len + (total_frames as usize) * 32;
        ensure!(
            raw.len() == expected_len
                && &raw[..4] == MAP_MAGIC
                && raw[4] == MAP_VERSION
                && u64::from_le_bytes(raw[8..16].try_into().unwrap()) == total_frames,
            "download checkpoint map is damaged"
        );
        let bitmap = raw[16..16 + bitmap_len].to_vec();
        let mut hashes = Vec::with_capacity(total_frames as usize);
        let mut completed = 0u64;
        for f in 0..total_frames {
            let start = 16 + bitmap_len + (f as usize) * 32;
            let mut h = [0u8; 32];
            h.copy_from_slice(&raw[start..start + 32]);
            hashes.push(h);
            if bitmap_get(&bitmap, f) {
                completed += 1;
            }
        }
        Ok(Self {
            total_frames,
            bitmap,
            hashes,
            completed,
        })
    }

    fn encode(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(16 + self.bitmap.len() + self.hashes.len() * 32);
        out.extend_from_slice(MAP_MAGIC);
        out.push(MAP_VERSION);
        out.extend_from_slice(&[0u8; 3]);
        out.extend_from_slice(&self.total_frames.to_le_bytes());
        out.extend_from_slice(&self.bitmap);
        for h in &self.hashes {
            out.extend_from_slice(h);
        }
        out
    }

    pub fn has(&self, frame: u64) -> bool {
        frame < self.total_frames && bitmap_get(&self.bitmap, frame)
    }

    pub fn set(&mut self, frame: u64, digest: [u8; 32]) {
        if frame < self.total_frames {
            if !bitmap_get(&self.bitmap, frame) {
                bitmap_set(&mut self.bitmap, frame);
                self.completed += 1;
            }
            self.hashes[frame as usize] = digest;
        }
    }

    pub fn completed(&self) -> u64 {
        self.completed
    }

    pub fn completed_bytes(&self, total_size: u64) -> u64 {
        let mut bytes = 0u64;
        for f in 0..self.total_frames {
            if bitmap_get(&self.bitmap, f)
                && let Some(len) = frame_plain_len(total_size, f)
            {
                bytes += len;
            }
        }
        bytes
    }
}

fn bitmap_get(bitmap: &[u8], frame: u64) -> bool {
    let idx = (frame / 8) as usize;
    let bit = (frame % 8) as u8;
    bitmap.get(idx).is_some_and(|b| (b & (1 << bit)) != 0)
}

fn bitmap_set(bitmap: &mut [u8], frame: u64) {
    let idx = (frame / 8) as usize;
    let bit = (frame % 8) as u8;
    if let Some(byte) = bitmap.get_mut(idx) {
        *byte |= 1 << bit;
    }
}

const JOURNAL_RECORD_LEN: usize = 8 + 32 + 4;
const JOURNAL_COMPACT_THRESHOLD: usize = 4096;

fn journal_checksum(frame: u64, digest: &[u8; 32]) -> [u8; 4] {
    let mut hasher = Sha256::new();
    hasher.update(b"BQJL");
    hasher.update(frame.to_le_bytes());
    hasher.update(digest);
    let out = hasher.finalize();
    [out[0], out[1], out[2], out[3]]
}

fn encode_journal_record(frame: u64, digest: &[u8; 32]) -> [u8; JOURNAL_RECORD_LEN] {
    let mut rec = [0u8; JOURNAL_RECORD_LEN];
    rec[..8].copy_from_slice(&frame.to_le_bytes());
    rec[8..40].copy_from_slice(digest);
    rec[40..44].copy_from_slice(&journal_checksum(frame, digest));
    rec
}

fn replay_journal(path: &Path, map: &mut FrameMap) -> Result<usize> {
    let mut raw = Vec::new();
    match File::open(path) {
        Ok(mut f) => {
            f.read_to_end(&mut raw)?;
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(0),
        Err(e) => return Err(e.into()),
    }
    let mut valid_len = 0usize;
    let mut entries = 0usize;
    for chunk in raw.chunks_exact(JOURNAL_RECORD_LEN) {
        let frame = u64::from_le_bytes(chunk[..8].try_into().unwrap());
        let mut digest = [0u8; 32];
        digest.copy_from_slice(&chunk[8..40]);
        let expected = journal_checksum(frame, &digest);
        if chunk[40..44] != expected || frame >= map.total_frames {
            break;
        }
        map.set(frame, digest);
        valid_len += JOURNAL_RECORD_LEN;
        entries += 1;
    }
    if valid_len < raw.len()
        && let Ok(f) = fs::OpenOptions::new().write(true).open(path)
    {
        let _ = f.set_len(valid_len as u64);
        let _ = f.sync_data();
    }
    Ok(entries)
}

fn open_journal(path: &Path) -> Result<File> {
    let mut opts = fs::OpenOptions::new();
    opts.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let file = opts.open(path)?;
    #[cfg(windows)]
    crate::win::make_private(path, false)?;
    Ok(file)
}

pub(crate) struct Checkpoint {
    record: PathBuf,
    map_path: PathBuf,
    journal_path: PathBuf,
    journal: File,
    journal_entries: usize,
    part: PathBuf,
    file: File,
    saved: Saved,
    map: FrameMap,
}

impl Checkpoint {
    pub fn open(
        origin: &str,
        id: &str,
        commitment: &[u8],
        state: &StateDir,
        target: &Path,
        total_size: u64,
    ) -> Result<Self> {
        crate::session::check_state_dir(state)?;
        let total_frames = buraq_protocol::frame_count(total_size);
        let state_path = state.0.canonicalize()?;
        check_destination(&state_path)?;
        sweep_stale(&state_path);
        let mut key = Sha256::new();
        // Two clients can receive the same link into the same folder independently.
        key.update(Sha256::digest(state_path.as_os_str().as_encoded_bytes()));
        key.update(origin.as_bytes());
        key.update([0]);
        key.update(id.as_bytes());
        key.update(commitment);
        key.update(target.as_os_str().as_encoded_bytes());
        let hash_str = URL_SAFE_NO_PAD.encode(key.finalize());
        let stem = format!("receive-{hash_str}");
        let record = state_path.join(format!("{stem}.json"));
        let map_path = state_path.join(format!("{stem}.map"));
        let journal_path = state_path.join(format!("{stem}.log"));
        let parent = target.parent().context("missing destination folder")?;
        check_destination(parent)?;
        let part = parent.join(part_name(&stem).context("invalid checkpoint name")?);

        let (file, mut saved, map, journal_entries, fresh) = match File::open(&record) {
            Ok(reader) => {
                let saved: Saved =
                    serde_json::from_reader(reader).context("reading download checkpoint")?;
                ensure!(
                    saved.part == part
                        && saved.total_size == total_size
                        && saved.total_frames == total_frames,
                    "download checkpoint does not match this transfer"
                );
                let file = open_partial(&part, false)?;
                crate::state::try_lock_exclusive(&file)
                    .context("another download is using this destination")?;
                let mut map = FrameMap::load(&map_path, total_frames)?;
                let journal_entries = replay_journal(&journal_path, &mut map)?;
                (file, saved, map, journal_entries, false)
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                let saved = Saved {
                    retry: fresh_retry_key()?,
                    session: None,
                    part: part.clone(),
                    total_size,
                    total_frames,
                    completed_frames: 0,
                    updated: now(),
                };
                let file = open_partial(&part, true)
                    .context("could not create a new partial file; choose another destination if this one is already in use")?;
                crate::state::try_lock_exclusive(&file)
                    .context("another download is using this destination")?;
                let _ = fs::remove_file(&journal_path);
                (file, saved, FrameMap::empty(total_frames), 0, true)
            }
            Err(e) => return Err(e.into()),
        };

        // Verify every checkpointed frame on disk before trusting it.
        if map.completed() > 0 {
            let file_len = file.metadata()?.len();
            let mut verify_buf = vec![0u8; FRAME_BYTES as usize];
            for f in 0..total_frames {
                if !map.has(f) {
                    continue;
                }
                let plain_len = frame_plain_len(total_size, f)
                    .context("invalid checkpoint frame length")?
                    as usize;
                let offset = f
                    .checked_mul(FRAME_BYTES)
                    .context("invalid checkpoint offset")?;
                ensure!(
                    file_len >= offset + plain_len as u64,
                    "saved download is incomplete"
                );
                read_exact_at(&file, offset, &mut verify_buf[..plain_len])?;
                let digest: [u8; 32] = Sha256::digest(&verify_buf[..plain_len]).into();
                ensure!(
                    digest == map.hashes[f as usize],
                    "saved download has changed"
                );
            }
        }
        saved.completed_frames = map.completed();
        let journal = open_journal(&journal_path)?;

        let mut checkpoint = Self {
            record,
            map_path,
            journal_path,
            journal,
            journal_entries,
            part,
            file,
            saved,
            map,
        };
        if let Err(error) = checkpoint.save_record() {
            if fresh {
                checkpoint.discard();
            }
            return Err(error);
        }
        Ok(checkpoint)
    }

    /// Writes only the small JSON control record (session/retry metadata).
    fn save_record(&mut self) -> Result<()> {
        self.saved.updated = now();
        let dir = self.record.parent().unwrap();
        let mut tmp_rec = tempfile::NamedTempFile::new_in(dir)?;
        #[cfg(windows)]
        crate::win::make_private(tmp_rec.path(), false)?;
        serde_json::to_writer(&mut tmp_rec, &self.saved)?;
        tmp_rec.as_file().sync_all()?;
        tmp_rec.persist(&self.record)?;
        #[cfg(unix)]
        File::open(dir)?.sync_all()?;
        Ok(())
    }

    /// Compacts the full bitmap+hash snapshot atomically and truncates the append-only journal.
    fn compact(&mut self) -> Result<()> {
        let dir = self.record.parent().unwrap();
        let mut tmp_map = tempfile::NamedTempFile::new_in(dir)?;
        #[cfg(windows)]
        crate::win::make_private(tmp_map.path(), false)?;
        tmp_map.write_all(&self.map.encode())?;
        tmp_map.as_file().sync_all()?;
        tmp_map.persist(&self.map_path)?;
        self.save_record()?;
        let _ = fs::remove_file(&self.journal_path);
        self.journal = open_journal(&self.journal_path)?;
        self.journal_entries = 0;
        Ok(())
    }

    pub fn retry_key(&self) -> &str {
        &self.saved.retry
    }

    pub fn session(&self) -> Option<Zeroizing<String>> {
        self.saved.session.clone()
    }

    pub fn set_session(&mut self, session: Zeroizing<String>) -> Result<()> {
        self.saved.session = Some(session);
        self.save_record()
    }

    /// Clears an expired session credential and rotates the retry key while preserving verified frames.
    pub fn rotate_session(&mut self) -> Result<()> {
        self.saved.session = None;
        self.saved.retry = fresh_retry_key()?;
        self.save_record()
    }

    pub fn has_frame(&self, frame: u64) -> bool {
        self.map.has(frame)
    }

    pub fn completed_frames(&self) -> u64 {
        self.map.completed()
    }

    pub fn completed_bytes(&self) -> u64 {
        self.map.completed_bytes(self.saved.total_size)
    }

    /// Clones the underlying partial file handle for concurrent positional frame writes.
    pub fn writer_handle(&self) -> Result<File> {
        Ok(self.file.try_clone()?)
    }

    /// Records a batch of authenticated frames already written to the partial file using an
    /// append-only checksummed journal so checkpoint writes stay O(batch) instead of O(file size).
    pub fn record_frames(&mut self, done: &[(u64, [u8; 32])]) -> Result<()> {
        if done.is_empty() {
            return Ok(());
        }
        // Crash order: flush decrypted plaintext to disk before journaling its frame hashes.
        self.file.sync_data()?;
        let mut batch = Vec::with_capacity(done.len() * JOURNAL_RECORD_LEN);
        for &(frame, digest) in done {
            self.map.set(frame, digest);
            batch.extend_from_slice(&encode_journal_record(frame, &digest));
        }
        self.journal.write_all(&batch)?;
        self.journal.sync_data()?;
        self.journal_entries += done.len();
        self.saved.completed_frames = self.map.completed();
        if self.journal_entries >= JOURNAL_COMPACT_THRESHOLD {
            self.compact()?;
        } else {
            self.save_record()?;
        }
        Ok(())
    }

    /// Publishes the completed, verified file atomically in O(1) without duplicating disk space.
    pub fn publish(self, target: &Path, size: u64) -> Result<()> {
        ensure!(
            self.map.completed() == self.saved.total_frames,
            "download is incomplete"
        );
        self.file.set_len(size)?;
        self.file.sync_all()?;
        let Self {
            record,
            map_path,
            journal_path,
            journal,
            part,
            file,
            ..
        } = self;
        drop(journal);
        publish_noclobber(&file, &part, target)?;
        let _ = fs::remove_file(&record);
        let _ = fs::remove_file(&map_path);
        let _ = fs::remove_file(&journal_path);
        Ok(())
    }

    /// Deletes the partial plaintext file and checkpoint metadata cleanly (on cancel or terminal error).
    pub fn discard(self) {
        let Self {
            record,
            map_path,
            journal_path,
            journal,
            part,
            file,
            ..
        } = self;
        drop(journal);
        let _ = fs::remove_file(&part);
        let _ = fs::remove_file(&map_path);
        let _ = fs::remove_file(&journal_path);
        let _ = fs::remove_file(&record);
        drop(file);
    }
}

pub(crate) fn write_frame_at(file: &File, frame_index: u64, plaintext: &[u8]) -> Result<[u8; 32]> {
    let offset = frame_index
        .checked_mul(FRAME_BYTES)
        .context("frame offset overflow")?;
    let digest: [u8; 32] = Sha256::digest(plaintext).into();
    write_all_at(file, offset, plaintext)?;
    Ok(digest)
}

fn fresh_retry_key() -> Result<Zeroizing<String>> {
    let mut seed = Zeroizing::new([0u8; 32]);
    OsRng
        .try_fill_bytes(seed.as_mut())
        .map_err(|_| anyhow!("randomness unavailable"))?;
    Ok(Zeroizing::new(URL_SAFE_NO_PAD.encode(seed.as_slice())))
}

fn part_name(stem: &str) -> Option<String> {
    let hash = stem.strip_prefix("receive-")?;
    (hash.len() == 43
        && hash
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b)))
    .then(|| format!(".buraq-{}.part", &hash[..22]))
}

const SHARED_DESTINATION: &str = "Choose a download folder that other local users cannot modify";

#[cfg(unix)]
fn check_destination(parent: &Path) -> Result<()> {
    check_ancestors(parent)?;
    // A symlink on the way (macOS keeps /tmp and /var in /private) leads somewhere else, so the
    // folders it resolves to must pass too.
    let real = fs::canonicalize(parent)?;
    if real != parent {
        check_ancestors(&real)?;
    }
    Ok(())
}

#[cfg(unix)]
fn check_ancestors(parent: &Path) -> Result<()> {
    use std::os::unix::fs::MetadataExt;
    let user = rustix::process::geteuid().as_raw();
    let ancestors: Vec<_> = parent.ancestors().collect();
    let mut private = false;
    for ancestor in ancestors.into_iter().rev() {
        let meta = fs::symlink_metadata(ancestor)?;
        let is_parent = ancestor == parent;
        #[cfg(target_os = "android")]
        let system_ancestor = !is_parent && meta.uid() == 1000 && meta.gid() == 1000;
        #[cfg(not(target_os = "android"))]
        let system_ancestor = false;

        let trusted = meta.uid() == 0 || meta.uid() == user || system_ancestor;
        if meta.file_type().is_symlink() {
            // Only someone who can change the folder holding a link can repoint it, and that
            // folder was checked a step earlier. Its target is checked by the caller.
            ensure!(trusted, SHARED_DESTINATION);
            continue;
        }
        // A sticky ancestor (such as /tmp) protects the trusted, owned entry below it.
        let sticky_ancestor = !is_parent && meta.mode() & 0o1000 != 0;
        // On Android every app gets a unique private UID == GID (u0_aN:u0_aN) and system-owned
        // /data ancestors use system:system 0771; world-write (0o002) remains strictly forbidden.
        #[cfg(target_os = "android")]
        let safe_mode = {
            let private_group = (meta.uid() == user && meta.gid() == user) || system_ancestor;
            if private_group {
                meta.mode() & 0o002 == 0
            } else {
                meta.mode() & 0o022 == 0
            }
        };
        #[cfg(not(target_os = "android"))]
        let safe_mode = meta.mode() & 0o022 == 0;

        ensure!(
            meta.is_dir() && trusted && (private || safe_mode || sticky_ancestor),
            SHARED_DESTINATION,
        );
        private |= meta.uid() == user && meta.mode() & 0o077 == 0;
    }
    Ok(())
}

#[cfg(windows)]
fn check_destination(parent: &Path) -> Result<()> {
    use windows_sys::Win32::{
        Foundation::{GENERIC_ALL, GENERIC_WRITE},
        Storage::FileSystem::{
            DELETE, FILE_DELETE_CHILD, FILE_WRITE_ATTRIBUTES, WRITE_DAC, WRITE_OWNER,
        },
    };
    let replace = DELETE
        | FILE_DELETE_CHILD
        | FILE_WRITE_ATTRIBUTES
        | WRITE_DAC
        | WRITE_OWNER
        | GENERIC_WRITE
        | GENERIC_ALL;
    // An unrelated user must be unable to replace an ancestor entry or change the selected folder.
    for ancestor in parent.ancestors() {
        if ancestor.parent().is_none() && !ancestor.has_root() {
            break;
        }
        let rights = if ancestor == parent {
            crate::win::WRITE | replace
        } else {
            replace
        };
        ensure!(
            !crate::win::untrusted(ancestor, rights)?,
            SHARED_DESTINATION
        );
    }
    Ok(())
}

fn open_partial(path: &Path, create: bool) -> Result<File> {
    let mut options = File::options();
    options.read(true).write(true).create_new(create);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options
            .mode(0o600)
            .custom_flags(rustix::fs::OFlags::NOFOLLOW.bits() as i32);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = options.open(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let meta = file.metadata()?;
        ensure!(
            meta.is_file()
                && meta.nlink() == 1
                && meta.uid() == rustix::process::geteuid().as_raw()
                && meta.mode() & 0o077 == 0,
            "saved download file is unsafe to reuse",
        );
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        let meta = file.metadata()?;
        ensure!(
            meta.is_file()
                && meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0
                && crate::win::file_identity(&file)?.links == 1,
            "saved download file is unsafe to reuse",
        );
        if create && let Err(error) = crate::win::make_private(path, false) {
            drop(file);
            let _ = fs::remove_file(path);
            return Err(error.into());
        }
        ensure!(
            !crate::win::untrusted(path, crate::win::READ | crate::win::WRITE)?,
            "saved download file is unsafe to reuse"
        );
    }
    Ok(file)
}

fn publish_noclobber(file: &File, part: &Path, target: &Path) -> Result<()> {
    let parent = target.parent().context("missing destination folder")?;
    check_destination(parent)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let open = file.metadata()?;
        let current = fs::symlink_metadata(part)?;
        ensure!(
            current.is_file() && current.dev() == open.dev() && current.ino() == open.ino(),
            "the partial download changed before publishing"
        );
    }
    #[cfg(windows)]
    ensure!(
        crate::win::file_identity(file)? == crate::win::file_identity(&open_partial(part, false)?)?,
        "the partial download changed before publishing"
    );
    match fs::hard_link(part, target) {
        Ok(()) => {}
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
            return Err(anyhow!("{} already exists", target.display()));
        }
        Err(_) => {
            // Read the authenticated, locked handle rather than reopening the part's path.
            let mut src = file.try_clone()?;
            src.rewind()?;
            let mut tmp = tempfile::NamedTempFile::new_in(parent)?;
            #[cfg(windows)]
            crate::win::make_private(tmp.path(), false)?;
            io::copy(&mut src, &mut tmp)?;
            tmp.as_file().sync_all()?;
            tmp.persist_noclobber(target)?;
        }
    }
    let _ = fs::remove_file(part);
    #[cfg(unix)]
    let _ = File::open(parent).and_then(|dir| dir.sync_all());
    Ok(())
}

#[cfg(unix)]
fn write_all_at(file: &File, offset: u64, data: &[u8]) -> io::Result<()> {
    use std::os::unix::fs::FileExt;
    file.write_all_at(data, offset)
}

#[cfg(windows)]
fn write_all_at(file: &File, mut offset: u64, mut data: &[u8]) -> io::Result<()> {
    use std::os::windows::fs::FileExt;
    while !data.is_empty() {
        let written = file.seek_write(data, offset)?;
        if written == 0 {
            return Err(io::Error::new(
                io::ErrorKind::WriteZero,
                "failed to write frame to disk",
            ));
        }
        data = &data[written..];
        offset += written as u64;
    }
    Ok(())
}

#[cfg(unix)]
fn read_exact_at(file: &File, offset: u64, buf: &mut [u8]) -> io::Result<()> {
    use std::os::unix::fs::FileExt;
    file.read_exact_at(buf, offset)
}

#[cfg(windows)]
fn read_exact_at(file: &File, mut offset: u64, mut buf: &mut [u8]) -> io::Result<()> {
    use std::os::windows::fs::FileExt;
    while !buf.is_empty() {
        let read = file.seek_read(buf, offset)?;
        if read == 0 {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "saved download is incomplete",
            ));
        }
        buf = &mut buf[read..];
        offset += read as u64;
    }
    Ok(())
}

/// Removes abandoned download checkpoints older than 7 days when no process holds their lock.
fn sweep_stale(dir: &Path) {
    let cutoff = now().saturating_sub(STALE_CHECKPOINT_SECS);
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if !name.starts_with("receive-") || !name.ends_with(".json") {
            continue;
        }
        let Ok(file) = File::open(&path) else {
            continue;
        };
        let Ok(saved) = serde_json::from_reader::<_, Saved>(file) else {
            continue;
        };
        if saved.updated > cutoff {
            continue;
        }
        let Some(expected) = name.strip_suffix(".json").and_then(part_name) else {
            continue;
        };
        if !saved.part.is_absolute()
            || saved
                .part
                .file_name()
                .is_none_or(|leaf| leaf != expected.as_str())
            || saved
                .part
                .parent()
                .is_none_or(|parent| check_destination(parent).is_err())
        {
            continue;
        }
        match fs::symlink_metadata(&saved.part) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            _ => {
                let Ok(part_file) = open_partial(&saved.part, false) else {
                    continue;
                };
                if crate::state::try_lock_exclusive(&part_file).is_err()
                    || fs::remove_file(&saved.part).is_err()
                {
                    continue;
                }
            }
        }
        let _ = fs::remove_file(path.with_extension("map"));
        let _ = fs::remove_file(path.with_extension("log"));
        let _ = fs::remove_file(&path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn private_tempdir() -> tempfile::TempDir {
        let mut builder = tempfile::Builder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            builder.permissions(fs::Permissions::from_mode(0o700));
        }
        #[cfg(windows)]
        builder.prefix(".buraq-test-");
        builder.tempdir().unwrap()
    }

    #[test]
    fn cli_and_desktop_can_checkpoint_the_same_target_independently() {
        let dir = private_tempdir();
        let cli = StateDir(dir.path().join("buraq"));
        let desktop = StateDir(dir.path().join("buraq-desktop"));
        let cli = StateDir::create(cli.0).unwrap();
        let desktop = StateDir::create(desktop.0).unwrap();
        let target = dir.path().join("movie.bin");
        let open =
            |state| Checkpoint::open("https://api.example", "transfer", &[1], state, &target, 42);
        let cli_download = open(&cli).unwrap();
        let desktop_download = open(&desktop).unwrap();
        assert_ne!(cli_download.part, desktop_download.part);
        assert_ne!(cli_download.retry_key(), desktop_download.retry_key());

        let cli_part = cli_download.part.clone();
        drop(cli_download);
        assert_eq!(open(&cli).unwrap().part, cli_part);
    }

    #[cfg(unix)]
    #[test]
    fn refuses_linked_partials_and_directories_other_users_can_modify() {
        use std::os::unix::fs::{PermissionsExt, symlink};
        // Under /tmp, which everyone shares: a folder in a private one is safe whatever its mode.
        let root = tempfile::tempdir_in("/tmp").unwrap();
        let plain = root.path().join("keep");
        fs::write(&plain, b"keep this file").unwrap();
        let link = root.path().join(".buraq-test.part");
        symlink(&plain, &link).unwrap();
        assert!(open_partial(&link, false).is_err());
        assert!(open_partial(&link, true).is_err());
        assert_eq!(fs::read(&plain).unwrap(), b"keep this file");

        fs::set_permissions(root.path(), fs::Permissions::from_mode(0o777)).unwrap();
        assert!(check_destination(root.path()).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn links_are_followed_to_the_folder_they_reach() {
        use std::os::unix::fs::{PermissionsExt, symlink};
        let root = tempfile::tempdir_in("/tmp").unwrap();
        fs::set_permissions(root.path(), fs::Permissions::from_mode(0o755)).unwrap();
        let shared = root.path().join("shared");
        let mine = root.path().join("mine");
        fs::create_dir(&shared).unwrap();
        fs::create_dir(&mine).unwrap();
        fs::set_permissions(&shared, fs::Permissions::from_mode(0o777)).unwrap();
        fs::set_permissions(&mine, fs::Permissions::from_mode(0o700)).unwrap();
        symlink(&shared, root.path().join("to-shared")).unwrap();
        symlink(&mine, root.path().join("to-mine")).unwrap();
        assert!(check_destination(&root.path().join("to-shared")).is_err());
        check_destination(&root.path().join("to-mine")).unwrap();
        check_destination(&mine).unwrap();
    }

    #[test]
    fn publishing_does_not_replace_an_existing_file() {
        let dir = private_tempdir();
        let part = dir.path().join(".buraq-test.part");
        let target = dir.path().join("download");
        fs::write(&part, b"received").unwrap();
        fs::write(&target, b"keep").unwrap();
        let open = File::open(&part).unwrap();
        assert!(publish_noclobber(&open, &part, &target).is_err());
        assert_eq!(fs::read(&target).unwrap(), b"keep");
        assert_eq!(fs::read(&part).unwrap(), b"received");
    }

    #[test]
    fn out_of_order_bitmap_checkpoint_verifies_and_publishes_zero_copy() {
        let dir = private_tempdir();
        let target = dir.path().join("movie.bin");
        let total_size = 2 * FRAME_BYTES + 123;
        let total_frames = 3;
        let state_tmp = private_tempdir();
        // Set up isolated FrameMap roundtrip and write_frame_at checks.
        let _ = state_tmp;
        let part = dir.path().join(".test.part");
        let file = File::options()
            .read(true)
            .write(true)
            .create(true)
            .truncate(true)
            .open(&part)
            .unwrap();
        let f2 = vec![0xCCu8; 123];
        let f0 = vec![0xAAu8; FRAME_BYTES as usize];
        let f1 = vec![0xBBu8; FRAME_BYTES as usize];
        let h2 = write_frame_at(&file, 2, &f2).unwrap();
        let h0 = write_frame_at(&file, 0, &f0).unwrap();
        let h1 = write_frame_at(&file, 1, &f1).unwrap();
        file.set_len(total_size).unwrap();
        file.sync_all().unwrap();
        drop(file);

        let mut map = FrameMap::empty(total_frames);
        map.set(2, h2);
        map.set(0, h0);
        assert_eq!(map.completed(), 2);
        assert_eq!(map.completed_bytes(total_size), FRAME_BYTES + 123);
        let map_file = dir.path().join("test.map");
        fs::write(&map_file, map.encode()).unwrap();
        let loaded = FrameMap::load(&map_file, total_frames).unwrap();
        assert!(loaded.has(0) && !loaded.has(1) && loaded.has(2));
        map.set(1, h1);
        assert_eq!(map.completed(), 3);

        let file = File::open(&part).unwrap();
        publish_noclobber(&file, &part, &target).unwrap();
        assert!(!part.exists());
        assert_eq!(fs::metadata(&target).unwrap().len(), total_size);
        let content = fs::read(&target).unwrap();
        assert_eq!(&content[..FRAME_BYTES as usize], &f0[..]);
        assert_eq!(
            &content[FRAME_BYTES as usize..2 * FRAME_BYTES as usize],
            &f1[..]
        );
        assert_eq!(&content[2 * FRAME_BYTES as usize..], &f2[..]);
    }
}

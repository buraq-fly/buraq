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

    /// Reads a saved map. A damaged one counts as empty: its frames are downloaded again.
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
        if raw.len() != expected_len
            || &raw[..4] != MAP_MAGIC
            || raw[4] != MAP_VERSION
            || u64::from_le_bytes(raw[8..16].try_into().unwrap()) != total_frames
        {
            return Ok(Self::empty(total_frames));
        }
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

    /// Forgets a frame, so it is downloaded again.
    fn clear(&mut self, frame: u64) {
        if self.has(frame) {
            self.bitmap[(frame / 8) as usize] &= !(1 << (frame % 8));
            self.completed -= 1;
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

        // The partial file can be there without a record (a crash between the two), or gone while
        // the record stays (someone cleaned up the folder). Neither may block the download.
        let (file, had_part) = match open_partial(&part, false) {
            Ok(file) => (file, true),
            Err(e) if is_not_found(&e) => (
                open_partial(&part, true).context("could not create a new partial file")?,
                false,
            ),
            Err(e) => return Err(e),
        };
        crate::state::try_lock_exclusive(&file)
            .context("another download is using this destination")?;
        // A record that cannot be read or does not fit is worth no more than none.
        let resumed = match File::open(&record) {
            Ok(reader) => serde_json::from_reader::<_, Saved>(io::BufReader::new(reader))
                .ok()
                .filter(|saved| {
                    saved.part == part
                        && saved.total_size == total_size
                        && saved.total_frames == total_frames
                }),
            Err(e) if e.kind() == io::ErrorKind::NotFound => None,
            Err(e) => return Err(e.into()),
        };
        let fresh = resumed.is_none();
        let (mut map, journal_entries) = if had_part && !fresh {
            let mut map = FrameMap::load(&map_path, total_frames)?;
            let journal_entries = replay_journal(&journal_path, &mut map)?;
            (map, journal_entries)
        } else {
            file.set_len(0)?;
            let _ = fs::remove_file(&map_path);
            let _ = fs::remove_file(&journal_path);
            (FrameMap::empty(total_frames), 0)
        };
        // The session and retry key stay even when the partial file is gone, so starting the
        // file over does not spend another of the link's downloads.
        let mut saved = match resumed {
            Some(saved) => saved,
            None => Saved {
                retry: fresh_retry_key()?,
                session: None,
                part: part.clone(),
                total_size,
                total_frames,
                completed_frames: 0,
                updated: now(),
            },
        };

        // Verify every checkpointed frame on disk before trusting it. One that is missing or
        // changed is downloaded again; the rest are kept.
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
                if file_len < offset + plain_len as u64 {
                    map.clear(f);
                    continue;
                }
                read_exact_at(&file, offset, &mut verify_buf[..plain_len])?;
                let digest: [u8; 32] = Sha256::digest(&verify_buf[..plain_len]).into();
                if digest != map.hashes[f as usize] {
                    map.clear(f);
                }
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
        crate::download_mark::set(&self.file, &self.part);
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

/// Refuses a folder where another user of this computer could swap or replace what is saved.
#[cfg(unix)]
pub(crate) fn check_destination(parent: &Path) -> Result<()> {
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
        // World-write is never fine. Group-write is when the group holds only this user: many
        // Linux systems give everyone such a group and make new folders 0775. On Android every
        // app has its own (u0_aN:u0_aN), and /data ancestors are system:system 0771.
        let own_group = system_ancestor
            || meta.uid() == user && meta.mode() & 0o022 == 0o020 && only_mine(meta.gid(), user);
        let writable = if own_group { 0o002 } else { 0o022 };
        let safe_mode = meta.mode() & writable == 0;

        ensure!(
            meta.is_dir() && trusted && (private || safe_mode || sticky_ancestor),
            SHARED_DESTINATION,
        );
        private |= meta.uid() == user && meta.mode() & 0o077 == 0;
    }
    Ok(())
}

/// Whether the group `gid` is the private one of `user`, with nobody else in it.
#[cfg(target_os = "android")]
fn only_mine(gid: u32, user: u32) -> bool {
    gid == user
}

/// Whether the group `gid` is the private one of `user`, with nobody else in it. Groups that
/// are not in the local files (a company directory, say) can't be checked, so they don't count.
#[cfg(all(unix, not(target_os = "android")))]
fn only_mine(gid: u32, user: u32) -> bool {
    if gid != user {
        return false;
    }
    let read = |path| fs::read_to_string(path).unwrap_or_default();
    private_group(&read("/etc/passwd"), &read("/etc/group"), gid, user)
}

#[cfg(all(unix, not(target_os = "android")))]
fn private_group(passwd: &str, group: &str, gid: u32, user: u32) -> bool {
    let id = |field: Option<&str>| field.and_then(|v| v.parse::<u32>().ok());
    // name:password:uid:gid:... Nobody else may have it as their main group.
    let mut owner = None;
    for line in passwd.lines() {
        let mut fields = line.split(':');
        let name = fields.next();
        let uid = id(fields.nth(1));
        if id(fields.next()) == Some(gid) {
            if uid != Some(user) || owner.is_some() {
                return false;
            }
            owner = name;
        }
    }
    let Some(owner) = owner else { return false };
    // name:password:gid:members. It must be listed, with no member but its owner.
    let mut listed = false;
    for line in group.lines() {
        let mut fields = line.split(':');
        if id(fields.nth(2)) == Some(gid) {
            listed = true;
            let members = fields.next().unwrap_or_default();
            if !members.split(',').all(|m| m.is_empty() || m == owner) {
                return false;
            }
        }
    }
    listed
}

/// Refuses a folder where another user of this computer could swap or replace what is saved.
#[cfg(windows)]
pub(crate) fn check_destination(parent: &Path) -> Result<()> {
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

fn is_not_found(error: &anyhow::Error) -> bool {
    error
        .downcast_ref::<io::Error>()
        .is_some_and(|e| e.kind() == io::ErrorKind::NotFound)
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
            crate::download_mark::set(tmp.as_file(), tmp.path());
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

    const RESUME_SIZE: u64 = 2 * FRAME_BYTES + 123;

    fn resume_frames() -> [Vec<u8>; 3] {
        [
            vec![0xAA; FRAME_BYTES as usize],
            vec![0xBB; FRAME_BYTES as usize],
            vec![0xCC; 123],
        ]
    }

    /// A download that stopped with a session and all three frames saved.
    fn interrupted(state: &StateDir, target: &Path) -> PathBuf {
        let mut checkpoint = open_resume(state, target);
        checkpoint
            .set_session(Zeroizing::new("session".into()))
            .unwrap();
        let file = checkpoint.writer_handle().unwrap();
        let done: Vec<_> = (0u64..)
            .zip(resume_frames())
            .map(|(f, plain)| (f, write_frame_at(&file, f, &plain).unwrap()))
            .collect();
        checkpoint.record_frames(&done).unwrap();
        assert_eq!(checkpoint.completed_frames(), 3);
        checkpoint.part.clone()
    }

    fn open_resume(state: &StateDir, target: &Path) -> Checkpoint {
        Checkpoint::open(
            "https://api.example",
            "transfer",
            &[1],
            state,
            target,
            RESUME_SIZE,
        )
        .unwrap()
    }

    #[test]
    fn a_missing_partial_file_starts_over_in_the_same_session() {
        let dir = private_tempdir();
        let state = StateDir::create(dir.path().join("state")).unwrap();
        let target = dir.path().join("movie.bin");
        let part = interrupted(&state, &target);
        fs::remove_file(&part).unwrap();

        let again = open_resume(&state, &target);
        assert_eq!(again.completed_frames(), 0);
        assert_eq!(again.session().unwrap().as_str(), "session");
        drop(again);
        // The old frame map must not come back on the next try either.
        assert_eq!(open_resume(&state, &target).completed_frames(), 0);
    }

    #[test]
    fn only_damaged_frames_are_downloaded_again() {
        let dir = private_tempdir();
        let state = StateDir::create(dir.path().join("state")).unwrap();
        let target = dir.path().join("movie.bin");
        let part = interrupted(&state, &target);
        let file = File::options().write(true).open(&part).unwrap();
        write_all_at(&file, FRAME_BYTES + 5, b"changed").unwrap();
        file.set_len(2 * FRAME_BYTES + 100).unwrap();
        drop(file);

        let mut again = open_resume(&state, &target);
        assert!(again.has_frame(0) && !again.has_frame(1) && !again.has_frame(2));
        let handle = again.writer_handle().unwrap();
        let frames = resume_frames();
        let redone: Vec<_> = [1u64, 2]
            .map(|f| (f, write_frame_at(&handle, f, &frames[f as usize]).unwrap()))
            .into();
        again.record_frames(&redone).unwrap();
        // Windows keeps the file locked for as long as any handle is open.
        drop(handle);
        again.publish(&target, RESUME_SIZE).unwrap();
        assert_eq!(fs::read(&target).unwrap(), frames.concat());
        #[cfg(any(windows, target_os = "macos"))]
        assert!(crate::download_mark::is_set(&target));
    }

    #[test]
    fn a_lost_or_damaged_record_does_not_block_the_download() {
        let dir = private_tempdir();
        let state = StateDir::create(dir.path().join("state")).unwrap();
        let target = dir.path().join("movie.bin");
        interrupted(&state, &target);
        let checkpoint = open_resume(&state, &target);
        let (record, map_path) = (checkpoint.record.clone(), checkpoint.map_path.clone());
        drop(checkpoint);

        fs::write(&map_path, b"damaged").unwrap();
        assert_eq!(open_resume(&state, &target).completed_frames(), 3); // still in the journal
        fs::write(&record, b"{").unwrap();
        assert_eq!(open_resume(&state, &target).completed_frames(), 0);
        fs::remove_file(&record).unwrap();
        let fresh = open_resume(&state, &target);
        assert_eq!(fresh.completed_frames(), 0);
        assert!(fresh.session().is_none());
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

    #[cfg(all(unix, not(target_os = "android")))]
    #[test]
    fn a_group_counts_as_private_only_with_nobody_else_in_it() {
        let passwd = "root:x:0:0::/root:/bin/sh\nana:x:1000:1000::/home/ana:/bin/sh\n";
        let ok = |passwd: &str, group: &str| private_group(passwd, group, 1000, 1000);
        assert!(ok(passwd, "root:x:0:\nana:x:1000:\n"));
        assert!(ok(passwd, "ana:x:1000:ana\n"));
        assert!(!ok(passwd, "ana:x:1000:ana,bo\n"));
        assert!(!ok(passwd, "ana:x:1000:\nteam:x:1000:bo\n"));
        assert!(!ok(passwd, "root:x:0:\n"));
        assert!(!ok("", "ana:x:1000:\n"));
        // Someone else with it as their main group is in it without being listed.
        let shared = format!("{passwd}bo:x:1001:1000::/home/bo:/bin/sh\n");
        assert!(!ok(&shared, "ana:x:1000:\n"));
        assert!(!private_group(passwd, "users:x:100:\n", 100, 1000));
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

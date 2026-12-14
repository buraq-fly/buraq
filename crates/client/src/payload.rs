// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
use anyhow::{Context, Result, bail, ensure};
use buraq_protocol::{
    MAX_ENCRYPTED_METADATA_BYTES, MAX_TRANSFER_BYTES, ManifestEntry, Metadata, PayloadType,
    sanitize_filename,
};
use std::{
    collections::HashSet,
    fs::{self, File},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    time::SystemTime,
};

use std::sync::Arc;

/// A caller-supplied streaming file source (used on Android for `content://` URIs opened
/// via `ContentResolver` without copying files to app storage).
pub struct StreamSource {
    pub name: String,
    pub size: u64,
    pub mime_type: Option<String>,
    /// Optional persisted source locator (e.g. an Android `content://` URI) stored in upload
    /// checkpoints so interrupted transfers can reopen the original items on resume.
    pub uri: Option<String>,
    /// Optional revision verifier (e.g. checking provider `LAST_MODIFIED` or `(dev, ino, mtime, size)`
    /// before and after opening a stream) to catch mutable providers swapping content mid-transfer.
    pub verify_unchanged: Option<Arc<dyn Fn() -> Result<()> + Send + Sync>>,
    pub open: Arc<dyn Fn() -> io::Result<Box<dyn Read + Send>> + Send + Sync>,
}

enum EntrySource {
    File {
        path: PathBuf,
        modified: SystemTime,
        #[cfg(unix)]
        identity: (u64, u64),
        /// Windows has no stable file number in std. A replacement usually has a new birth time.
        #[cfg(windows)]
        created: SystemTime,
    },
    Stream {
        open: Arc<dyn Fn() -> io::Result<Box<dyn Read + Send>> + Send + Sync>,
        verify_unchanged: Option<Arc<dyn Fn() -> Result<()> + Send + Sync>>,
        /// SHA-256 digest observed on the first full read of this stream, used to detect any
        /// silent same-length replacement if the entry is read again (e.g. Nearby + cloud or retry).
        digest: std::sync::Mutex<Option<[u8; 32]>>,
    },
}

struct Entry {
    source: EntrySource,
    name: String,
    dir: bool,
    size: u64,
}
impl Entry {
    fn verify_meta(&self) -> Result<()> {
        match &self.source {
            EntrySource::File { path, .. } => self.verify(&fs::symlink_metadata(path)?),
            EntrySource::Stream {
                verify_unchanged, ..
            } => {
                if let Some(check) = verify_unchanged {
                    check()?;
                }
                Ok(())
            }
        }
    }
    fn verify(&self, m: &fs::Metadata) -> Result<()> {
        let EntrySource::File {
            modified,
            #[cfg(unix)]
            identity,
            #[cfg(windows)]
            created,
            ..
        } = &self.source
        else {
            return Ok(());
        };
        ensure!(
            (self.dir && m.is_dir() || !self.dir && m.is_file() && m.len() == self.size)
                && m.modified()? == *modified,
            "source changed during transfer"
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            ensure!(
                (m.dev(), m.ino()) == *identity,
                "source replaced during transfer"
            );
        }
        #[cfg(windows)]
        ensure!(m.created()? == *created, "source replaced during transfer");
        Ok(())
    }
    fn copy(&self, out: &mut impl Write) -> Result<()> {
        match &self.source {
            EntrySource::File { path, .. } => {
                let file = File::open(path).context("opening upload source")?;
                self.verify(&file.metadata()?)?;
                let mut limited = file.take(self.size);
                ensure!(
                    io::copy(&mut limited, out)? == self.size,
                    "source was truncated"
                );
                self.verify(&limited.into_inner().metadata()?)?;
                self.verify(&fs::symlink_metadata(path)?)
            }
            EntrySource::Stream {
                open,
                verify_unchanged,
                digest,
            } => {
                use sha2::{Digest, Sha256};
                if let Some(check) = verify_unchanged {
                    check()?;
                }
                let mut reader = open().context("opening upload source")?;
                let mut hasher = Sha256::new();
                let mut buf = [0u8; 64 * 1024];
                let mut remaining = self.size;
                while remaining > 0 {
                    let want = (remaining as usize).min(buf.len());
                    let n = reader.read(&mut buf[..want])?;
                    if n == 0 {
                        bail!("source was truncated during transfer");
                    }
                    hasher.update(&buf[..n]);
                    out.write_all(&buf[..n])?;
                    remaining -= n as u64;
                }
                // Confirm the underlying content did not grow past the declared length.
                let mut probe = [0u8; 1];
                ensure!(
                    reader.read(&mut probe)? == 0,
                    "source changed during transfer"
                );
                if let Some(check) = verify_unchanged {
                    check()?;
                }
                let hash: [u8; 32] = hasher.finalize().into();
                let mut slot = digest.lock().expect("stream digest lock");
                if let Some(previous) = *slot {
                    ensure!(previous == hash, "source changed during transfer");
                } else {
                    *slot = Some(hash);
                }
                Ok(())
            }
        }
    }
}

pub struct Payload {
    sources: Vec<PathBuf>,
    entries: Vec<Entry>,
    pub metadata: Metadata,
    zip: bool,
}
impl Payload {
    /// Original source paths (absolute where possible) used to construct this payload.
    pub fn source_paths(&self) -> &[PathBuf] {
        &self.sources
    }
    /// How many files it holds, not counting folders.
    pub fn files(&self) -> usize {
        self.entries.iter().filter(|entry| !entry.dir).count()
    }
    /// How many folders it holds.
    pub fn folders(&self) -> usize {
        self.entries.iter().filter(|entry| entry.dir).count()
    }
    /// The size of what was chosen, before packing.
    pub fn content_size(&self) -> u64 {
        self.entries.iter().map(|entry| entry.size).sum()
    }
    /// Builds a payload from caller-opened streams (e.g. Android `content://` URIs) with zero
    /// upfront copying to disk. Duplicate names are cleanly disambiguated when packing a ZIP.
    pub fn from_streams(items: Vec<StreamSource>) -> Result<Self> {
        ensure!(!items.is_empty(), "select at least one file");
        let zip = items.len() > 1;
        let single_mime = if !zip {
            items[0]
                .mime_type
                .as_deref()
                .filter(|m| !m.is_empty() && m.len() <= 128)
                .map(str::to_owned)
        } else {
            None
        };
        let mut sources = Vec::with_capacity(items.len());
        let mut entries = Vec::with_capacity(items.len());
        let mut names = HashSet::new();
        for item in items {
            if let Some(uri) = item.uri.filter(|u| !u.is_empty()) {
                sources.push(PathBuf::from(uri));
            }
            let base = sanitize_filename(&item.name);
            let name = unique_name(base, &mut names);
            ensure!(name.len() <= u16::MAX as usize, "archive path too long");
            entries.push(Entry {
                source: EntrySource::Stream {
                    open: item.open,
                    verify_unchanged: item.verify_unchanged,
                    digest: std::sync::Mutex::new(None),
                },
                name,
                dir: false,
                size: item.size,
            });
        }
        let first = &entries[0];
        let (name, size, kind, mime) = if zip {
            (
                "files.zip".to_owned(),
                archive_size(&entries)?,
                PayloadType::ZipStream,
                "application/zip".to_owned(),
            )
        } else {
            (
                first.name.clone(),
                first.size,
                PayloadType::SingleFile,
                single_mime.unwrap_or_else(|| "application/octet-stream".to_owned()),
            )
        };
        ensure!(
            size <= MAX_TRANSFER_BYTES,
            "payload exceeds the protocol size limit"
        );
        let mut metadata = Metadata {
            schema_version: 1,
            payload_type: kind,
            display_name: name,
            mime_type: mime,
            total_plaintext_size: size,
            manifest: if zip {
                Some(
                    entries
                        .iter()
                        .map(|e| ManifestEntry {
                            path: e.name.clone(),
                            size: e.size,
                        })
                        .collect(),
                )
            } else {
                None
            },
            nearby_sender: None,
        };
        if metadata.manifest.is_some()
            && serde_json::to_vec(&metadata)
                .is_ok_and(|b| b.len() > MAX_ENCRYPTED_METADATA_BYTES - 40)
        {
            metadata.manifest = None;
        }
        Ok(Self {
            sources,
            entries,
            metadata,
            zip,
        })
    }
    pub fn scan(paths: &[PathBuf]) -> Result<Self> {
        let mut sources = Vec::with_capacity(paths.len());
        let mut entries = Vec::new();
        let mut names = HashSet::new();
        let cwd = std::env::current_dir().ok();
        for path in paths {
            let path = if path.file_name().is_none() {
                fs::canonicalize(path)?
            } else {
                path.clone()
            };
            let resolved = if path.is_absolute() {
                path.clone()
            } else if let Some(dir) = &cwd {
                dir.join(&path)
            } else {
                path.clone()
            };
            sources.push(resolved);
            let name = component(&path)?;
            scan_entry(&path, name, &mut entries, &mut names)?;
        }
        let first = entries.first().context("select at least one file")?;
        let zip = paths.len() > 1 || first.dir;
        let (name, size, kind, mime) = if zip {
            let name = if paths.len() == 1 {
                let mut base = first.name.trim_end_matches('/').to_owned();
                while base.len() > 251 {
                    base.pop();
                }
                let base = base.trim_end_matches([' ', '.']);
                let base = if base.is_empty() { "archive" } else { base };
                format!("{base}.zip")
            } else {
                "files.zip".into()
            };
            (
                name,
                archive_size(&entries)?,
                PayloadType::ZipStream,
                "application/zip",
            )
        } else {
            (
                first.name.clone(),
                first.size,
                PayloadType::SingleFile,
                "application/octet-stream",
            )
        };
        ensure!(
            size <= MAX_TRANSFER_BYTES,
            "payload exceeds the protocol size limit"
        );
        let mut metadata = Metadata {
            schema_version: 1,
            payload_type: kind,
            display_name: name,
            mime_type: mime.into(),
            total_plaintext_size: size,
            manifest: if zip {
                Some(
                    entries
                        .iter()
                        .filter(|e| !e.dir)
                        .map(|e| ManifestEntry {
                            path: e.name.clone(),
                            size: e.size,
                        })
                        .collect(),
                )
            } else {
                None
            },
            nearby_sender: None,
        };
        // Omit the optional manifest when a large directory would overflow the 16 KiB envelope cap.
        if metadata.manifest.is_some()
            && serde_json::to_vec(&metadata)
                .is_ok_and(|b| b.len() > MAX_ENCRYPTED_METADATA_BYTES - 40)
        {
            metadata.manifest = None;
        }
        Ok(Self {
            sources,
            entries,
            metadata,
            zip,
        })
    }
    pub fn write_to(&self, out: &mut impl Write) -> Result<()> {
        if !self.zip {
            return self.entries[0].copy(out);
        }
        let mut archive = rawzip::ZipArchiveWriter::new(out);
        for e in &self.entries {
            e.verify_meta()?;
            if e.dir {
                archive.new_dir(e.name.as_str()).create()?;
            } else {
                let (mut entry, config) = archive.new_file(e.name.as_str()).start()?;
                let mut writer = config.wrap(&mut entry);
                e.copy(&mut writer)?;
                let (_, descriptor) = writer.finish()?;
                entry.finish(descriptor)?;
            }
        }
        archive.finish()?;
        Ok(())
    }
    pub fn verify(&self) -> Result<()> {
        for entry in &self.entries {
            entry.verify_meta()?;
        }
        Ok(())
    }
}

fn unique_name(name: String, seen: &mut HashSet<String>) -> String {
    if seen.insert(name.to_lowercase()) {
        return name;
    }
    let (stem, ext) = match name.rsplit_once('.') {
        Some((s, e)) if !s.is_empty() && !e.is_empty() => (s, Some(e)),
        _ => (name.as_str(), None),
    };
    for n in 2usize.. {
        let candidate = match ext {
            Some(e) => format!("{stem} ({n}).{e}"),
            None => format!("{stem} ({n})"),
        };
        if seen.insert(candidate.to_lowercase()) {
            return candidate;
        }
    }
    unreachable!()
}
fn component(path: &Path) -> Result<String> {
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .context("select a named file or folder with a UTF-8 name")?;
    Ok(sanitize_filename(name))
}
fn scan_entry(
    path: &Path,
    mut name: String,
    entries: &mut Vec<Entry>,
    names: &mut HashSet<String>,
) -> Result<()> {
    let m = fs::symlink_metadata(path).context("reading source metadata")?;
    ensure!(
        m.is_dir() || m.is_file(),
        "selection contains a symlink or special file"
    );
    ensure!(
        names.insert(name.to_lowercase()),
        "duplicate archive path after sanitizing names"
    );
    if m.is_dir() {
        name.push('/');
    }
    ensure!(name.len() <= u16::MAX as usize, "archive path too long");
    #[cfg(unix)]
    use std::os::unix::fs::MetadataExt;
    entries.push(Entry {
        source: EntrySource::File {
            path: path.into(),
            modified: m.modified()?,
            #[cfg(unix)]
            identity: (m.dev(), m.ino()),
            #[cfg(windows)]
            created: m.created()?,
        },
        name: name.clone(),
        dir: m.is_dir(),
        size: if m.is_dir() { 0 } else { m.len() },
    });
    if m.is_dir() {
        let mut children = fs::read_dir(path)?.collect::<io::Result<Vec<_>>>()?;
        children.sort_by_key(|e| e.file_name());
        for child in children {
            let path = child.path();
            let nested = format!("{name}{}", component(&path)?);
            scan_entry(&path, nested, entries, names)?;
        }
    }
    Ok(())
}

// Stored data needs no compression estimate. Each file has a data descriptor;
// ZIP64 widens its sizes and adds only the overflowing central-directory fields.
fn archive_size(entries: &[Entry]) -> Result<u64> {
    let max = u64::from(u32::MAX);
    let mut local = 0u64;
    let mut central = 0u64;
    for e in entries {
        if e.size > MAX_TRANSFER_BYTES || local > MAX_TRANSFER_BYTES || central > MAX_TRANSFER_BYTES
        {
            bail!("archive exceeds the protocol size limit");
        }
        let name = e.name.len() as u64;
        let extra = 16 * u64::from(e.size >= max) + 8 * u64::from(local >= max);
        central += 46 + name + extra + 4 * u64::from(extra > 0);
        let descriptor = if e.dir {
            0
        } else if e.size >= max {
            24
        } else {
            16
        };
        local += 30 + name + e.size + descriptor;
    }
    let zip64 = local >= max || central >= max || entries.len() >= usize::from(u16::MAX);
    Ok(local + central + 22 + 76 * u64::from(zip64))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    fn read_zip(bytes: &[u8]) -> BTreeMap<String, Option<Vec<u8>>> {
        let archive = rawzip::ZipArchive::from_slice(bytes).expect("valid zip archive");
        let mut out = BTreeMap::new();
        let mut entries = archive.entries();
        while let Some(entry) = entries.next_entry().expect("entry header") {
            let name = String::from_utf8(entry.file_path().as_bytes().to_vec()).unwrap();
            if entry.is_dir() {
                out.insert(name, None);
            } else {
                let wayfinder = entry.wayfinder();
                let local = archive.get_entry(wayfinder).expect("local entry");
                let mut content = Vec::new();
                local
                    .verifying_reader(local.data())
                    .read_to_end(&mut content)
                    .unwrap();
                out.insert(name, Some(content));
            }
        }
        out
    }

    #[test]
    fn single_file_and_empty_file() {
        let dir = tempfile::tempdir().unwrap();
        let empty = dir.path().join("empty.bin");
        fs::write(&empty, b"").unwrap();
        let p = Payload::scan(std::slice::from_ref(&empty)).unwrap();
        assert!(matches!(p.metadata.payload_type, PayloadType::SingleFile));
        assert_eq!(p.metadata.display_name, "empty.bin");
        assert_eq!(p.metadata.total_plaintext_size, 0);
        assert!(p.metadata.manifest.is_none());
        let mut out = Vec::new();
        p.write_to(&mut out).unwrap();
        assert!(out.is_empty());

        let file = dir.path().join("hello.txt");
        fs::write(&file, b"hello buraq").unwrap();
        let p = Payload::scan(std::slice::from_ref(&file)).unwrap();
        assert!(matches!(p.metadata.payload_type, PayloadType::SingleFile));
        assert_eq!(p.metadata.total_plaintext_size, 11);
        let mut out = Vec::new();
        p.write_to(&mut out).unwrap();
        assert_eq!(out, b"hello buraq");
        p.verify().unwrap();
    }

    #[test]
    fn folder_zip_stream_size_and_manifest_match_exact_output() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("bundle");
        fs::create_dir_all(root.join("nested/empty_dir")).unwrap();
        fs::write(root.join("a.txt"), b"alpha").unwrap();
        fs::write(root.join("empty.dat"), b"").unwrap();
        fs::write(root.join("nested/utf8_界.bin"), [0x5au8; 4096]).unwrap();

        let p = Payload::scan(std::slice::from_ref(&root)).unwrap();
        assert!(matches!(p.metadata.payload_type, PayloadType::ZipStream));
        assert_eq!(p.metadata.display_name, "bundle.zip");
        assert_eq!(p.metadata.mime_type, "application/zip");
        let manifest = p.metadata.manifest.as_ref().expect("manifest present");
        assert_eq!(manifest.len(), 3);

        let mut zip_bytes = Vec::new();
        p.write_to(&mut zip_bytes).unwrap();
        assert_eq!(zip_bytes.len() as u64, p.metadata.total_plaintext_size);
        p.verify().unwrap();

        let extracted = read_zip(&zip_bytes);
        assert_eq!(extracted.get("bundle/"), Some(&None));
        assert_eq!(extracted.get("bundle/nested/"), Some(&None));
        assert_eq!(extracted.get("bundle/nested/empty_dir/"), Some(&None));
        assert_eq!(
            extracted.get("bundle/a.txt"),
            Some(&Some(b"alpha".to_vec()))
        );
        assert_eq!(extracted.get("bundle/empty.dat"), Some(&Some(Vec::new())));
        assert_eq!(
            extracted.get("bundle/nested/utf8_界.bin"),
            Some(&Some(vec![0x5au8; 4096]))
        );
    }

    #[test]
    fn multi_file_zip_stream_and_large_manifest_fallback() {
        let dir = tempfile::tempdir().unwrap();
        let f1 = dir.path().join("one.txt");
        let f2 = dir.path().join("two.txt");
        fs::write(&f1, b"111").unwrap();
        fs::write(&f2, b"2222").unwrap();
        let p = Payload::scan(&[f1, f2]).unwrap();
        assert!(matches!(p.metadata.payload_type, PayloadType::ZipStream));
        assert_eq!(p.metadata.display_name, "files.zip");
        assert_eq!(p.metadata.manifest.as_ref().unwrap().len(), 2);
        let mut zip_bytes = Vec::new();
        p.write_to(&mut zip_bytes).unwrap();
        assert_eq!(zip_bytes.len() as u64, p.metadata.total_plaintext_size);
        let extracted = read_zip(&zip_bytes);
        assert_eq!(extracted.get("one.txt"), Some(&Some(b"111".to_vec())));
        assert_eq!(extracted.get("two.txt"), Some(&Some(b"2222".to_vec())));

        // Create enough files that the manifest JSON exceeds MAX_ENCRYPTED_METADATA_BYTES - 40.
        let big = dir.path().join("many");
        fs::create_dir(&big).unwrap();
        for i in 0..350 {
            fs::write(
                big.join(format!("file_{i:04}_with_a_longer_name_for_manifest.txt")),
                b"x",
            )
            .unwrap();
        }
        let p = Payload::scan(std::slice::from_ref(&big)).unwrap();
        assert!(p.metadata.manifest.is_none());
        let mut zip_bytes = Vec::new();
        p.write_to(&mut zip_bytes).unwrap();
        assert_eq!(zip_bytes.len() as u64, p.metadata.total_plaintext_size);
    }

    #[test]
    fn rejects_mutations_collisions_and_symlinks() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("mutable.bin");
        fs::write(&file, b"original").unwrap();
        let p = Payload::scan(std::slice::from_ref(&file)).unwrap();
        fs::write(&file, b"mutated_longer").unwrap();
        assert!(p.write_to(&mut Vec::new()).is_err());
        assert!(p.verify().is_err());

        // Case-insensitive collision in multi-file selection.
        let a = dir.path().join("dup.txt");
        let b = dir.path().join("DUP.txt");
        fs::write(&a, b"a").unwrap();
        if fs::write(&b, b"b").is_ok() && fs::read(&a).unwrap() == b"a" {
            assert!(Payload::scan(&[a, b]).is_err());
        }

        #[cfg(unix)]
        {
            let target = dir.path().join("real.txt");
            let link = dir.path().join("sym.txt");
            fs::write(&target, b"real").unwrap();
            std::os::unix::fs::symlink(&target, &link).unwrap();
            assert!(Payload::scan(&[link]).is_err());
        }
    }

    #[test]
    fn zip64_entry_count_size_matches_rawzip_and_long_folder_keeps_zip_ext() {
        struct Sink(u64);
        impl Write for Sink {
            fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
                self.0 += buf.len() as u64;
                Ok(buf.len())
            }
            fn flush(&mut self) -> io::Result<()> {
                Ok(())
            }
        }

        // 65,535 empty directory entries cross ZIP64_THRESHOLD_ENTRIES without using disk space.
        let count = usize::from(u16::MAX);
        let now = SystemTime::UNIX_EPOCH;
        let entries: Vec<Entry> = (0..count)
            .map(|i| Entry {
                source: EntrySource::File {
                    path: PathBuf::new(),
                    modified: now,
                    #[cfg(unix)]
                    identity: (0, 0),
                    #[cfg(windows)]
                    created: now,
                },
                name: format!("d{i:05}/"),
                dir: true,
                size: 0,
            })
            .collect();
        let expected = archive_size(&entries).unwrap();
        let mut sink = Sink(0);
        let mut writer = rawzip::ZipArchiveWriter::new(&mut sink);
        for e in &entries {
            writer.new_dir(e.name.as_str()).create().unwrap();
        }
        writer.finish().unwrap();
        assert_eq!(sink.0, expected);

        let dir = tempfile::tempdir().unwrap();
        let long_dir = dir.path().join("x".repeat(255));
        fs::create_dir(&long_dir).unwrap();
        fs::write(long_dir.join("a.txt"), b"ok").unwrap();
        let p = Payload::scan(std::slice::from_ref(&long_dir)).unwrap();
        assert!(p.metadata.display_name.ends_with(".zip"));
        assert!(p.metadata.display_name.len() <= 255);
    }

    #[test]
    fn stream_sources_pack_and_detect_mutation() {
        let single = Payload::from_streams(vec![StreamSource {
            name: "photo.jpg".into(),
            size: 5,
            mime_type: Some("image/jpeg".into()),
            uri: None,
            verify_unchanged: None,
            open: Arc::new(|| Ok(Box::new(io::Cursor::new(b"hello".to_vec())))),
        }])
        .unwrap();
        assert!(matches!(
            single.metadata.payload_type,
            PayloadType::SingleFile
        ));
        assert_eq!(single.metadata.mime_type, "image/jpeg");
        let mut out = Vec::new();
        single.write_to(&mut out).unwrap();
        assert_eq!(out, b"hello");

        // Duplicate filenames disambiguate cleanly into a stored ZIP.
        let multi = Payload::from_streams(vec![
            StreamSource {
                name: "IMG.jpg".into(),
                size: 3,
                mime_type: Some("image/jpeg".into()),
                uri: None,
                verify_unchanged: None,
                open: Arc::new(|| Ok(Box::new(io::Cursor::new(b"one".to_vec())))),
            },
            StreamSource {
                name: "img.jpg".into(),
                size: 3,
                mime_type: Some("image/jpeg".into()),
                uri: None,
                verify_unchanged: None,
                open: Arc::new(|| Ok(Box::new(io::Cursor::new(b"two".to_vec())))),
            },
        ])
        .unwrap();
        assert!(matches!(
            multi.metadata.payload_type,
            PayloadType::ZipStream
        ));
        let mut zip_bytes = Vec::new();
        multi.write_to(&mut zip_bytes).unwrap();
        assert_eq!(zip_bytes.len() as u64, multi.metadata.total_plaintext_size);
        let files = read_zip(&zip_bytes);
        assert_eq!(
            files.get("IMG.jpg").and_then(|v| v.as_deref()),
            Some(&b"one"[..])
        );
        assert_eq!(
            files.get("img (2).jpg").and_then(|v| v.as_deref()),
            Some(&b"two"[..])
        );

        // Growing stream is rejected.
        let grown = Payload::from_streams(vec![StreamSource {
            name: "mutated.bin".into(),
            size: 4,
            mime_type: None,
            uri: None,
            verify_unchanged: None,
            open: Arc::new(|| Ok(Box::new(io::Cursor::new(b"12345".to_vec())))),
        }])
        .unwrap();
        let mut sink = Vec::new();
        assert!(grown.write_to(&mut sink).is_err());
    }
}

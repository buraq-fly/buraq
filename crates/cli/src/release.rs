// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! Checking a release before it replaces this program: the signature on SHA256SUMS, the file's
//! SHA-256, and the one executable inside the archive. Nothing here touches the network.

use anyhow::{Context, Result, bail, ensure};
use serde::Deserialize;
use std::io::Read;

/// The public half of the key that signs releases, as in an OpenSSH public key line without its
/// `ssh-ed25519` prefix. Builds made without one cannot update themselves.
pub const KEY: Option<&str> = option_env!("BURAQ_RELEASE_KEY");
/// The build this program can replace itself with.
pub const PLATFORM: Option<&str> = if cfg!(all(target_os = "linux", target_arch = "x86_64")) {
    Some("linux-x86_64")
} else if cfg!(all(target_os = "linux", target_arch = "aarch64")) {
    Some("linux-aarch64")
} else if cfg!(target_os = "macos") {
    Some("macos-universal")
} else if cfg!(all(windows, target_arch = "x86_64")) {
    Some("windows-x86_64")
} else if cfg!(all(windows, target_arch = "aarch64")) {
    Some("windows-aarch64")
} else {
    None
};
/// The largest archive and program accepted. Today's are a few megabytes.
const LIMIT: u64 = 128 * 1024 * 1024;
pub const MAX_ARCHIVE: u64 = LIMIT;

// Verifying signatures and comparing versions is shared with the desktop app.
pub use buraq_client::release::{Manifest, Version, listed, verify};
#[derive(Deserialize)]
pub struct Downloads {
    pub cli: Option<Manifest>,
}

/// The program inside a release archive: `buraq` in a .tar.gz, or `buraq.exe` in a .zip.
pub fn unpack(file: &str, archive: &[u8]) -> Result<Vec<u8>> {
    if file.ends_with(".tar.gz") {
        let mut tar = Vec::new();
        flate2::read::GzDecoder::new(archive)
            .take(LIMIT)
            .read_to_end(&mut tar)
            .context("the archive is damaged")?;
        untar(&tar, "buraq")
    } else if file.ends_with(".zip") {
        unzip(archive, "buraq.exe")
    } else {
        bail!("unknown archive type")
    }
}

fn untar(tar: &[u8], wanted: &str) -> Result<Vec<u8>> {
    let mut at = 0;
    while at + 512 <= tar.len() {
        let header = &tar[at..at + 512];
        if header.iter().all(|&b| b == 0) {
            break;
        }
        let field = |range: std::ops::Range<usize>| {
            let raw = &header[range];
            let end = raw.iter().position(|&b| b == 0).unwrap_or(raw.len());
            std::str::from_utf8(&raw[..end])
                .unwrap_or("")
                .trim()
                .to_owned()
        };
        let name = field(0..100);
        let size = u64::from_str_radix(&field(124..136), 8).context("the archive is damaged")?;
        ensure!(size <= LIMIT, "the archive holds something too large");
        let start = at + 512;
        let end = start + size as usize;
        ensure!(end <= tar.len(), "the archive is cut short");
        let regular = matches!(header[156], b'0' | 0);
        if regular && field(345..500).is_empty() && name.trim_start_matches("./") == wanted {
            return Ok(tar[start..end].to_vec());
        }
        at = start + (size as usize).div_ceil(512) * 512;
    }
    bail!("the archive does not hold {wanted}")
}

fn unzip(zip: &[u8], wanted: &str) -> Result<Vec<u8>> {
    let archive = rawzip::ZipArchive::from_slice(zip).context("the archive is damaged")?;
    for record in archive.entries() {
        let record = record.context("the archive is damaged")?;
        if record.is_dir() || record.file_path().as_ref() != wanted.as_bytes() {
            continue;
        }
        ensure!(
            record.uncompressed_size_hint() <= LIMIT,
            "the archive holds something too large"
        );
        let method = record.compression_method();
        let entry = archive
            .get_entry(record.wayfinder())
            .context("the archive is damaged")?;
        let mut out = Vec::new();
        let read = if method == rawzip::CompressionMethod::DEFLATE {
            entry
                .verifying_reader(flate2::read::DeflateDecoder::new(entry.data()).take(LIMIT))
                .read_to_end(&mut out)
        } else if method == rawzip::CompressionMethod::STORE {
            entry.verifying_reader(entry.data()).read_to_end(&mut out)
        } else {
            bail!("the archive uses an unknown compression");
        };
        read.context("the archive is damaged")?;
        return Ok(out);
    }
    bail!("the archive does not hold {wanted}")
}

/// `2026-11-26T12:00:00Z` as `26 November 2026`. The server sends it, so what isn't a date is
/// shown without anything that could drive the terminal.
pub fn day(published: &str) -> String {
    const MONTHS: [&str; 12] = [
        "January",
        "February",
        "March",
        "April",
        "May",
        "June",
        "July",
        "August",
        "September",
        "October",
        "November",
        "December",
    ];
    let mut parts = published.get(..10).unwrap_or("").split('-');
    match (
        parts.next(),
        parts.next().and_then(|m| m.parse::<usize>().ok()),
        parts.next(),
    ) {
        (Some(year), Some(month @ 1..=12), Some(day)) => {
            format!(
                "{} {} {year}",
                day.trim_start_matches('0'),
                MONTHS[month - 1]
            )
        }
        _ => crate::ui::plain(published),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    const SUMS: &str = include_str!("../tests/fixtures/release/SHA256SUMS");
    const SIG: &str = include_str!("../tests/fixtures/release/SHA256SUMS.sig");
    const TEST_KEY: &str = include_str!("../tests/fixtures/release/key");

    #[test]
    fn a_list_signed_with_ssh_keygen_verifies() {
        verify(SUMS.as_bytes(), SIG, TEST_KEY).unwrap();
    }

    #[test]
    fn a_changed_list_or_another_key_does_not() {
        let changed = SUMS.replace('a', "c");
        assert!(verify(changed.as_bytes(), SIG, TEST_KEY).is_err());
        let other = "AAAAC3NzaC1lZDI1NTE5AAAAIB7Whyoic/hv40YxvsiTFth27XsVkVy5E8FVBCmHCL5G";
        let error = verify(SUMS.as_bytes(), SIG, other).unwrap_err();
        assert!(error.to_string().contains("different key"));
        assert!(verify(SUMS.as_bytes(), "not a signature", TEST_KEY).is_err());
    }

    #[test]
    fn the_list_names_each_file_once() {
        assert_eq!(listed(SUMS, "buraq-linux-x86_64.tar.gz"), Some([0xaa; 32]));
        assert_eq!(listed(SUMS, "buraq-windows-x86_64.zip"), Some([0xbb; 32]));
        assert_eq!(listed(SUMS, "buraq-macos-universal.tar.gz"), None);
    }

    #[test]
    fn versions_compare_like_releases() {
        let v = |s| Version::parse(s).unwrap();
        assert!(v("0.2.0").newer_than(&v("0.1.9")));
        assert!(v("1.0.0").newer_than(&v("0.99.99")));
        assert!(v("0.10.0").newer_than(&v("0.9.0")));
        assert!(v("1.0.0").newer_than(&v("1.0.0-rc.1")));
        assert!(!v("1.0.0").newer_than(&v("1.0.0")));
        assert!(!v("0.1.0").newer_than(&v("0.2.0")));
        // Numbered pre-releases compare as numbers, not text.
        assert!(v("1.0.0-rc.10").newer_than(&v("1.0.0-rc.9")));
        assert!(v("1.0.0-rc.4").newer_than(&v("1.0.0-rc.3")));
        assert!(!v("1.0.0-rc.9").newer_than(&v("1.0.0-rc.10")));
        for bad in ["", "1", "1.2", "1.2.3.4", "a.b.c"] {
            assert!(Version::parse(bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn archives_give_up_their_program() {
        let program = b"#!/bin/sh\necho hello\n".repeat(50);

        let mut header = [0u8; 512];
        header[..5].copy_from_slice(b"buraq");
        header[100..107].copy_from_slice(b"0000755");
        header[124..135].copy_from_slice(format!("{:011o}", program.len()).as_bytes());
        header[156] = b'0';
        header[257..262].copy_from_slice(b"ustar");
        let mut tar = header.to_vec();
        tar.extend_from_slice(&program);
        tar.resize(tar.len().div_ceil(512) * 512 + 1024, 0);
        let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::best());
        gz.write_all(&tar).unwrap();
        assert_eq!(
            unpack("buraq-linux-x86_64.tar.gz", &gz.finish().unwrap()).unwrap(),
            program
        );

        let mut zip = Vec::new();
        let mut archive = rawzip::ZipArchiveWriter::new(&mut zip);
        let (mut entry, config) = archive
            .new_file("buraq.exe")
            .compression_method(rawzip::CompressionMethod::DEFLATE)
            .start()
            .unwrap();
        let encoder = flate2::write::DeflateEncoder::new(&mut entry, flate2::Compression::best());
        let mut writer = config.wrap(encoder);
        writer.write_all(&program).unwrap();
        let (encoder, descriptor) = writer.finish().unwrap();
        encoder.finish().unwrap();
        entry.finish(descriptor).unwrap();
        archive.finish().unwrap();
        assert_eq!(unpack("buraq-windows-x86_64.zip", &zip).unwrap(), program);

        assert!(unpack("buraq-linux-x86_64.tar.gz", b"junk").is_err());
        assert!(unpack("buraq-windows-x86_64.zip", b"junk").is_err());
    }

    #[test]
    fn days_read_like_a_person_wrote_them() {
        assert_eq!(day("2026-11-26T13:23:25Z"), "26 November 2026");
        assert_eq!(day("2027-01-05T00:00:00Z"), "5 January 2027");
        assert_eq!(day("soon"), "soon");
    }
}

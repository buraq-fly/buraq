// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! Checking a release before it is installed: the signature on SHA256SUMS against the key built
//! into the program, the file's SHA-256, and versions. Shared by the command line and the desktop
//! app, so there is one implementation of what a trusted release is.

use crate::{Cancel, Progress, http};
use anyhow::{Context, Result, bail, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::Deserialize;
use sha2::{Digest, Sha256, Sha512};
use std::{
    io::{Read, Write},
    time::Duration,
};

/// What signatures are made for, so one made for something else never counts here.
const NAMESPACE: &str = "buraq-release";

/// Far more than any release file is. The listed size is checked against this before a download
/// starts, since it comes from the unsigned manifest; the signed checksum is checked at the end.
pub const MAX_DOWNLOAD: u64 = 512 * 1024 * 1024;

impl Asset {
    /// The size the manifest gives, once it is one a release file can have.
    pub fn checked_size(&self, limit: u64) -> Result<u64> {
        ensure!(
            self.size > 0 && self.size <= limit,
            "the release lists an impossible size for {}. Nothing was changed",
            self.file
        );
        Ok(self.size)
    }
}

/// One app's latest release, as `/v1/downloads` lists it.
#[derive(Deserialize, Clone, serde::Serialize)]
pub struct Manifest {
    pub version: String,
    pub published: String,
    pub assets: Vec<Asset>,
    #[serde(default)]
    pub notes: Vec<String>,
}
#[derive(Deserialize, Clone, serde::Serialize)]
pub struct Asset {
    pub platform: String,
    pub file: String,
    pub size: u64,
}

/// A release version, ordered by semantic versioning: a release beats its own pre-releases,
/// and numbered pre-releases compare as numbers, so `1.0.0-rc.10` is newer than `1.0.0-rc.9`.
#[derive(PartialEq, Eq, PartialOrd, Ord, Debug)]
pub struct Version(semver::Version);
impl Version {
    pub fn parse(text: &str) -> Option<Self> {
        semver::Version::parse(text).ok().map(Self)
    }
    /// Whether `self` is newer than `other`.
    pub fn newer_than(&self, other: &Self) -> bool {
        self.0 > other.0
    }
}

/// Reads an SSH wire-format string: a 32-bit length, then that many bytes.
fn string<'a>(data: &mut &'a [u8]) -> Result<&'a [u8]> {
    ensure!(data.len() >= 4, "the signature is cut short");
    let len = u32::from_be_bytes(data[..4].try_into()?) as usize;
    let end = len
        .checked_add(4)
        .filter(|end| *end <= data.len())
        .context("the signature is cut short")?;
    let value = &data[4..end];
    *data = &data[end..];
    Ok(value)
}
fn put(out: &mut Vec<u8>, value: &[u8]) {
    out.extend_from_slice(&(value.len() as u32).to_be_bytes());
    out.extend_from_slice(value);
}

/// Checks an `ssh-keygen -Y sign` signature over `message`, made by `key` (base64, as above).
pub fn verify(message: &[u8], armored: &str, key: &str) -> Result<()> {
    let expected = STANDARD
        .decode(key.trim())
        .context("the release key is malformed")?;
    let mut blob = expected.as_slice();
    ensure!(
        string(&mut blob)? == b"ssh-ed25519",
        "the release key is not Ed25519"
    );
    let public = string(&mut blob)?;
    ensure!(
        public.len() == 32 && blob.is_empty(),
        "the release key is malformed"
    );

    let body: String = armored
        .lines()
        .map(str::trim)
        .skip_while(|line| *line != "-----BEGIN SSH SIGNATURE-----")
        .skip(1)
        .take_while(|line| *line != "-----END SSH SIGNATURE-----")
        .collect();
    let raw = STANDARD
        .decode(body)
        .context("the signature is malformed")?;
    let mut data = raw.as_slice();
    ensure!(data.starts_with(b"SSHSIG"), "the signature is malformed");
    data = &data[6..];
    ensure!(
        data.len() >= 4 && data[..4] == 1u32.to_be_bytes(),
        "unknown signature version"
    );
    data = &data[4..];
    ensure!(
        string(&mut data)? == expected.as_slice(),
        "it was signed by a different key"
    );
    let namespace = string(&mut data)?;
    ensure!(
        namespace == NAMESPACE.as_bytes(),
        "the signature is for something else"
    );
    let reserved = string(&mut data)?;
    let algorithm = string(&mut data)?;
    let mut signature = string(&mut data)?;
    ensure!(data.is_empty(), "the signature is malformed");
    ensure!(
        string(&mut signature)? == b"ssh-ed25519",
        "the signature is not Ed25519"
    );
    let signature = string(&mut signature)?;
    ensure!(signature.len() == 64, "the signature is malformed");

    let digest = match algorithm {
        b"sha512" => Sha512::digest(message).to_vec(),
        b"sha256" => Sha256::digest(message).to_vec(),
        _ => bail!("unknown signature hash"),
    };
    let mut signed = b"SSHSIG".to_vec();
    put(&mut signed, namespace);
    put(&mut signed, reserved);
    put(&mut signed, algorithm);
    put(&mut signed, &digest);
    ring::signature::UnparsedPublicKey::new(&ring::signature::ED25519, public)
        .verify(&signed, signature)
        .map_err(|_| anyhow::anyhow!("the signature does not match"))
}

/// The SHA-256 that a signed SHA256SUMS lists for `file`.
pub fn listed(sums: &str, file: &str) -> Option<[u8; 32]> {
    sums.lines().find_map(|line| {
        let (hex, name) = line.split_once("  ")?;
        (name == file && hex.len() == 64).then_some(())?;
        let mut digest = [0u8; 32];
        for (i, byte) in digest.iter_mut().enumerate() {
            *byte = u8::from_str_radix(hex.get(2 * i..2 * i + 2)?, 16).ok()?;
        }
        Some(digest)
    })
}

/// The latest release of `app` (`cli` or `desktop`) at the API `origin`, if one is published.
pub fn latest(origin: &str, app: &str) -> Result<Option<Manifest>> {
    let client = reqwest::blocking::Client::builder()
        .use_preconfigured_tls(crate::tls::config())
        .default_headers(crate::http::identity())
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(15))
        .build()?;
    let reply = http::send(client.get(format!("{origin}/v1/downloads")), true)?;
    let mut all: serde_json::Map<String, serde_json::Value> = http::json(reply)?;
    Ok(match all.remove(app) {
        Some(value) if !value.is_null() => Some(serde_json::from_value(value)?),
        _ => None,
    })
}

/// One file of one release: `app` is `cli` or `desktop`, `origin` the API it came from.
#[derive(Clone, Copy)]
pub struct Wanted<'a> {
    pub origin: &'a str,
    pub app: &'a str,
    pub manifest: &'a Manifest,
    pub asset: &'a Asset,
}

/// Downloads `asset` of `app`'s release into `out` and proves it is Buraq's: SHA256SUMS must carry
/// a good signature from `key`, list this exact file (whose name includes the version, so an
/// older release can't pass as newer), and match the bytes received. On any doubt it fails and
/// `out` must be thrown away.
pub fn download_verified(
    wanted: &Wanted,
    key: &str,
    out: &mut impl Write,
    progress: &dyn Progress,
    cancel: &Cancel,
) -> Result<()> {
    let Wanted {
        origin,
        app,
        manifest,
        asset,
    } = *wanted;
    let size = asset.checked_size(MAX_DOWNLOAD)?;
    let client = reqwest::blocking::Client::builder()
        .use_preconfigured_tls(crate::tls::config())
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(60 * 60))
        .redirect(http::redirect_policy(origin))
        .build()?;
    let root = format!("{origin}/v1/downloads/{app}");
    let small = |path: &str, limit: u64| -> Result<String> {
        let mut text = String::new();
        http::send_unless(cancel, client.get(format!("{root}/{path}")), true)?
            .take(limit)
            .read_to_string(&mut text)
            .with_context(|| format!("the release's {path} is damaged"))?;
        Ok(text)
    };
    let sums = small("SHA256SUMS", 64 * 1024)?;
    let signature = small("SHA256SUMS.sig", 16 * 1024)?;
    verify(sums.as_bytes(), &signature, key)
        .context("this update is not signed by Buraq. Nothing was changed")?;
    let prefix = if app == "cli" {
        "buraq".to_owned()
    } else {
        format!("buraq-{app}")
    };
    ensure!(
        asset.file.starts_with(&format!(
            "{prefix}-{}-{}.",
            manifest.version, asset.platform
        )),
        "the release lists a file for another version. Nothing was changed"
    );
    let expected = listed(&sums, &asset.file)
        .context("the signed release list does not include this file. Nothing was changed")?;

    let mut reply = http::send_unless(
        cancel,
        client.get(format!("{root}/{}", asset.platform)),
        true,
    )?;
    progress.start(size);
    let mut hasher = Sha256::new();
    let mut done = 0u64;
    let mut chunk = vec![0u8; 256 * 1024];
    loop {
        cancel.check()?;
        let n = reply
            .read(&mut chunk)
            .context("the download was interrupted")?;
        if n == 0 {
            break;
        }
        done += n as u64;
        ensure!(done <= size, "the download is larger than its release says");
        hasher.update(&chunk[..n]);
        out.write_all(&chunk[..n])?;
        progress.set(done);
    }
    out.flush()?;
    ensure!(
        done == size && hasher.finalize().as_slice() == expected,
        "the download does not match its signed checksum. Nothing was changed"
    );
    Ok(())
}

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

/// A version as three numbers and an optional pre-release tag, which sorts before the release.
#[derive(PartialEq, Eq, PartialOrd, Ord, Debug)]
pub struct Version(u64, u64, u64, Option<String>);
impl Version {
    pub fn parse(text: &str) -> Option<Self> {
        let (core, pre) = match text.split_once('-') {
            Some((core, pre)) => (core, Some(pre.to_owned())),
            None => (text, None),
        };
        let mut parts = core.split('.').map(|n| n.parse::<u64>().ok());
        let version = Self(parts.next()??, parts.next()??, parts.next()??, pre);
        parts.next().is_none().then_some(version)
    }
    /// Whether `self` is newer than `other`. A release beats its own pre-releases.
    pub fn newer_than(&self, other: &Self) -> bool {
        let core = |v: &Self| (v.0, v.1, v.2);
        match core(self).cmp(&core(other)) {
            std::cmp::Ordering::Equal => match (&self.3, &other.3) {
                (None, Some(_)) => true,
                (Some(a), Some(b)) => a > b,
                _ => false,
            },
            order => order.is_gt(),
        }
    }
}

/// Reads an SSH wire-format string: a 32-bit length, then that many bytes.
fn string<'a>(data: &mut &'a [u8]) -> Result<&'a [u8]> {
    ensure!(data.len() >= 4, "the signature is cut short");
    let len = u32::from_be_bytes(data[..4].try_into()?) as usize;
    ensure!(data.len() >= 4 + len, "the signature is cut short");
    let value = &data[4..4 + len];
    *data = &data[4 + len..];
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
    let client = reqwest::blocking::Client::builder()
        .use_preconfigured_tls(crate::tls::config())
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(60 * 60))
        .build()?;
    let root = format!("{origin}/v1/downloads/{app}");
    let small = |path: &str, limit: u64| -> Result<String> {
        let mut text = String::new();
        http::send(client.get(format!("{root}/{path}")), true)?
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
        "buraq"
    } else {
        "buraq-desktop"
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

    let mut reply = http::send(client.get(format!("{root}/{}", asset.platform)), true)?;
    progress.start(asset.size);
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
        ensure!(
            done <= asset.size,
            "the download is larger than its release says"
        );
        hasher.update(&chunk[..n]);
        out.write_all(&chunk[..n])?;
        progress.set(done);
    }
    out.flush()?;
    ensure!(
        done == asset.size && hasher.finalize().as_slice() == expected,
        "the download does not match its signed checksum. Nothing was changed"
    );
    Ok(())
}

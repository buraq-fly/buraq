// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! `buraq update`, and the quiet note when a new version is out. A new program replaces this one
//! only after its signature, its SHA-256 and a trial run all check out.

use crate::{
    http::{self, hinted},
    release::{self, Downloads, Manifest, Version},
    state::{StateDir, now},
    ui,
};
use anyhow::{Context, Result, bail, ensure};
use reqwest::{blocking::Client, redirect::Policy};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    env, fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    process::Command,
    thread::{self, JoinHandle},
    time::Duration,
};

const CURRENT: &str = env!("CARGO_PKG_VERSION");
/// How often the background check asks, at most.
const DAILY: u64 = 24 * 60 * 60;
/// Set to anything to stop the background check.
pub const QUIET: &str = "BURAQ_NO_UPDATE_CHECK";

/// Follows the API's short redirect to storage, over HTTPS only (or a local development host).
fn client(timeout: Duration) -> Result<Client> {
    Ok(Client::builder()
        .use_preconfigured_tls(buraq_client::tls::config())
        .connect_timeout(Duration::from_secs(10))
        .timeout(timeout)
        .redirect(Policy::custom(|attempt| {
            let local = attempt
                .url()
                .host_str()
                .is_some_and(|h| h == "localhost" || h.ends_with(".localhost"));
            if attempt.previous().len() > 3 {
                attempt.error("too many redirects")
            } else if attempt.url().scheme() == "https" || local {
                attempt.follow()
            } else {
                attempt.stop()
            }
        }))
        .build()?)
}

fn latest(client: &Client, origin: &str) -> Result<Option<Manifest>> {
    let reply = http::send(client.get(format!("{origin}/v1/downloads")), true)?;
    Ok(http::json::<Downloads>(reply)?.cli)
}

/// Reads a whole download, showing progress against the size the manifest gave.
fn fetch(
    client: &Client,
    url: &str,
    limit: u64,
    progress: Option<&ui::Progress>,
) -> Result<Vec<u8>> {
    let mut reply = http::send(client.get(url), true)?;
    let mut out = Vec::new();
    let mut chunk = [0u8; 64 * 1024];
    loop {
        let n = reply
            .read(&mut chunk)
            .context("the download was interrupted")?;
        if n == 0 {
            return Ok(out);
        }
        out.extend_from_slice(&chunk[..n]);
        ensure!(
            out.len() as u64 <= limit,
            "the download is larger than expected"
        );
        if let Some(progress) = progress {
            progress.set(out.len() as u64);
        }
    }
}

/// The program on disk, with links followed, so the real file is the one replaced.
fn installed() -> Result<PathBuf> {
    let exe = env::current_exe().context("cannot find this program")?;
    Ok(fs::canonicalize(&exe).unwrap_or(exe))
}

/// A file beside the program to write the new one into. Made first, so a folder we cannot write
/// to is found before anything is downloaded.
fn staging(exe: &Path) -> Result<tempfile::NamedTempFile> {
    let dir = exe.parent().context("cannot find this program's folder")?;
    tempfile::Builder::new()
        .prefix(".buraq-update-")
        .suffix(if cfg!(windows) { ".exe" } else { "" })
        .tempfile_in(dir)
        .map_err(|_| {
            hinted(
                format!("you cannot change files in {}", dir.display()),
                if cfg!(windows) {
                    "Run the installer again from the download page, or update from a terminal opened as administrator.".to_owned()
                } else {
                    format!("Run the installer again from the download page, or: sudo {} update", exe.display())
                },
            )
        })
}

/// Puts the new program in place of this one. Unix renames over it, which a running program
/// allows. Windows does not, so the running file is moved aside first and removed next time.
fn replace(new: tempfile::TempPath, exe: &Path) -> Result<()> {
    #[cfg(windows)]
    {
        let aside = set_aside(exe);
        let _ = fs::remove_file(&aside);
        fs::rename(exe, &aside).context("cannot move the running program aside")?;
        if let Err(error) = new.persist(exe) {
            let _ = fs::rename(&aside, exe);
            return Err(error.error.into());
        }
        let _ = fs::remove_file(&aside);
    }
    #[cfg(not(windows))]
    new.persist(exe).map_err(|e| e.error)?;
    Ok(())
}
#[cfg(windows)]
fn set_aside(exe: &Path) -> PathBuf {
    exe.with_extension("old.exe")
}
/// Removes the copy a Windows update left behind, once it is no longer running.
pub fn tidy() {
    #[cfg(windows)]
    if let Ok(exe) = installed() {
        let _ = fs::remove_file(set_aside(&exe));
    }
}

#[derive(Serialize, Deserialize, Default)]
struct Checked {
    at: u64,
    latest: Option<String>,
}
fn checked_file(state: &StateDir) -> PathBuf {
    state.0.join("update-check")
}
fn remember(state: &StateDir, latest: Option<&str>) {
    let record = Checked {
        at: now(),
        latest: latest.map(str::to_owned),
    };
    if let Ok(json) = serde_json::to_vec(&record) {
        let _ = fs::write(checked_file(state), json);
    }
}

pub struct Args {
    pub check: bool,
    pub yes: bool,
}

pub fn run(server: &str, args: &Args) -> Result<()> {
    let Some(key) = release::KEY else {
        return Err(hinted(
            "this copy of Buraq cannot update itself",
            "It was built without Buraq's release key. Install a release from the download page.",
        ));
    };
    let Some(platform) = release::PLATFORM else {
        bail!("there are no Buraq releases for this kind of computer yet");
    };
    let origin = http::origin(server)?;
    let client = client(Duration::from_secs(600))?;
    let state = StateDir::open().ok();

    let looking = ui::Progress::spinner("Looking for a new version…");
    let manifest = latest(&client, &origin)?;
    drop(looking);
    let current = Version::parse(CURRENT).context("this build has no proper version")?;
    let newer = manifest
        .as_ref()
        .filter(|m| Version::parse(&m.version).is_some_and(|v| v.newer_than(&current)));
    if let Some(state) = &state {
        remember(state, manifest.as_ref().map(|m| m.version.as_str()));
    }
    let Some(manifest) = newer else {
        ui::done(format!("Buraq {CURRENT} is the latest."));
        return Ok(());
    };
    let version = ui::plain(&manifest.version);
    let asset = manifest.assets.iter().find(|a| a.platform == platform);

    ui::title(format!("Buraq {} is out", ui::amber(&version)));
    ui::row("you have", CURRENT);
    ui::row("released", release::day(&manifest.published));
    if let Some(asset) = asset {
        ui::row("download", ui::size(asset.size));
    }
    if !manifest.notes.is_empty() {
        ui::blank();
        ui::line(ui::strong("What's new"));
        for note in &manifest.notes {
            ui::note(ui::plain(note));
        }
    }
    ui::blank();
    if args.check {
        println!("{version}");
        ui::note(format!("Run {} to get it.", ui::strong("buraq update")));
        return Ok(());
    }
    let Some(asset) = asset else {
        bail!("this release has no build for {platform} yet. Try again later")
    };

    let exe = installed()?;
    let mut new = staging(&exe)?;
    if !args.yes && ui::can_ask() && !ui::confirm_yes("Update now?")? {
        ui::note("Nothing was changed.");
        return Ok(());
    }

    let root = format!("{origin}/v1/downloads/cli");
    let checking = ui::Progress::spinner("Checking Buraq's signature…");
    let sums = String::from_utf8(fetch(
        &client,
        &format!("{root}/SHA256SUMS"),
        64 * 1024,
        None,
    )?)
    .context("the release list is damaged")?;
    let signature = String::from_utf8(fetch(
        &client,
        &format!("{root}/SHA256SUMS.sig"),
        16 * 1024,
        None,
    )?)
    .context("the release signature is damaged")?;
    drop(checking);
    release::verify(sums.as_bytes(), &signature, key).map_err(|error| {
        hinted(
            format!("this update is not signed by Buraq: {error}"),
            "Nothing was changed. Try again later, or install from the download page.",
        )
    })?;
    // The signed list names files with their version, so an older release can't pass as new.
    let expected = asset
        .file
        .starts_with(&format!("buraq-{}-{platform}.", manifest.version));
    let digest = release::listed(&sums, &asset.file)
        .filter(|_| expected)
        .ok_or_else(|| {
            hinted(
                format!(
                    "the signed release list does not include {}",
                    ui::plain(&asset.file)
                ),
                "Nothing was changed. The release may still be going up; try again in a minute.",
            )
        })?;

    let progress = ui::Progress::bytes("Downloading", asset.size);
    let archive = fetch(
        &client,
        &format!("{root}/{platform}"),
        asset.size + 1024,
        Some(&progress),
    )?;
    drop(progress);
    ensure!(
        Sha256::digest(&archive).as_slice() == digest,
        "the download does not match its signed checksum. Nothing was changed"
    );
    ui::done("Signed by Buraq, and it matches its checksum");

    let program = release::unpack(&asset.file, &archive)?;
    new.write_all(&program)?;
    new.as_file().sync_all()?;
    // Closed before it runs: Linux won't start a file that is open for writing.
    let new = new.into_temp_path();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&new, fs::Permissions::from_mode(0o755))?;
    }
    // Run it once before trusting it with the real name.
    let said = Command::new(&new)
        .arg("--version")
        .env(QUIET, "1")
        .output()
        .ok()
        .filter(|out| out.status.success())
        .map(|out| String::from_utf8_lossy(&out.stdout).trim().to_owned());
    ensure!(
        said.as_deref() == Some(format!("buraq {}", manifest.version).as_str()),
        "the new version did not start on this computer. Nothing was changed"
    );
    replace(new, &exe)?;
    if let Some(state) = &state {
        remember(state, Some(&manifest.version));
    }
    ui::done(format!(
        "Updated to {} in {}",
        ui::amber(&version),
        exe.display()
    ));
    Ok(())
}

/// Starts a check in the background at most once a day, so a later note can say a new version
/// is out. It never delays a command: whatever has not finished when the command ends is dropped.
pub fn background(server: String) -> Option<JoinHandle<()>> {
    if release::KEY.is_none() || env::var_os(QUIET).is_some() || !ui::interactive() {
        return None;
    }
    let state = StateDir::open().ok()?;
    let last: Checked = fs::read(checked_file(&state))
        .ok()
        .and_then(|raw| serde_json::from_slice(&raw).ok())
        .unwrap_or_default();
    if now().saturating_sub(last.at) < DAILY {
        return None;
    }
    // Claim today's check before asking, so parallel commands don't all ask.
    remember(&state, last.latest.as_deref());
    Some(thread::spawn(move || {
        let found = http::origin(&server)
            .and_then(|origin| latest(&client(Duration::from_secs(5))?, &origin));
        if let Ok(manifest) = found {
            remember(&state, manifest.as_ref().map(|m| m.version.as_str()));
        }
    }))
}

/// One line on stderr when a newer version is known.
pub fn remind(check: Option<JoinHandle<()>>) {
    if let Some(check) = check
        && check.is_finished()
    {
        let _ = check.join();
    }
    if release::KEY.is_none() || env::var_os(QUIET).is_some() || !ui::interactive() {
        return;
    }
    let Ok(state) = StateDir::open() else { return };
    let Some(latest) = fs::read(checked_file(&state))
        .ok()
        .and_then(|raw| serde_json::from_slice::<Checked>(&raw).ok())
        .and_then(|c| c.latest)
    else {
        return;
    };
    let (Some(new), Some(current)) = (Version::parse(&latest), Version::parse(CURRENT)) else {
        return;
    };
    if new.newer_than(&current) {
        ui::blank();
        ui::note(format!(
            "Buraq {} is out. Run {} to get it.",
            ui::amber(ui::plain(&latest)),
            ui::strong("buraq update")
        ));
    }
}

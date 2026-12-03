// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! Updating the app itself. A newer release is offered in the window; installing it downloads the
//! file for this system, proves it is Buraq's (the signature on SHA256SUMS against the key built
//! into this program, then the file's SHA-256, through buraq_client::release), installs it the
//! way this system expects, and starts the new version. Never while a transfer runs.

use crate::state::{App, Reply};
use buraq_client::{
    Cancel, Progress,
    release::{self, Version, Wanted},
};
use serde::Serialize;
use std::{
    path::Path,
    process::Command,
    sync::Mutex,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Manager};

/// The release key, given at build time. Builds without one never update themselves.
const KEY: Option<&str> = option_env!("BURAQ_RELEASE_KEY");
const CURRENT: &str = env!("CARGO_PKG_VERSION");
const CHECK_INTERVAL: Duration = Duration::from_secs(5 * 60);
const RETRY_INTERVAL: Duration = Duration::from_secs(60);

#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
pub struct Available {
    version: String,
    notes: Vec<String>,
}

/// Shared by the background checker and the window. Network work runs off the UI thread.
#[derive(Default)]
pub struct UpdateCheck(Mutex<Option<Checked>>);

struct Checked {
    next_check: Instant,
    available: Option<Available>,
}

impl UpdateCheck {
    fn check_at(
        &self,
        now: Instant,
        find: impl FnOnce() -> anyhow::Result<Option<Available>>,
    ) -> Option<Available> {
        let mut checked = self.0.lock().expect("update check");
        if let Some(previous) = &*checked
            && now < previous.next_check
        {
            return previous.available.clone();
        }
        let (available, delay) = match find() {
            Ok(available) => (available, CHECK_INTERVAL),
            Err(_) => (
                checked
                    .as_ref()
                    .and_then(|previous| previous.available.clone()),
                RETRY_INTERVAL,
            ),
        };
        *checked = Some(Checked {
            next_check: now + delay,
            available: available.clone(),
        });
        available
    }
}

/// How this copy was installed, which decides the file an update needs.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Windows,
    Mac,
    AppImage,
    Deb,
    Rpm,
}

impl Kind {
    fn here() -> Option<Self> {
        if cfg!(target_os = "macos") {
            Some(Self::Mac)
        } else if cfg!(windows) {
            Some(Self::Windows)
        } else if std::env::var_os("APPIMAGE").is_some() {
            Some(Self::AppImage)
        } else if std::path::Path::new("/var/lib/dpkg/info/buraq.list").exists() {
            Some(Self::Deb)
        } else if Command::new("rpm")
            .args(["-q", "buraq"])
            .output()
            .is_ok_and(|o| o.status.success())
        {
            Some(Self::Rpm)
        } else {
            None
        }
    }

    /// The release's name for this system's file, for the processor this copy was built for.
    fn platform(self) -> &'static str {
        let arm = cfg!(target_arch = "aarch64");
        match (self, arm) {
            (Self::Mac, _) => "macos-universal",
            (Self::Windows, false) => "windows-x86_64",
            (Self::Windows, true) => "windows-aarch64",
            (Self::AppImage, false) => "linux-x86_64-appimage",
            (Self::AppImage, true) => "linux-aarch64-appimage",
            (Self::Deb, false) => "linux-x86_64-deb",
            (Self::Deb, true) => "linux-aarch64-deb",
            (Self::Rpm, false) => "linux-x86_64-rpm",
            (Self::Rpm, true) => "linux-aarch64-rpm",
        }
    }

    /// A fixed local name for the downloaded file.
    fn installer(self) -> &'static str {
        match self {
            Self::Windows => "buraq-update.exe",
            Self::Mac => "buraq-update.dmg",
            Self::AppImage => "buraq-update.AppImage",
            Self::Deb => "buraq-update.deb",
            Self::Rpm => "buraq-update.rpm",
        }
    }
}

fn newer(app: &AppHandle) -> anyhow::Result<Option<release::Manifest>> {
    if KEY.is_none() {
        return Ok(None);
    }
    let Some(platform) = Kind::here().map(Kind::platform) else {
        return Ok(None);
    };
    let origin = app.state::<App>().server.clone();
    let Some(latest) = release::latest(&origin, "desktop")? else {
        return Ok(None);
    };
    let (Some(new), Some(now)) = (Version::parse(&latest.version), Version::parse(CURRENT)) else {
        return Ok(None);
    };
    Ok(
        (new.newer_than(&now) && latest.assets.iter().any(|asset| asset.platform == platform))
            .then_some(latest),
    )
}

fn check(app: &AppHandle) -> Option<Available> {
    app.state::<UpdateCheck>().check_at(Instant::now(), || {
        Ok(newer(app)?.map(|latest| Available {
            version: latest.version,
            notes: latest.notes,
        }))
    })
}

/// Check while the process is alive, including when only the tray is showing.
pub fn watch(app: &AppHandle) {
    if KEY.is_none() {
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        let mut previous = None;
        loop {
            let available = check(&app);
            if available != previous {
                let _ = app.emit("update", &available);
                previous = available;
            }
            std::thread::sleep(RETRY_INTERVAL);
        }
    });
}

#[tauri::command]
pub async fn check_update(app: AppHandle) -> Reply<Option<Available>> {
    tauri::async_runtime::spawn_blocking(move || check(&app))
        .await
        .map_err(|error| format!("{error}").into())
}

/// Reports the download's progress to the window.
struct Shown(AppHandle, std::sync::Mutex<u64>);
impl Progress for Shown {
    fn start(&self, total: u64) {
        *self.1.lock().expect("total") = total;
    }
    fn set(&self, done: u64) {
        let total = *self.1.lock().expect("total");
        let _ = self.0.emit("update-progress", (done, total));
    }
}

#[tauri::command]
pub async fn install_update(app: AppHandle) -> Reply<()> {
    tauri::async_runtime::spawn_blocking(move || -> Reply<()> {
        if app.state::<App>().busy() {
            return Err("Buraq updates once your transfers finish.".to_owned().into());
        }
        let (Some(key), Some(kind)) = (KEY, Kind::here()) else {
            return Err("This copy of Buraq cannot update itself. Install the new version from the download page.".to_owned().into());
        };
        let latest = newer(&app)?.ok_or_else(|| "Buraq is already up to date.".to_owned())?;
        let asset = latest
            .assets
            .iter()
            .find(|asset| asset.platform == kind.platform())
            .ok_or_else(|| "This release has no download for this system yet.".to_owned())?;
        let dir = app
            .path()
            .app_cache_dir()
            .map_err(|error| format!("{error}"))?
            .join("update");
        std::fs::create_dir_all(&dir).map_err(anyhow::Error::from)?;
        let mut builder = tempfile::Builder::new();
        builder.prefix("release-");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            builder.permissions(std::fs::Permissions::from_mode(0o700));
        }
        let staging = builder.tempdir_in(dir).map_err(anyhow::Error::from)?;
        #[cfg(windows)]
        buraq_client::win::make_private(staging.path(), true).map_err(anyhow::Error::from)?;
        // The manifest is still untrusted here. Only a fixed local name can reach the filesystem.
        let file = staging.path().join(kind.installer());
        let mut out = std::fs::File::create_new(&file).map_err(anyhow::Error::from)?;
        let origin = app.state::<App>().server.clone();
        let wanted = Wanted {
            origin: &origin,
            app: "desktop",
            manifest: &latest,
            asset,
        };
        let shown = Shown(app.clone(), std::sync::Mutex::new(0));
        release::download_verified(&wanted, key, &mut out, &shown, &Cancel::new())?;
        out.sync_all().map_err(anyhow::Error::from)?;
        drop(out);
        install(&file, kind)?;
        if matches!(kind, Kind::Windows | Kind::Mac) {
            // The installer helper uses the verified file after this process exits.
            let _ = staging.keep();
        }
        app.exit(0);
        Ok(())
    })
    .await
    .map_err(|error| format!("{error}"))?
}

/// Installs the checked file, then starts the new version once this one has quit. The new one
/// must not start earlier: a second Buraq would hand over to this one and stop.
fn install(file: &Path, kind: Kind) -> anyhow::Result<()> {
    let pid = std::process::id().to_string();
    let exe = std::env::current_exe()?;
    match kind {
        Kind::Windows => {
            // The installer runs silently for this user once Buraq has quit, then starts it.
            // Paths reach the script only as environment variables: PowerShell has more quote
            // marks than ' (such as the curly ones in a name like O’Connor), so no path is ever
            // written into the script itself.
            const SCRIPT: &str = "Wait-Process -Id ([int]$env:BURAQ_PID) -ErrorAction SilentlyContinue; try { $update = Start-Process -Wait -PassThru -FilePath $env:BURAQ_INSTALLER -ArgumentList '/S'; if ($update.ExitCode -eq 0) { Start-Process -FilePath $env:BURAQ_APP } } finally { Remove-Item -LiteralPath $env:BURAQ_STAGE -Recurse -Force }";
            Command::new("powershell")
                .env("BURAQ_PID", &pid)
                .env("BURAQ_INSTALLER", file)
                .env("BURAQ_APP", &exe)
                .env(
                    "BURAQ_STAGE",
                    file.parent().expect("staged installer has a parent"),
                )
                .args(["-NoProfile", "-WindowStyle", "Hidden", "-Command", SCRIPT])
                .spawn()?;
        }
        Kind::Mac => {
            // .../Buraq.app/Contents/MacOS/buraq-desktop: replace the whole Buraq.app.
            let bundle = exe
                .ancestors()
                .nth(3)
                .filter(|path| path.extension().is_some_and(|ext| ext == "app"))
                .ok_or_else(|| anyhow::anyhow!("Buraq is not running from its app bundle"))?
                .to_owned();
            let script = format!(
                r#"set -e
mount=
work=
cleanup() {{
  if [ -n "$mount" ]; then
    hdiutil detach -quiet "$mount" 2>/dev/null || true
    rmdir "$mount" 2>/dev/null || true
  fi
  if [ -n "$work" ]; then
    if [ -e "$work/previous" ] && [ ! -e "$2" ]; then
      mv "$work/previous" "$2" || true
    fi
    if [ ! -e "$work/previous" ]; then rm -rf "$work"; fi
  fi
  rm -f "$1"
  rmdir "$3"
}}
trap 'cleanup "$@"' EXIT
mount=$(mktemp -d)
work=$(mktemp -d "$(dirname "$2")/.buraq-update.XXXXXXXX")
hdiutil attach -nobrowse -readonly -quiet -mountpoint "$mount" "$1"
new=$(find "$mount" -maxdepth 1 -name '*.app' | head -n1)
ditto "$new" "$work/new.app"
hdiutil detach -quiet "$mount"
while kill -0 {pid} 2>/dev/null; do sleep 0.2; done
mv "$2" "$work/previous"
mv "$work/new.app" "$2"
rm -rf "$work/previous"
open "$2""#
            );
            Command::new("/bin/sh")
                .args(["-c", &script, "sh"])
                .arg(file)
                .arg(&bundle)
                .arg(file.parent().expect("staged installer has a parent"))
                .spawn()?;
        }
        Kind::AppImage => replace_appimage(file, &pid)?,
        Kind::Deb | Kind::Rpm => {
            // .deb or .rpm: the system's password prompt, then the package manager.
            let file = file.display().to_string();
            let manager: Vec<&str> = if kind == Kind::Deb {
                vec!["apt-get", "install", "-y", &file]
            } else if Command::new("dnf").arg("--version").output().is_ok() {
                vec!["dnf", "install", "-y", &file]
            } else {
                vec!["zypper", "--non-interactive", "install", &file]
            };
            let status = Command::new("pkexec").args(&manager).status()?;
            anyhow::ensure!(
                status.success(),
                "the update was not installed. Nothing was changed"
            );
            relaunch(&pid, &exe)?;
        }
    }
    Ok(())
}

/// An AppImage is one file: put the new one in its place, then start it.
#[cfg(unix)]
fn replace_appimage(file: &Path, pid: &str) -> anyhow::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let image = std::path::PathBuf::from(
        std::env::var_os("APPIMAGE")
            .ok_or_else(|| anyhow::anyhow!("not running as an AppImage"))?,
    );
    let parent = image
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let mut next = tempfile::NamedTempFile::new_in(parent)?;
    std::io::copy(&mut std::fs::File::open(file)?, &mut next)?;
    next.as_file()
        .set_permissions(std::fs::Permissions::from_mode(0o755))?;
    next.as_file().sync_all()?;
    next.persist(&image)?;
    relaunch(pid, &image)
}
#[cfg(not(unix))]
fn replace_appimage(_: &Path, _: &str) -> anyhow::Result<()> {
    anyhow::bail!("AppImages run only on Linux")
}

#[cfg(unix)]
fn relaunch(pid: &str, program: &std::path::Path) -> anyhow::Result<()> {
    Command::new("/bin/sh")
        .args([
            "-c",
            &format!("while kill -0 {pid} 2>/dev/null; do sleep 0.2; done; exec \"$1\""),
            "sh",
        ])
        .arg(program)
        .spawn()?;
    Ok(())
}
#[cfg(not(unix))]
fn relaunch(_: &str, _: &std::path::Path) -> anyhow::Result<()> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_updates_while_running_and_keeps_them_through_outages() {
        let check = UpdateCheck::default();
        let start = Instant::now();
        let update = Available {
            version: "0.2.0".into(),
            notes: vec![],
        };
        assert_eq!(check.check_at(start, || Ok(None)), None);
        assert_eq!(
            check.check_at(start + RETRY_INTERVAL, || panic!("still cached")),
            None
        );

        let next = start + CHECK_INTERVAL;
        assert_eq!(
            check.check_at(next, || Ok(Some(update.clone()))),
            Some(update.clone())
        );
        assert_eq!(
            check.check_at(next + RETRY_INTERVAL, || panic!(
                "window uses cached update"
            )),
            Some(update.clone())
        );

        let failed = next + CHECK_INTERVAL;
        assert_eq!(
            check.check_at(failed, || anyhow::bail!("offline")),
            Some(update)
        );
        assert_eq!(check.check_at(failed + RETRY_INTERVAL, || Ok(None)), None);
    }
}

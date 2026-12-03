// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! Linux has no single context menu, so Buraq adds "Send with Buraq" to each file manager in
//! the way that manager expects: GNOME Files, Nemo, Dolphin and Thunar.
//!
//! Every entry calls one small script rather than the program directly. If Buraq is
//! uninstalled, that script removes the entries it can on first use instead of failing,
//! because a package manager cannot reach files in a person's home folder.

use super::{Status, program};
use anyhow::{Context, Result};
use std::{
    env, fs,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
};

const LABEL: &str = "Send with Buraq";
const TIP: &str = "Send with a private, end-to-end encrypted link";
/// Marks Buraq's own action in Thunar's shared settings file.
const THUNAR_ID: &str = "buraq-send-with-buraq";

fn home() -> Result<PathBuf> {
    env::var_os("HOME")
        .map(PathBuf::from)
        .context("HOME is not set")
}
fn data_home() -> Result<PathBuf> {
    Ok(env::var_os("XDG_DATA_HOME")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .unwrap_or(home()?.join(".local/share")))
}
fn config_home() -> Result<PathBuf> {
    Ok(env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .unwrap_or(home()?.join(".config")))
}

/// Every file Buraq may add, so removal never misses one.
struct Places {
    helper: PathBuf,
    nautilus_script: PathBuf,
    nautilus_extension: PathBuf,
    nemo: PathBuf,
    dolphin: PathBuf,
    thunar: PathBuf,
    launcher: PathBuf,
    icon: PathBuf,
}
fn places() -> Result<Places> {
    let data = data_home()?;
    Ok(Places {
        helper: data.join("buraq/send-with-buraq"),
        nautilus_script: data.join("nautilus/scripts").join(LABEL),
        nautilus_extension: data.join("nautilus-python/extensions/buraq.py"),
        nemo: data.join("nemo/actions/buraq-send.nemo_action"),
        dolphin: data.join("kio/servicemenus/buraq-send.desktop"),
        thunar: config_home()?.join("Thunar/uca.xml"),
        launcher: data.join("applications/buraq-desktop.desktop"),
        icon: data.join("icons/hicolor/128x128/apps/buraq-desktop.png"),
    })
}

/// A program on PATH, or a known install location for it.
fn installed(name: &str) -> bool {
    env::var_os("PATH").is_some_and(|path| {
        env::split_paths(&path).any(|dir| {
            fs::metadata(dir.join(name))
                .is_ok_and(|meta| meta.is_file() && meta.permissions().mode() & 0o111 != 0)
        })
    })
}

/// GNOME Files shows a top-level menu item only through its Python extension support.
fn nautilus_python() -> bool {
    [
        "/usr/lib/x86_64-linux-gnu/nautilus/extensions-4/libnautilus-python.so",
        "/usr/lib/aarch64-linux-gnu/nautilus/extensions-4/libnautilus-python.so",
        "/usr/lib64/nautilus/extensions-4/libnautilus-python.so",
        "/usr/lib/nautilus/extensions-4/libnautilus-python.so",
        "/usr/lib/x86_64-linux-gnu/nautilus/extensions-3.0/libnautilus-python.so",
        "/usr/lib64/nautilus/extensions-3.0/libnautilus-python.so",
        "/usr/lib/nautilus/extensions-3.0/libnautilus-python.so",
    ]
    .iter()
    .any(|path| Path::new(path).exists())
}

/// Shell single quotes: safe for any path.
fn sh_quote(text: &str) -> String {
    format!("'{}'", text.replace('\'', r"'\''"))
}
/// Quoting for an Exec line in a desktop entry.
fn exec_quote(text: &str) -> String {
    let mut out = String::from("\"");
    for ch in text.chars() {
        if matches!(ch, '"' | '`' | '$' | '\\') {
            out.push('\\');
        }
        out.push(ch);
    }
    out.push('"');
    // A literal percent sign must be doubled in an Exec line.
    out.replace('%', "%%")
}
/// A Python string literal. Source files are UTF-8, so only quotes and backslashes need care.
fn py_quote(text: &str) -> String {
    format!("\"{}\"", text.replace('\\', "\\\\").replace('"', "\\\""))
}
fn xml_escape(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

/// Writes a file only when its contents differ, so a launch changes nothing that is right.
fn write(path: &Path, contents: &str, executable: bool) -> Result<()> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).with_context(|| format!("cannot create {}", dir.display()))?;
    }
    if fs::read_to_string(path).ok().as_deref() != Some(contents) {
        let tmp = path.with_extension("buraq-tmp");
        fs::write(&tmp, contents)?;
        fs::rename(&tmp, path)?;
    }
    let mode = if executable { 0o755 } else { 0o644 };
    fs::set_permissions(path, fs::Permissions::from_mode(mode))?;
    Ok(())
}

pub fn install() -> Result<()> {
    let places = places()?;
    let program = program()?.to_string_lossy().into_owned();
    let helper = places.helper.to_string_lossy().into_owned();
    let mut cleanup: Vec<String> = Vec::new();

    if installed("nautilus") {
        if nautilus_python() {
            write(
                &places.nautilus_extension,
                &nautilus_extension(&helper),
                false,
            )?;
            let _ = fs::remove_file(&places.nautilus_script);
        } else {
            write(
                &places.nautilus_script,
                &format!(
                    "#!/bin/sh\n# Added by Buraq.\nexec {} \"$@\"\n",
                    sh_quote(&helper)
                ),
                true,
            )?;
            let _ = fs::remove_file(&places.nautilus_extension);
        }
        cleanup.extend([
            places.nautilus_script.to_string_lossy().into_owned(),
            places.nautilus_extension.to_string_lossy().into_owned(),
        ]);
    }
    if installed("nemo") {
        write(
            &places.nemo,
            &format!(
                "[Nemo Action]\nName={LABEL}\nComment={TIP}\nExec={} %F\nIcon-Name=buraq-desktop\nSelection=notnone\nExtensions=any;\nQuote=double\n",
                exec_quote(&helper)
            ),
            false,
        )?;
        cleanup.push(places.nemo.to_string_lossy().into_owned());
    }
    if installed("dolphin") {
        write(
            &places.dolphin,
            &format!(
                "[Desktop Entry]\nType=Service\nMimeType=all/all;\nX-KDE-ServiceTypes=KonqPopupMenu/Plugin\nActions=send;\n\n[Desktop Action send]\nName={LABEL}\nIcon=buraq-desktop\nExec={} %F\n",
                exec_quote(&helper)
            ),
            // KDE only trusts service menus that are executable.
            true,
        )?;
        cleanup.push(places.dolphin.to_string_lossy().into_owned());
    }
    if installed("thunar") {
        thunar_add(&places.thunar, &helper)?;
    }
    // An AppImage has no package to add it to the app menu, so it adds itself.
    if env::var_os("APPIMAGE").is_some() {
        if let Some(dir) = places.icon.parent() {
            fs::create_dir_all(dir)?;
        }
        if fs::read(&places.icon).ok().as_deref() != Some(ICON) {
            fs::write(&places.icon, ICON)?;
        }
        write(&places.launcher, &launcher(&program), false)?;
        // So the system knows the launcher opens buraq:// links.
        if let Some(dir) = places.launcher.parent() {
            let _ = std::process::Command::new("update-desktop-database")
                .arg(dir)
                .output();
        }
        cleanup.push(places.launcher.to_string_lossy().into_owned());
    }
    cleanup.push(helper.clone());
    write(&places.helper, &helper_script(&program, &cleanup), true)?;
    Ok(())
}

pub fn remove() -> Result<()> {
    let places = places()?;
    for path in [
        &places.nautilus_script,
        &places.nautilus_extension,
        &places.nemo,
        &places.dolphin,
        &places.launcher,
        &places.helper,
    ] {
        match fs::remove_file(path) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => {
                return Err(error).with_context(|| format!("cannot remove {}", path.display()));
            }
        }
    }
    thunar_remove(&places.thunar)?;
    Ok(())
}

/// What Files needs for a top-level menu item, and how this system installs it.
fn extension_package() -> Option<(&'static str, Vec<&'static str>)> {
    if !installed("nautilus") || nautilus_python() || !installed("pkexec") {
        return None;
    }
    let (program, args, package): (&str, &[&str], &str) = if installed("apt-get") {
        ("apt-get", &["install", "-y"], "python3-nautilus")
    } else if installed("dnf") {
        ("dnf", &["install", "-y"], "nautilus-python")
    } else if installed("zypper") {
        (
            "zypper",
            &["--non-interactive", "install"],
            "python3-nautilus",
        )
    } else if installed("pacman") {
        (
            "pacman",
            &["-S", "--noconfirm", "--needed"],
            "python-nautilus",
        )
    } else {
        return None;
    };
    let mut command = vec![program];
    command.extend_from_slice(args);
    command.push(package);
    Some((package, command))
}

/// Whether installing Files' extension support would put the item at the top of its menu.
pub fn can_add_extension() -> bool {
    extension_package().is_some()
}

/// Installs Files' extension support through the system's administrator prompt (polkit), then
/// switches Buraq's entry from the Scripts submenu to the top level. Returns whether it worked;
/// false when the person cancelled the prompt.
pub fn add_extension() -> Result<bool> {
    let Some((package, command)) = extension_package() else {
        return Ok(nautilus_python());
    };
    let status = std::process::Command::new("pkexec")
        .args(&command)
        .stdin(std::process::Stdio::null())
        .status()
        .with_context(|| format!("could not start the installer for {package}"))?;
    // pkexec answers 126 when the person dismisses the password prompt.
    if status.code() == Some(126) || status.code() == Some(127) {
        return Ok(false);
    }
    anyhow::ensure!(status.success(), "the system could not install {package}");
    install()?;
    Ok(nautilus_python())
}

pub fn status(enabled: bool) -> Status {
    let mut places = Vec::new();
    let mut note = None;
    if installed("nautilus") {
        if nautilus_python() {
            places.push("Files".to_owned());
            note = Some("Files shows it after it next starts.".to_owned());
        } else {
            places.push("Files, under Scripts".to_owned());
            note = Some(if can_add_extension() {
                "Add it to the top of the menu in Files with the button below. Your system asks for your password once.".to_owned()
            } else {
                "For Send with Buraq at the top of the menu in Files, install python3-nautilus (nautilus-python on some systems).".to_owned()
            });
        }
    }
    for (program, name) in [
        ("nemo", "Nemo"),
        ("dolphin", "Dolphin"),
        ("thunar", "Thunar"),
    ] {
        if installed(program) {
            places.push(name.to_owned());
        }
    }
    if places.is_empty() {
        note = Some(
            "No supported file manager was found. Use Open With, or drop files on the window."
                .to_owned(),
        );
    }
    Status {
        switchable: true,
        enabled,
        places,
        note,
        upgrade: can_add_extension(),
    }
}

/// The script every menu entry runs.
fn helper_script(program: &str, cleanup: &[String]) -> String {
    let files = cleanup
        .iter()
        .map(|path| sh_quote(path))
        .collect::<Vec<_>>()
        .join(" ");
    format!(
        r#"#!/bin/sh
# Added by Buraq for "{LABEL}". Turn it off in Buraq's settings to remove it.
app={app}
if [ -x "$app" ]; then
  exec "$app" --send "$@"
fi
# Buraq was removed, so remove what it added here too.
rm -f -- {files}
command -v notify-send >/dev/null 2>&1 && notify-send "Buraq is no longer installed" "Its menu entries have been removed."
exit 1
"#,
        app = sh_quote(program),
    )
}

fn nautilus_extension(helper: &str) -> String {
    let helper = py_quote(helper);
    format!(
        r#"# Added by Buraq: "{LABEL}" in the menu of Files. Turn it off in Buraq's settings.
import subprocess
from gi.repository import GObject, Nautilus

HELPER = {helper}


class BuraqMenu(GObject.GObject, Nautilus.MenuProvider):
    def _send(self, _menu, files):
        paths = [f.get_location().get_path() for f in files]
        paths = [p for p in paths if p]
        if paths:
            subprocess.Popen([HELPER, *paths], start_new_session=True)

    # Files 43 and later pass (files); older versions pass (window, files).
    def get_file_items(self, *args):
        files = args[-1]
        if not files or any(f.get_uri_scheme() != "file" for f in files):
            return []
        item = Nautilus.MenuItem(name="Buraq::Send", label="{LABEL}", tip="{TIP}")
        item.connect("activate", self._send, files)
        return [item]
"#
    )
}

fn launcher(program: &str) -> String {
    format!(
        "[Desktop Entry]\nType=Application\nName=Buraq\nGenericName=File transfer\nComment={TIP}\nExec={} %U\nIcon=buraq-desktop\nTerminal=false\nCategories=Network;FileTransfer;\nMimeType=application/octet-stream;inode/directory;x-scheme-handler/buraq;\nStartupWMClass=buraq-desktop\n\n[Desktop Action send]\nName={LABEL}\nExec={} --send %F\n",
        exec_quote(program),
        exec_quote(program)
    )
}

const ICON: &[u8] = include_bytes!("../../icons/128x128.png");

fn thunar_action(helper: &str) -> String {
    format!(
        "<action>\n\t<icon>buraq-desktop</icon>\n\t<name>{LABEL}</name>\n\t<submenu></submenu>\n\t<unique-id>{THUNAR_ID}</unique-id>\n\t<command>{} %F</command>\n\t<description>{TIP}</description>\n\t<range>*</range>\n\t<patterns>*</patterns>\n\t<directories/>\n\t<audio-files/>\n\t<image-files/>\n\t<other-files/>\n\t<text-files/>\n\t<video-files/>\n</action>\n",
        xml_escape(&sh_quote(helper))
    )
}

/// The span of Buraq's action in Thunar's file, if it is there.
fn thunar_span(xml: &str) -> Option<(usize, usize)> {
    let id = xml.find(&format!("<unique-id>{THUNAR_ID}</unique-id>"))?;
    let start = xml[..id].rfind("<action>")?;
    let end = id + xml[id..].find("</action>")? + "</action>".len();
    let end = end
        + xml[end..]
            .len()
            .min(usize::from(xml[end..].starts_with('\n')));
    Some((start, end))
}

/// Adds or updates Buraq's action, keeping every action the person made.
fn thunar_add(path: &Path, helper: &str) -> Result<()> {
    let action = thunar_action(helper);
    let xml = match fs::read_to_string(path) {
        Ok(xml) => xml,
        // Without a file of its own Thunar uses the system's defaults ("Open Terminal Here" and
        // so on). Start from those, so adding Buraq does not hide them.
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            let defaults = env::var("XDG_CONFIG_DIRS")
                .ok()
                .filter(|dirs| !dirs.is_empty())
                .unwrap_or_else(|| "/etc/xdg".to_owned());
            env::split_paths(&defaults)
                .find_map(|dir| fs::read_to_string(dir.join("Thunar/uca.xml")).ok())
                .filter(|xml| xml.contains("</actions>"))
                .unwrap_or_else(|| {
                    "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<actions>\n</actions>\n".to_owned()
                })
        }
        Err(error) => return Err(error.into()),
    };
    let updated = match thunar_span(&xml) {
        Some((start, end)) => format!("{}{action}{}", &xml[..start], &xml[end..]),
        None => {
            let close = xml
                .rfind("</actions>")
                .context("Thunar's uca.xml has no </actions>; leaving it alone")?;
            format!("{}{action}{}", &xml[..close], &xml[close..])
        }
    };
    write(path, &updated, false)
}

fn thunar_remove(path: &Path) -> Result<()> {
    let Ok(xml) = fs::read_to_string(path) else {
        return Ok(());
    };
    if let Some((start, end)) = thunar_span(&xml) {
        write(path, &format!("{}{}", &xml[..start], &xml[end..]), false)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quoting_survives_any_path() {
        assert_eq!(sh_quote("/a b/it's"), r"'/a b/it'\''s'");
        assert_eq!(exec_quote("/opt/My $App/100%"), "\"/opt/My \\$App/100%%\"");
        assert_eq!(py_quote(r#"/a "b"\c"#), r#""/a \"b\"\\c""#);
    }

    #[test]
    fn thunar_keeps_other_actions_and_updates_its_own() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("uca.xml");
        fs::write(
            &path,
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<actions>\n<action>\n\t<name>Open Terminal Here</name>\n\t<unique-id>1</unique-id>\n</action>\n</actions>\n",
        )
        .unwrap();
        thunar_add(&path, "/old/helper").unwrap();
        thunar_add(&path, "/new/helper").unwrap();
        let xml = fs::read_to_string(&path).unwrap();
        assert!(xml.contains("Open Terminal Here"));
        assert_eq!(xml.matches(THUNAR_ID).count(), 1);
        assert!(xml.contains("/new/helper") && !xml.contains("/old/helper"));
        thunar_remove(&path).unwrap();
        let xml = fs::read_to_string(&path).unwrap();
        assert!(!xml.contains(THUNAR_ID) && xml.contains("Open Terminal Here"));
        assert!(xml.trim_end().ends_with("</actions>"));
    }
}

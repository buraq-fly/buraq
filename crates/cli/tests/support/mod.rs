// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
use std::{
    fs,
    io::Write,
    path::Path,
    process::{Command, Output, Stdio},
};

pub(super) fn test_dir() -> tempfile::TempDir {
    use std::os::unix::fs::PermissionsExt;
    tempfile::Builder::new()
        .permissions(fs::Permissions::from_mode(0o700))
        .tempdir()
        .unwrap()
}

pub(super) fn cli(state_dir: &Path) -> Command {
    let mut cmd = Command::new(super::cli_bin());
    cmd.env("BURAQ_STATE_DIR", state_dir)
        .env_remove("BURAQ_PASSPHRASE")
        .env_remove("BURAQ_ACCOUNT_TOKEN")
        .env_remove("BURAQ_TURNSTILE_TOKEN")
        .env_remove("BURAQ_SERVER");
    cmd
}

pub(super) fn receive_stdin(
    state_dir: &Path,
    link: &str,
    output: &Path,
    pass: Option<&str>,
) -> Output {
    let mut cmd = cli(state_dir);
    cmd.args(["receive", "-o"])
        .arg(output)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(p) = pass {
        cmd.env("BURAQ_PASSPHRASE", p);
    }
    let mut child = cmd.spawn().unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(format!("{link}\n").as_bytes())
        .unwrap();
    child.wait_with_output().unwrap()
}

pub(super) fn parse_transfer_id(link: &str) -> String {
    let url = url::Url::parse(link).unwrap();
    url.path().strip_prefix("/t/").unwrap().to_owned()
}

pub(super) fn pattern_bytes(len: usize) -> Vec<u8> {
    (0..len)
        .map(|i| ((i.wrapping_mul(31) ^ (i >> 8)) & 0xff) as u8)
        .collect()
}

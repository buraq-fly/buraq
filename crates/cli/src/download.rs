// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! `buraq receive` in a terminal: the passphrase prompt, the progress bar and where the file
//! went. Receiving itself is shared with every other client, in `buraq_client::receive`.

use crate::{http::hinted, ui, upload::Bar};
use anyhow::Result;
use buraq_client::{
    Cancel,
    receive::{Found, Link, Unlocked, wrong_passphrase},
    state::StateDir,
};
use std::{
    io::{self, IsTerminal},
    path::PathBuf,
};
use zeroize::Zeroizing;

/// Where `-o` (or the current folder) puts a file called `name`. It must not exist yet.
pub fn destination(output: Option<PathBuf>, name: &str) -> Result<PathBuf> {
    let mut path = output.unwrap_or_else(|| PathBuf::from(name));
    if path.is_dir() {
        path.push(name);
    }
    if path.try_exists()? {
        return Err(hinted(
            format!("{} already exists", path.display()),
            "Choose another place with -o.",
        ));
    }
    Ok(path)
}

pub fn run(link: &str, output: Option<PathBuf>, nearby: bool) -> Result<()> {
    let link = Link::parse(link)?;
    let opening = ui::Progress::spinner("Opening the link…");
    let found = link.find()?;
    drop(opening);
    let unlocked = unlock(&found)?;
    let size = unlocked.size();
    let path = destination(output, unlocked.file_name())?;
    ui::title(ui::plain(unlocked.file_name()));
    ui::row("size", ui::size(size));
    if found.live() {
        ui::row(
            "live",
            "still being uploaded. Yours continues as it arrives",
        );
    }
    ui::blank();
    let bar = Bar::new("Receiving", true);
    let _awake = buraq_client::awake::Hold::start();
    let result = found.receive(
        &StateDir::open()?,
        &unlocked,
        &path,
        &bar,
        &Cancel::new(),
        nearby,
    );
    let took = bar.finish();
    result?;
    ui::done(format!(
        "Decrypted and verified. {} in {}{}.",
        ui::size(size),
        ui::span(took.max(1)),
        if bar.went_nearby() {
            ", straight from the sender’s computer on this network"
        } else {
            ""
        }
    ));
    if ui::interactive() && io::stdout().is_terminal() {
        println!("  {}", path.display());
    } else {
        println!("{}", path.display());
    }
    Ok(())
}

/// Opens the sealed details, asking again if a typed passphrase is wrong.
fn unlock(found: &Found) -> Result<Unlocked> {
    if !found.locked() {
        return found.unlock(None);
    }
    let given = std::env::var("BURAQ_PASSPHRASE").ok();
    let tries = if given.is_none() && ui::interactive() {
        3
    } else {
        1
    };
    for left in (0..tries).rev() {
        let pass = match &given {
            Some(pass) => Zeroizing::new(pass.clone().into_bytes()),
            None => Zeroizing::new(
                rpassword::prompt_password("  This file needs a passphrase: ")?.into_bytes(),
            ),
        };
        let checking = ui::Progress::spinner("Checking the passphrase…");
        let opened = found.unlock(Some(&pass));
        drop(checking);
        match opened {
            Ok(opened) => return Ok(opened),
            Err(error) if !wrong_passphrase(&error) => return Err(error),
            Err(_) if left > 0 => ui::warn("That passphrase does not open it. Try again."),
            Err(_) => {}
        }
    }
    Err(hinted(
        "that passphrase does not open this file",
        "Ask the sender to check it. Your download was not used up.",
    ))
}

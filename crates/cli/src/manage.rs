// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! Looking after transfers already made: list, revoke and diagnose.

use crate::{
    account, host,
    http::{self, Api, hinted},
    state::{Record, StateDir, now},
    ui,
};
use anyhow::{Result, anyhow, ensure};
use buraq_client::{
    links,
    saved_links::{FALLBACK_NOTICE, SavedLinks},
};
use buraq_protocol::{TransferId, TransferStatus, UploadStatus};
use reqwest::{StatusCode, Url};
use std::{env, fs, time::Instant};
use zeroize::Zeroizing;

/// Accepts a transfer ID, or the whole link it came from.
pub(crate) fn transfer_id(input: &str) -> Result<String> {
    let input = crate::unquoted(input);
    let id = match Url::parse(input) {
        Ok(url) => url
            .path()
            .strip_prefix("/t/")
            .unwrap_or_default()
            .to_owned(),
        Err(_) => input.to_owned(),
    };
    TransferId::try_from(id.clone()).map(|_| id).map_err(|_| {
        hinted(
            "that is not a transfer ID",
            "Use the 22 characters after /t/ in the link, or run `buraq list`.",
        )
    })
}

pub fn burn(state: &StateDir, input: &str, server: &str) -> Result<()> {
    let id = transfer_id(input)?;
    let record = state.load(&id)?;
    if record.as_ref().is_some_and(|record| record.error.is_some()) {
        state.remove(&id);
        ui::note("That upload had already stopped. There is nothing left to revoke.");
        return Ok(());
    }
    let saved = record.is_some();
    let (origin, token) = match record {
        Some(record) => (record.origin, record.manage_token),
        None => {
            let origin = http::origin(server)?;
            let token = account::token(state, &origin)?.ok_or_else(|| {
                hinted(
                    "this command line has no record of that transfer",
                    "Use the app you sent it from, or run `buraq login` if your account owns it.",
                )
            })?;
            (origin, token)
        }
    };
    let api = Api::new(http::origin(&origin)?)?;
    let response = http::send(
        api.http
            .delete(api.transfer(&id))
            .bearer_auth(token.as_str()),
        true,
    );
    match response {
        Ok(_) => {}
        Err(error) if saved && http::has_status(&error, StatusCode::NOT_FOUND) => {}
        Err(error) if saved => return Err(error),
        // A refusal means either a dead session or someone else's transfer.
        Err(error) if http::has_status(&error, StatusCode::UNAUTHORIZED) => {
            account::profile(&api, &token)?;
            return Err(hinted(
                "your account did not send that transfer",
                "Run this on the computer it was sent from.",
            ));
        }
        Err(error) => return Err(error),
    }
    state.remove(&id);
    ui::done("Link closed. Its files are being deleted, and downloads in progress stop.");
    Ok(())
}

struct Line {
    id: String,
    record: Record,
    status: Result<Option<UploadStatus>>,
}

fn ended(status: &UploadStatus) -> bool {
    links::ended(status)
}

pub fn list(state: &StateDir, unlock: bool) -> Result<()> {
    let records = state.records()?;
    let saved = SavedLinks::new(state);
    if records.is_empty() {
        if let Err(error) = saved.forget_ended() {
            ui::warn(format!("Could not clean up saved links: {error}."));
        }
        ui::title("No open links");
        ui::line(format!(
            "Send something with {}.",
            ui::strong("buraq send <file>")
        ));
        ui::blank();
        return Ok(());
    }
    let mut lines = Vec::new();
    {
        let progress = ui::Progress::spinner("Checking your links…");
        for (id, record) in records {
            progress.say(format!("Checking {}…", ui::plain(&record.name)));
            let status = if record.error.is_some() {
                Ok(None)
            } else {
                links::refresh(state, &id, &record)
            };
            lines.push(Line { id, record, status });
        }
    }
    let mut snapshot = saved.snapshot(None);
    if unlock && snapshot.as_ref().is_ok_and(|view| view.locked) {
        let secret = Zeroizing::new(rpassword::prompt_password("  Saved-links passphrase: ")?);
        let access = saved.unlock(secret.as_bytes())?;
        snapshot = saved.snapshot(Some(&access));
    }
    match &snapshot {
        Ok(view) if view.locked => {
            ui::note("Saved links are locked. Run `buraq list --unlock` to show them.")
        }
        Err(error) => ui::warn(format!("Could not open saved links: {error}.")),
        _ => {}
    }
    let open = lines
        .iter()
        .filter(|l| matches!(&l.status, Ok(Some(status)) if !ended(status)))
        .count();
    ui::title(match open {
        0 => "No open links".to_owned(),
        1 => "1 open link".to_owned(),
        n => format!("{n} open links"),
    });
    for Line { id, record, status } in &lines {
        ui::blank();
        let name = if record.name.is_empty() {
            "Unnamed transfer".into()
        } else {
            ui::plain(&record.name)
        };
        let size = if record.size > 0 {
            ui::dim(ui::size(record.size))
        } else {
            String::new()
        };
        ui::line(format!("{} {size}", ui::strong(ui::shorten(&name, 48))));
        match (status, &record.error) {
            (_, Some(error)) => {
                ui::row("state", ui::warm("upload stopped"));
                ui::row("why", ui::plain(error));
                state.remove(id);
                continue;
            }
            (Ok(Some(status)), _) if ended(status) => {
                ui::row("state", ui::dim("closed"));
                continue;
            }
            (Ok(Some(status)), _) => {
                let total = usize::from(record.segments);
                let state = match status.status {
                    Some(TransferStatus::Completed) => ui::good("ready"),
                    _ if total > 0 => ui::amber(format!(
                        "uploading, {}%",
                        status.committed_segments.len() * 100 / total
                    )),
                    _ => ui::amber("uploading"),
                };
                ui::row("state", state);
                ui::row(
                    "downloads",
                    if status.max_downloads == buraq_protocol::UNLIMITED_DOWNLOADS {
                        format!("{}, no limit", status.download_count)
                    } else {
                        format!("{} of {}", status.download_count, status.max_downloads)
                    },
                );
            }
            (Ok(None), None) => {
                ui::row("state", ui::dim("closed"));
                continue;
            }
            (Err(error), None) => ui::row("state", ui::warm(format!("couldn’t check ({error})"))),
        }
        if record.created > 0 {
            ui::row(
                "sent",
                format!(
                    "{} ago",
                    ui::span(now().saturating_sub(record.created) / 60 * 60)
                        .replace("0s", "moments")
                ),
            );
        }
        let expires = status
            .as_ref()
            .ok()
            .and_then(|status| status.as_ref())
            .and_then(|status| status.expires_unix)
            .unwrap_or(record.expires);
        if expires > now() {
            ui::row(
                "ends",
                format!("in {}", ui::span(expires.saturating_sub(now()) / 60 * 60)),
            );
        }
        if let Ok(view) = &snapshot
            && let Some(link) = view.links.get(id)
        {
            ui::row("link", link.as_str());
        }
        if matches!(
            status,
            Ok(Some(UploadStatus {
                status: Some(TransferStatus::Uploading),
                ..
            }))
        ) && buraq_client::upload_checkpoint::exists(state, id)
        {
            ui::row(
                "resume",
                ui::strong(format!(
                    "buraq resume {}{id}",
                    if id.starts_with('-') { "-- " } else { "" }
                )),
            );
        }
        ui::row(
            "close it",
            ui::dim(format!(
                "buraq burn {}{id}",
                if id.starts_with('-') { "-- " } else { "" }
            )),
        );
    }
    ui::blank();
    Ok(())
}

pub fn links_lock(state: &StateDir, disable: bool) -> Result<()> {
    let saved = SavedLinks::new(state);
    if disable {
        let current = Zeroizing::new(rpassword::prompt_password("  Saved-links passphrase: ")?);
        saved.set_passphrase(Some(current.as_bytes()), None)?;
        ui::done("Saved-links passphrase lock turned off.");
    } else {
        let pass = Zeroizing::new(rpassword::prompt_password(
            "  New saved-links passphrase: ",
        )?);
        ensure!(!pass.is_empty(), "enter a passphrase");
        let again = Zeroizing::new(rpassword::prompt_password("  Once more: ")?);
        ensure!(*pass == *again, "those two did not match");
        if saved.set_passphrase(None, Some(pass.as_bytes()))? {
            ui::warn(FALLBACK_NOTICE);
        }
        ui::done("Saved links are locked. Run `buraq list --unlock` to show them.");
    }
    Ok(())
}

pub fn doctor(api: &Api, state: &StateDir) -> Result<()> {
    ui::title("Buraq check-up");
    ui::blank();
    ui::check(None, "version", env!("CARGO_PKG_VERSION"));
    let mut healthy = true;
    let started = Instant::now();
    match http::send(api.http.get(format!("{}/healthz", api.origin)), false) {
        Ok(_) => ui::check(
            Some(true),
            "server",
            format!(
                "{} answered in {} ms",
                api.host(),
                started.elapsed().as_millis()
            ),
        ),
        Err(error) => {
            healthy = false;
            ui::check(Some(false), "server", format!("{}: {error}", api.host()));
        }
    }
    match account::check_state_dir(state).and_then(|()| {
        tempfile::NamedTempFile::new_in(&state.0)
            .map(drop)
            .map_err(Into::into)
    }) {
        Ok(()) => ui::check(
            Some(true),
            "saved data",
            format!("{} is private", state.0.display()),
        ),
        Err(error) => {
            healthy = false;
            ui::check(Some(false), "saved data", error);
        }
    }
    match account::token(state, &api.origin) {
        Ok(None) => ui::check(None, "account", "guest. `buraq login` raises your limits"),
        Ok(Some(token)) => match account::profile(api, &token) {
            Ok(me) => ui::check(
                Some(true),
                "account",
                format!("{}, {} plan", ui::plain(&me.username), ui::plain(me.plan())),
            ),
            Err(error) => {
                healthy = false;
                ui::check(Some(false), "account", error);
            }
        },
        Err(error) => {
            healthy = false;
            ui::check(Some(false), "account", error);
        }
    }
    match host::no_browser() {
        None => ui::check(Some(true), "sign-in", "opens your browser"),
        Some(reason) => ui::check(
            Some(true),
            "sign-in",
            format!("uses a code on any device ({reason})"),
        ),
    }
    let found = env::var_os("PATH").is_some_and(|path| {
        env::split_paths(&path).any(|dir| {
            ["wl-copy", "xclip", "xsel", "pbcopy", "clip.exe"]
                .iter()
                .any(|tool| dir.join(tool).exists())
        })
    });
    match (host::remote(), found) {
        (true, _) => ui::check(
            Some(true),
            "clipboard",
            "through your terminal, if it allows that",
        ),
        (false, true) => ui::check(Some(true), "clipboard", "ready"),
        (false, false) => ui::check(None, "clipboard", "none found. Links are still printed"),
    }
    let log = state.0.join("uploads.log");
    if fs::metadata(&log).is_ok_and(|m| m.len() > 0) {
        ui::check(None, "upload log", log.display());
    }
    ui::blank();
    if healthy {
        ui::done("Ready to send.");
        ui::blank();
        Ok(())
    } else {
        Err(anyhow!("something above needs attention"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_come_from_links_too() {
        let id = "AAAAAAAAAAAAAAAAAAAAAA";
        assert_eq!(transfer_id(id).unwrap(), id);
        assert_eq!(
            transfer_id(&format!("https://s.example/t/{id}#key")).unwrap(),
            id
        );
        assert!(transfer_id("https://s.example/").is_err());
        assert!(transfer_id("short").is_err());
    }
}

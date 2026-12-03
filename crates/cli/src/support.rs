// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! Now and then, one line after a send asking people who don't pay to help cover the service.
//! A terminal has no banner to dismiss, so the note waits until the upload is done and keeps to
//! itself: never on the first send, at most once every 30 days, only when someone is watching,
//! never for Pro accounts, and only when the server says where to help.

use crate::{http::Api, state::StateDir, ui};
use buraq_client::{send, session};
use std::time::{SystemTime, UNIX_EPOCH};

const QUIET_SECS: u64 = 30 * 86_400;
const FILE: &str = "support-note";

pub fn after_send(api: &Api, state: &StateDir, token: Option<&str>) {
    if !ui::interactive() || std::env::var_os("BURAQ_NO_SUPPORT_NOTE").is_some() {
        return;
    }
    let path = state.0.join(FILE);
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs());
    let mark = || {
        let _ = std::fs::write(&path, now.to_string());
    };
    match std::fs::read_to_string(&path)
        .ok()
        .and_then(|raw| raw.trim().parse::<u64>().ok())
    {
        // The first send only starts the clock.
        None => return mark(),
        Some(at) if now.saturating_sub(at) < QUIET_SECS => return,
        Some(_) => {}
    }
    if let Some(token) = token {
        match session::profile(api, token) {
            Ok(account) if account.tier != "pro" => {}
            // Paying already, or unknown: ask again another time.
            _ => return mark(),
        }
    }
    let Some(url) = send::plans(api)
        .ok()
        .flatten()
        .and_then(|catalog| catalog.support_url)
        .filter(|url| url.starts_with("https://") && !url.chars().any(char::is_control))
    else {
        return;
    };
    mark();
    ui::blank();
    ui::note(format!(
        "Buraq stays free because people help pay for the servers. {} {}",
        ui::dim("Chip in:"),
        ui::amber(url)
    ));
}

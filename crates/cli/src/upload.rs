// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! `buraq send` in a terminal: scanning, the link, the progress bar and the closing line. The
//! sending itself is shared with every other client, in `buraq_client::send`.

use crate::{SendArgs, account, http::Api, payload::Payload, state::StateDir, ui};
use anyhow::{Context, Result};
use buraq_client::{
    Cancel, Progress,
    send::{self, CONSERVATIVE_UPLOAD_BYTES_PER_SEC, Hooks, Options},
};
use std::sync::{Arc, Mutex};
use zeroize::Zeroizing;

pub use buraq_client::send::Sent;

pub fn run(
    api: &Api,
    args: &SendArgs,
    pass: Option<&Zeroizing<Vec<u8>>>,
    state: &StateDir,
    announce: impl FnOnce(&str, &Sent) -> Result<()> + Send,
) -> Result<()> {
    let attached = std::env::var_os(crate::WORKER).is_none();
    let ttl_minutes = args.effective_ttl_minutes()?;
    let max_downloads = args.effective_max_downloads()?;
    let payload = {
        let _scan = attached.then(|| ui::Progress::spinner("Looking through your files…"));
        Payload::scan(&args.files)?
    };
    if let Some(mins) = ttl_minutes {
        let rate = send::last_upload_speed(state).unwrap_or(CONSERVATIVE_UPLOAD_BYTES_PER_SEC);
        let estimated_secs = payload.metadata.total_plaintext_size / rate.max(1);
        if estimated_secs * 4 >= u64::from(mins) * 60 * 3 {
            ui::warn(format!(
                "The link lasts {}, which may be shorter than this upload takes. If it expires first, the upload stops and recipients lose access.",
                ui::minutes(mins)
            ));
        }
    }
    let session = if args.anonymous {
        None
    } else {
        account::token(state, &api.origin)?
    };
    let turnstile = std::env::var("BURAQ_TURNSTILE_TOKEN")
        .ok()
        .filter(|token| !token.is_empty())
        .map(Zeroizing::new);
    if !args.to.is_empty() && max_downloads.is_some_and(|n| usize::from(n) < args.to.len()) {
        ui::warn("There are fewer downloads than recipients. Some people may not get a download.");
    }
    let options = Options {
        ttl_minutes,
        max_downloads,
        passphrase: pass.cloned(),
        session,
        turnstile,
        keep_failures: !attached,
        recipients: args.to.clone(),
        include_passphrase: args.include_passphrase,
        include_new_devices: args.include_new_devices,
        // A terminal that closes would stop serving it, so the command line leaves nearby
        // to `--nearby`.
        nearby: false,
    };
    let hooks = Terminal {
        api,
        no_browser: args.no_browser,
        announce: Mutex::new(Some(announce)),
    };
    let bar = Arc::new(Bar::new("Uploading", attached));
    let _awake = buraq_client::awake::Hold::start();
    let result = send::send(
        api,
        state,
        &payload,
        &options,
        &hooks,
        bar.clone(),
        &Cancel::new(),
    );
    let took = bar.finish();
    let sent = result.with_context(|| {
        format!(
            "couldn’t finish sending {}",
            ui::plain(&payload.metadata.display_name)
        )
    })?;
    if attached {
        ui::done(format!(
            "Uploaded {} in {}. You can close this terminal.",
            ui::size(sent.size),
            ui::span(took.max(1))
        ));
        crate::support::after_send(api, state, options.session.as_deref().map(|t| t.as_str()));
    } else {
        eprintln!("Upload complete ({}).", sent.id);
    }
    Ok(())
}

pub fn resume(api: &Api, id: &str, state: &StateDir) -> Result<()> {
    let saved = buraq_client::saved_links::SavedLinks::new(state);
    let access = if saved.is_locked()? {
        let secret = match std::env::var("BURAQ_SAVED_LINKS_PASSPHRASE") {
            Ok(given) => Zeroizing::new(given),
            Err(_) => Zeroizing::new(rpassword::prompt_password("  Saved-links passphrase: ")?),
        };
        Some(saved.unlock(secret.as_bytes())?)
    } else {
        None
    };
    let bar = Arc::new(Bar::new("Resuming", true));
    let _awake = buraq_client::awake::Hold::start();
    let result = send::resume(api, state, id, access.as_ref(), bar.clone(), &Cancel::new());
    let took = bar.finish();
    let sent = result.with_context(|| format!("couldn’t finish resuming {id}"))?;
    ui::done(format!(
        "Uploaded {} in {}. You can close this terminal.",
        ui::size(sent.size),
        ui::span(took.max(1))
    ));
    Ok(())
}

/// What the terminal does when the send needs a person or has a link.
struct Terminal<'a, F> {
    api: &'a Api,
    no_browser: bool,
    announce: Mutex<Option<F>>,
}
impl<F: FnOnce(&str, &Sent) -> Result<()> + Send> Hooks for Terminal<'_, F> {
    fn verify(&self) -> Result<Zeroizing<String>> {
        account::verify_guest(self.api, self.no_browser)
    }
    fn link(&self, link: &str, sent: &Sent) -> Result<()> {
        match self.announce.lock().expect("announce").take() {
            Some(announce) => announce(link, sent),
            None => Ok(()),
        }
    }
    fn link_warning(&self, message: &str) {
        if std::env::var_os(crate::WORKER).is_some() {
            println!("LINK_NOTICE {message}");
        } else {
            ui::warn(message);
        }
    }
    fn signed_out(&self, error: anyhow::Error) -> anyhow::Error {
        account::expired(error)
    }
}

/// A progress bar that appears once the size is known, or nothing when nobody is watching.
pub struct Bar {
    label: &'static str,
    draw: bool,
    live: Mutex<Option<ui::Progress>>,
    meter: Mutex<Option<ui::Meter>>,
    nearby: std::sync::atomic::AtomicBool,
}
impl Bar {
    pub fn new(label: &'static str, draw: bool) -> Self {
        Self {
            label,
            draw,
            live: Mutex::new(None),
            meter: Mutex::new(None),
            nearby: std::sync::atomic::AtomicBool::new(false),
        }
    }
    /// The file came straight from the sender's computer on this network.
    pub fn went_nearby(&self) -> bool {
        self.nearby.load(std::sync::atomic::Ordering::Relaxed)
    }
    /// Stops drawing. Returns how many seconds it ran.
    pub fn finish(&self) -> u64 {
        *self.meter.lock().expect("progress") = None;
        self.live
            .lock()
            .expect("progress")
            .take()
            .map_or(0, |live| live.elapsed().as_secs())
    }
}
impl Progress for Bar {
    fn activity(&self, label: &'static str) {
        let label = if label == "Nearby" {
            self.nearby
                .store(true, std::sync::atomic::Ordering::Relaxed);
            "Receiving nearby"
        } else {
            if matches!(label, "Downloading" | "Resuming") {
                self.nearby
                    .store(false, std::sync::atomic::Ordering::Relaxed);
            }
            label
        };
        if let Some(live) = self.live.lock().expect("progress").as_ref() {
            live.say(label);
        }
    }
    fn start(&self, total: u64) {
        self.nearby
            .store(false, std::sync::atomic::Ordering::Relaxed);
        let live = if self.draw {
            ui::Progress::bytes(self.label, total)
        } else {
            ui::Progress::silent()
        };
        *self.meter.lock().expect("progress") = Some(live.meter());
        *self.live.lock().expect("progress") = Some(live);
    }
    fn set(&self, done: u64) {
        if let Some(meter) = self.meter.lock().expect("progress").as_ref() {
            meter.set(done);
        }
    }
    fn sender_edge(&self, edge: buraq_client::SenderEdge) {
        if let Some(meter) = self.meter.lock().expect("progress").as_ref() {
            meter.set_sender_edge(edge.uploaded);
        }
    }
}

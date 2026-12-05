// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! `buraq send --nearby` and `buraq receive <code>`: straight from one computer to another on
//! the same network, with six words. Nothing is uploaded, so it works without internet. The
//! transfer itself is shared with the desktop app, in `buraq_client::nearby`.

use crate::{SendArgs, http::hinted, payload::Payload, ui, upload::Bar};
use anyhow::{Result, ensure};
use buraq_client::{
    Cancel,
    nearby::{self, Code, Party, Share, Status},
};
use rand_core::OsRng;
use std::{
    io::{self, IsTerminal},
    path::PathBuf,
    sync::{Arc, mpsc},
    time::{Duration, Instant},
};

/// How long a receiver looks for the sender before saying where to check.
const LOOK: Duration = Duration::from_secs(20);

fn offline() -> anyhow::Error {
    hinted(
        "this computer is not on a network",
        "Join the same Wi-Fi or wired network as the other computer, then try again.",
    )
}

pub fn send(args: &SendArgs) -> Result<()> {
    ensure!(nearby::available(), offline());
    let payload = {
        let _scan = ui::Progress::spinner("Looking through your files…");
        Arc::new(Payload::scan(&args.files)?)
    };
    // `-n` counts receivers here; one by default, as a handoff is usually to one person.
    let limit = args.effective_max_downloads()?.unwrap_or(1);
    let until = args
        .effective_ttl_minutes()?
        .map(|minutes| Instant::now() + Duration::from_secs(u64::from(minutes) * 60));
    let code = Code::generate(&mut OsRng)?;
    let key = {
        let _making = ui::Progress::spinner("Making a nearby code…");
        code.key()?
    };
    let (tx, rx) = mpsc::channel::<Status>();
    let share = Share::start(vec![Party::sender(key, None)], payload.clone(), move |s| {
        let _ = tx.send(s);
    })?;

    let words = code.words();
    ui::title(ui::plain(&payload.metadata.display_name));
    let files = payload.files();
    ui::row(
        "size",
        if files > 1 {
            format!(
                "{} · {files} files",
                ui::size(payload.metadata.total_plaintext_size)
            )
        } else {
            ui::size(payload.metadata.total_plaintext_size)
        },
    );
    ui::row("code", ui::amber(words.as_str()));
    ui::blank();
    ui::note(format!(
        "On the other computer: {}",
        ui::strong(format!("buraq get {}", words.as_str()))
    ));
    ui::note("Or type the words into the Buraq app there. Same network only: nothing is uploaded.");
    if !ui::interactive() {
        // A script reads the code from stdout, like a link.
        println!("{}", words.as_str());
    }
    ui::blank();

    let waiting = |n: u32| {
        ui::Progress::spinner(match n {
            0 => "Waiting for someone on this network. Ctrl+C stops.".to_owned(),
            1 => "Sending to 1 computer nearby…".to_owned(),
            n => format!("Sending to {n} computers nearby…"),
        })
    };
    let mut spinner = Some(waiting(0));
    let mut status = Status::default();
    let started = Instant::now();
    let unlimited = limit == buraq_protocol::UNLIMITED_DOWNLOADS;
    loop {
        if until.is_some_and(|at| Instant::now() >= at) {
            drop(spinner.take());
            ui::note("The code has stopped working.");
            break;
        }
        let Ok(next) = rx.recv_timeout(Duration::from_millis(500)) else {
            continue;
        };
        if next.received > status.received {
            drop(spinner.take());
            ui::done(format!(
                "Received on {} nearby, {} after the code appeared.",
                if next.received == 1 {
                    "1 computer".to_owned()
                } else {
                    format!("{} computers", next.received)
                },
                ui::span(started.elapsed().as_secs().max(1))
            ));
        }
        status = next;
        if !unlimited && status.received >= u32::from(limit) {
            break;
        }
        drop(spinner.take());
        spinner = Some(waiting(status.receiving));
    }
    drop(share);
    Ok(())
}

/// Whether what someone gave `buraq receive` is meant as a nearby code rather than a link:
/// words only, so a typo in one gets an answer about the words.
pub fn is_code(text: &str) -> bool {
    let text = text.trim();
    !text.is_empty()
        && text
            .chars()
            .all(|c| c.is_ascii_alphabetic() || c.is_whitespace() || matches!(c, '-' | '.' | ','))
        && text
            .split(|c: char| !c.is_ascii_alphabetic())
            .filter(|w| !w.is_empty())
            .count()
            >= 3
}

pub fn receive(text: &str, output: Option<PathBuf>) -> Result<()> {
    let code = Code::parse(text)
        .map_err(|e| hinted(e.to_string(), "Check the six words with the sender."))?;
    ensure!(nearby::available(), offline());
    let party = {
        let _making = ui::Progress::spinner("Reading the code…");
        Party::receiver(code.key()?, None)
    };
    let cancel = Cancel::new();
    let incoming = {
        let _looking = ui::Progress::spinner("Looking on this network…");
        nearby::find_or_explain(&party, LOOK, &cancel)?
    };
    let name = incoming.file_name();
    let path = match crate::download::destination(output, &name) {
        Ok(path) => path,
        Err(error) => {
            incoming.decline();
            return Err(error);
        }
    };
    let size = incoming.offer().size;
    ui::title(ui::plain(&name));
    let files = incoming.offer().files;
    ui::row(
        "size",
        if incoming.offer().archive && files > 1 {
            format!("{} · {files} files in a ZIP", ui::size(size))
        } else {
            ui::size(size)
        },
    );
    ui::row("from", "a computer on this network");
    ui::blank();
    let bar = Bar::new("Receiving nearby", true);
    let _awake = buraq_client::awake::Hold::start();
    let result = incoming.save(&path, &bar, &cancel);
    let took = bar.finish();
    result?;
    ui::done(format!(
        "Decrypted and verified. {} in {}, nearby.",
        ui::size(size),
        ui::span(took.max(1))
    ));
    if ui::interactive() && io::stdout().is_terminal() {
        println!("  {}", path.display());
    } else {
        println!("{}", path.display());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::is_code;

    #[test]
    fn tells_codes_from_links() {
        assert!(is_code("falcon-lantern-tulip-kayak-cedar-pebble"));
        assert!(is_code("falcon lantern tulip kayak cedar pebbel"));
        assert!(!is_code("https://s.buraq.fly/t/abc#key"));
        assert!(!is_code("s.buraq.fly/t/abc"));
        assert!(!is_code(""));
    }
}

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! Handing a link to a person: stdout, clipboard and QR code.

use crate::{host, ui};
use anyhow::{Result, anyhow};
use qrcodegen::{QrCode, QrCodeEcc};
use std::io::{self, IsTerminal, Write};
use zeroize::Zeroizing;

pub fn qr(text: &str, ansi_color: bool) -> Result<Zeroizing<String>> {
    let qr = QrCode::encode_text(text, QrCodeEcc::Low)
        .map_err(|_| anyhow!("unable to draw this link as a QR code"))?;
    let size = qr.size();
    let quiet = 2;
    let mut out = Zeroizing::new(String::new());
    let mut y = -quiet;
    while y < size + quiet {
        if ansi_color {
            out.push_str("\x1b[30;47m");
        }
        for x in -quiet..(size + quiet) {
            let top = qr.get_module(x, y);
            let bottom = qr.get_module(x, y + 1);
            let (top, bottom) = if ansi_color {
                (top, bottom)
            } else {
                (!top, !bottom)
            };
            out.push(match (top, bottom) {
                (true, true) => '█',
                (true, false) => '▀',
                (false, true) => '▄',
                (false, false) => ' ',
            });
        }
        if ansi_color {
            out.push_str("\x1b[0m");
        }
        out.push('\n');
        y += 2;
    }
    Ok(out)
}

pub fn show_qr(text: &str) {
    if let Ok(code) = qr(text, ui::color()) {
        let mut err = io::stderr().lock();
        for row in code.lines() {
            let _ = writeln!(err, "  {row}");
        }
        let _ = err.flush();
    }
}

/// Prints the link, alone on stdout, then says what happened to it.
pub fn link(link: &str, clipboard: bool, qr: bool) -> Result<()> {
    if ui::interactive() {
        ui::blank();
    }
    {
        let mut out = io::stdout().lock();
        if out.is_terminal() && ui::interactive() {
            write!(out, "  ")?;
        }
        writeln!(out, "{link}")?;
        out.flush()?;
    }
    if qr {
        ui::blank();
        show_qr(link);
    }
    if ui::interactive() {
        ui::blank();
    }
    if clipboard {
        match host::copy(link) {
            host::Copied::Yes => ui::done("Link copied. You can share it right now."),
            host::Copied::Asked => ui::done(
                "Link sent to your terminal’s clipboard. If pasting gives something else, copy it from above.",
            ),
            host::Copied::No => {
                ui::note("Copy the link above to share it. No clipboard was found here.")
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_compact_qr_with_and_without_ansi() {
        let link = "https://share.example/t/AAAAAAAAAAAAAAAAAAAAAA#BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
        let colored = qr(link, true).unwrap();
        let plain = qr(link, false).unwrap();

        let colored_lines: Vec<_> = colored.lines().collect();
        let plain_lines: Vec<_> = plain.lines().collect();
        assert_eq!(colored_lines.len(), plain_lines.len());
        assert!(plain_lines.len() >= 15);
        assert!(colored_lines[0].starts_with("\x1b[30;47m"));
        assert!(colored_lines[0].ends_with("\x1b[0m"));
        assert!(!plain.contains('\x1b'));
        // Top quiet zone is 2 light rows: spaces in colored mode, full blocks in inverted plain mode.
        assert!(plain_lines[0].chars().all(|c| c == '█'));
        assert!(plain.contains('▀') && plain.contains('▄'));
    }
}

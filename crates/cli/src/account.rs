// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! Signing in. A browser is optional: any signed-in device can approve a short code.

use crate::{
    WORKER, host,
    http::{self, Api, hinted},
    share,
    state::StateDir,
    ui,
};
use anyhow::{Result, ensure};
use buraq_client::{
    Cancel,
    auth::{self, Purpose},
};
use reqwest::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{
    env, fs,
    io::{self, IsTerminal, Read, Write},
};
use zeroize::Zeroizing;

// The CLI and desktop use the same session code with separate state.
pub use buraq_client::session::{Account, TOKEN_VAR, check_state_dir, token};
use buraq_client::session::{
    lock_session, read_saved, revoke, save, session_file, token_from_env, valid_token,
};

/// The account behind `token`, with a hint to sign in again if the session has ended.
pub fn profile(api: &Api, token: &str) -> Result<Account> {
    buraq_client::session::profile(api, token).map_err(expired)
}
pub fn expired(error: anyhow::Error) -> anyhow::Error {
    if http::has_status(&error, StatusCode::UNAUTHORIZED) {
        hinted(
            "your session has ended",
            "Sign in again with `buraq login`, or send as a guest with `buraq send --anonymous`.",
        )
    } else {
        error
    }
}

fn welcome(me: &Account) {
    ui::done(format!(
        "Signed in as {}. {}",
        ui::strong(ui::plain(&me.username)),
        ui::dim(format!("{} plan", me.plan()))
    ));
    if token_from_env().is_some() {
        ui::warn(format!(
            "{TOKEN_VAR} is set and wins over this session. Unset it to use the one you just saved."
        ));
    }
}

pub fn login(api: &Api, state: &StateDir, no_browser: bool, with_token: bool) -> Result<()> {
    check_state_dir(state)?;
    if with_token {
        let mut token = Zeroizing::new(String::new());
        if io::stdin().is_terminal() {
            *token = rpassword::prompt_password("  Session token: ")?;
        } else {
            io::stdin().take(1025).read_to_string(&mut token)?;
        }
        let token = Zeroizing::new(token.trim().to_owned());
        ensure!(
            valid_token(&token),
            "that does not look like a session token"
        );
        let (me, _) = save(api, state, &token)?;
        welcome(&me);
        return Ok(());
    }
    let token = browser_request(api, "login", no_browser)?;
    match save(api, state, &token) {
        Ok((me, previous)) => {
            if let Some(previous) = previous
                && revoke(api, &previous).is_err()
            {
                ui::warn("Your previous session could not be ended now. It will expire by itself.");
            }
            welcome(&me);
            Ok(())
        }
        Err(error) => {
            let _ = revoke(api, &token);
            Err(error)
        }
    }
}

/// A session for a script or another machine, printed instead of saved.
pub fn issue(api: &Api, no_browser: bool) -> Result<()> {
    if !io::stdout().is_terminal() {
        ui::note("The token goes to stdout when you approve.");
    }
    let token = browser_request(api, "login", no_browser)?;
    let me = profile(api, &token)?;
    ui::done(format!(
        "A separate session for {}. Treat it like a password.",
        ui::strong(ui::plain(&me.username))
    ));
    println!("{}", token.as_str());
    ui::note(format!(
        "Use it as {TOKEN_VAR}, or pipe it to `buraq login --with-token`."
    ));
    Ok(())
}

/// Lets this signed-in terminal approve another one, with no browser on either side.
pub fn approve(api: &Api, state: &StateDir, code: &str, yes: bool) -> Result<()> {
    #[derive(Deserialize)]
    struct Found {
        request_id: String,
        purpose: String,
    }
    let Some(token) = token(state, &api.origin)? else {
        return Err(hinted(
            "the command line is not signed in",
            "Run `buraq login` here first, or enter the code in a browser instead.",
        ));
    };
    let me = profile(api, &token)?;
    let found: Found = http::json(
        http::send(
            api.http
                .post(format!("{}/v1/auth/cli/lookup", api.origin))
                .json(&json!({ "code": code })),
            false,
        )
        .map_err(|error| {
            if http::has_status(&error, StatusCode::NOT_FOUND)
                || http::has_status(&error, StatusCode::BAD_REQUEST)
            {
                hinted(
                    "no terminal is waiting for that code",
                    "Check it for typos. Codes last ten minutes and work once.",
                )
            } else {
                error
            }
        })?,
    )?;
    if found.purpose != "login" {
        return Err(hinted(
            "that code confirms a guest upload",
            "Guest uploads need a person in a browser. Open the address shown next to the code.",
        ));
    }
    if !yes {
        ensure!(ui::can_ask(), "add --yes to approve without being asked");
        ui::title("Sign in another terminal");
        ui::line(format!(
            "It will be able to send and revoke as {}.",
            ui::strong(ui::plain(&me.username))
        ));
        ui::line(ui::dim("Only approve a code you started yourself."));
        if !ui::confirm("Approve?")? {
            ui::note("Nothing was approved.");
            return Ok(());
        }
    }
    http::send(
        api.http
            .post(format!("{}/v1/auth/cli/approve", api.origin))
            .bearer_auth(token.as_str())
            .json(&json!({ "purpose": "login", "request_id": found.request_id, "code": code })),
        false,
    )
    .map_err(expired)?;
    ui::done("Approved. The other terminal is signed in.");
    Ok(())
}

pub fn logout(api: &Api, state: &StateDir) -> Result<()> {
    let _lock = lock_session(state, &api.origin)?;
    if let Some(saved) = read_saved(state, &api.origin)? {
        // The inbox key stays, so signing back in opens the same inbox.
        revoke(api, &saved)?;
        fs::remove_file(session_file(state, &api.origin))?;
        ui::done(format!("Signed out of {}.", api.host()));
    } else {
        ui::note(format!("You were not signed in to {}.", api.host()));
    }
    if token_from_env().is_some() {
        ui::warn(format!(
            "{TOKEN_VAR} is still set, so commands here keep using it."
        ));
    }
    Ok(())
}

pub fn whoami(api: &Api, state: &StateDir) -> Result<()> {
    let Some(token) = token(state, &api.origin)? else {
        println!("Anonymous");
        if ui::interactive() {
            ui::note("Sending as a guest. Use `buraq login` to sign in.");
        }
        return Ok(());
    };
    let me = profile(api, &token)?;
    println!("{} ({})", ui::plain(&me.username), me.plan());
    if !ui::interactive() {
        return Ok(());
    }
    if let Some(quota) = &me.quota {
        ui::row(
            "per send",
            format!(
                "up to {}, open for up to {}, {}",
                ui::size(quota.max_transfer_bytes),
                ui::minutes(quota.max_ttl_minutes),
                if quota.max_downloads == u32::from(buraq_protocol::UNLIMITED_DOWNLOADS) {
                    "unlimited downloads".to_owned()
                } else {
                    format!("{} downloads", quota.max_downloads)
                }
            ),
        );
        if let Some(left) = me.remaining_daily_bytes {
            ui::row(
                "upload allowance",
                format!("{} of {} left", ui::size(left), ui::size(quota.daily_bytes)),
            );
        }
        if let Some(left) = me.remaining_live_bytes {
            ui::row(
                "open links",
                format!("{} of {} free", ui::size(left), ui::size(quota.live_bytes)),
            );
        }
    }
    ui::row("server", api.host());
    Ok(())
}

/// What a person has to see to approve. A background sender passes it to its parent.
#[derive(Serialize, Deserialize)]
pub struct Invitation {
    login: bool,
    code: String,
    browser_url: String,
    device_url: String,
    open: bool,
    expires_in: u64,
}

pub fn verify_guest(api: &Api, no_browser: bool) -> Result<Zeroizing<String>> {
    browser_request(api, "anonymous", no_browser)
}

/// Shows how to approve. Returns the spinner that runs while we wait.
pub fn invite(invitation: &Invitation) -> Result<ui::Progress> {
    let Invitation {
        login,
        code,
        browser_url,
        device_url,
        open,
        expires_in,
    } = invitation;
    let browser = http::safe_url(browser_url)?;
    http::safe_url(device_url)?;
    ui::title(if *login {
        "Sign in to the Buraq command line"
    } else {
        "One quick check"
    });
    if !login {
        ui::line(ui::dim(
            "Guest uploads are confirmed by a person, so nobody can flood the service.",
        ));
    }
    ui::blank();
    if *open && host::no_browser().is_none() && host::open_browser(&browser) {
        ui::line("Your browser is opening. Enter this code there:");
        ui::blank();
        ui::line(format!("    {}", ui::amber(code)));
        ui::blank();
        ui::line(ui::dim(format!(
            "Didn’t open? Go to {device_url} on any device."
        )));
    } else {
        if let Some(reason) = host::no_browser().filter(|_| *open) {
            ui::line(ui::dim(format!(
                "No browser needed here ({reason}). Use any phone or computer."
            )));
            ui::blank();
        }
        ui::row("open", ui::strong(device_url));
        ui::row("enter", ui::amber(code));
        if ui::interactive() && ui::width() >= 60 {
            ui::blank();
            ui::line(ui::dim("Or scan this, then enter the code:"));
            share::show_qr(browser.as_str());
        }
        if *login {
            ui::blank();
            ui::line(format!(
                "{} {} {}",
                ui::dim("Signed in to the command line on another computer? Run"),
                ui::strong(format!("buraq approve {code}")),
                ui::dim("there.")
            ));
        }
    }
    ui::blank();
    if !ui::interactive() {
        ui::note(format!(
            "Waiting for you. The code works for {}.",
            ui::span(*expires_in)
        ));
    }
    Ok(ui::Progress::spinner(format!(
        "Waiting for you. The code works for {}.",
        ui::span(*expires_in)
    )))
}

fn browser_request(api: &Api, purpose: &str, no_browser: bool) -> Result<Zeroizing<String>> {
    let purpose = if purpose == "login" {
        Purpose::Login
    } else {
        Purpose::Guest
    };
    let request = auth::start(api, purpose)?;
    let invitation = Invitation {
        login: purpose == Purpose::Login,
        device_url: request.device_url.clone(),
        browser_url: request.browser_url.to_string(),
        code: request.code.clone(),
        open: !no_browser,
        expires_in: request.expires_in,
    };
    let _waiting = if env::var_os(WORKER).is_some() {
        let mut out = io::stdout().lock();
        writeln!(out, "INVITE {}", serde_json::to_string(&invitation)?)?;
        out.flush()?;
        ui::Progress::silent()
    } else {
        invite(&invitation)?
    };
    auth::wait(api, &request, &Cancel::new()).map_err(|error| {
        if http::hint(&error).is_some_and(|hint| hint.starts_with("Start again")) {
            hinted(
                "the code ran out before it was approved",
                "Run the command again for a new one.",
            )
        } else {
            error
        }
    })
}

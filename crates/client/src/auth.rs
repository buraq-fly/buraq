// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! Approving in a browser. The service shows a short code; a person enters it on the real
//! website, where passkeys and the person check live, and this client waits for the answer.
//! It signs a client in, or confirms that a person is behind a guest upload.

use crate::{
    Cancel,
    http::{self, Api, hinted},
    session::valid_token,
};
use anyhow::{Context, Result, bail, ensure};
use buraq_protocol::RegisterDeviceRequest;
use reqwest::{StatusCode, Url, header::RETRY_AFTER};
use serde::Deserialize;
use serde_json::json;
use std::{
    thread,
    time::{Duration, Instant},
};
use zeroize::Zeroizing;

const POLL_INTERVAL: Duration = Duration::from_secs(3);

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Purpose {
    /// Sign this client in.
    Login,
    /// Confirm a person is behind a guest upload.
    Guest,
    /// Approve the inbox key of this native client.
    Inbox,
}
impl Purpose {
    fn wire(self) -> &'static str {
        match self {
            Self::Login => "login",
            Self::Guest => "anonymous",
            Self::Inbox => "inbox",
        }
    }
}

/// A started approval: what to show the person, and the secret to wait with.
pub struct Request {
    pub purpose: Purpose,
    /// What the person types or checks.
    pub code: String,
    /// Opens the approval page where the person enters the code.
    pub browser_url: Url,
    /// A short address to type on another device.
    pub device_url: String,
    /// How long the code works, in seconds.
    pub expires_in: u64,
    proof: Zeroizing<String>,
}

#[derive(Deserialize)]
struct Started {
    proof: Zeroizing<String>,
    code: String,
    browser_url: String,
    device_url: Option<String>,
    expires_in: u64,
}

#[derive(Deserialize)]
struct SessionResponse {
    session_token: Zeroizing<String>,
}

/// Asks the service for a code.
pub fn start(api: &Api, purpose: Purpose) -> Result<Request> {
    start_request(api, purpose, None)
}

pub(crate) fn start_inbox(
    api: &Api,
    token: &str,
    device: &RegisterDeviceRequest,
) -> Result<Request> {
    start_request(api, Purpose::Inbox, Some((token, device)))
}

fn start_request(
    api: &Api,
    purpose: Purpose,
    enrollment: Option<(&str, &RegisterDeviceRequest)>,
) -> Result<Request> {
    let mut request = api.http.post(format!("{}/v1/auth/cli/start", api.origin));
    let body = if let Some((token, device)) = enrollment {
        request = request.bearer_auth(token);
        json!({ "purpose": purpose.wire(), "device": device })
    } else {
        json!({ "purpose": purpose.wire() })
    };
    let started: Started =
        http::json(http::send(request.json(&body), false).context("could not start")?)?;
    // These pages open in the person's browser, so they must belong to this service.
    let ours = |raw: &str| -> Result<Url> {
        let url = http::safe_url_from(raw, &api.origin)?;
        ensure!(
            http::same_site(&url, &api.origin),
            "the server asked to open a page on another site"
        );
        Ok(url)
    };
    let browser_url: Url = ours(&started.browser_url)?;
    ensure!(
        (8..=16).contains(&started.code.len())
            && started
                .code
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
            && valid_token(&started.proof)
            && (1..=900).contains(&started.expires_in),
        "the server sent an invalid sign-in request"
    );
    let device_url = started
        .device_url
        .unwrap_or_else(|| browser_url.to_string());
    ours(&device_url)?;
    Ok(Request {
        purpose,
        code: started.code,
        browser_url,
        device_url,
        expires_in: started.expires_in,
        proof: started.proof,
    })
}

/// Waits until the person approves. Returns a session token for [`Purpose::Login`], or the request
/// proof after a guest or inbox approval.
pub fn wait(api: &Api, request: &Request, cancel: &Cancel) -> Result<Zeroizing<String>> {
    let deadline = Instant::now() + Duration::from_secs(request.expires_in);
    let mut delay = POLL_INTERVAL;
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining <= delay {
            nap(remaining, cancel)?;
            break;
        }
        nap(delay, cancel)?;
        let response = api
            .http
            .post(format!("{}/v1/auth/cli/poll", api.origin))
            .bearer_auth(request.proof.as_str())
            .timeout(
                deadline
                    .saturating_duration_since(Instant::now())
                    .min(Duration::from_secs(10)),
            )
            .send();
        let Ok(response) = response else {
            delay = (delay * 2).min(Duration::from_secs(15));
            continue;
        };
        match response.status() {
            StatusCode::ACCEPTED => delay = POLL_INTERVAL,
            StatusCode::NO_CONTENT if request.purpose != Purpose::Login => {
                return Ok(request.proof.clone());
            }
            StatusCode::OK if request.purpose == Purpose::Login => {
                let session: SessionResponse = http::json(response)?;
                ensure!(
                    valid_token(&session.session_token),
                    "the server sent an invalid session"
                );
                return Ok(session.session_token);
            }
            StatusCode::NOT_FOUND => break,
            StatusCode::TOO_MANY_REQUESTS
            | StatusCode::BAD_GATEWAY
            | StatusCode::SERVICE_UNAVAILABLE
            | StatusCode::GATEWAY_TIMEOUT => {
                delay = response
                    .headers()
                    .get(RETRY_AFTER)
                    .and_then(|header| header.to_str().ok()?.parse().ok())
                    .map(Duration::from_secs)
                    .unwrap_or((delay * 2).min(Duration::from_secs(15)))
                    .max(POLL_INTERVAL);
            }
            _ => {
                http::checked(response)?;
                bail!("the server sent an unexpected reply");
            }
        }
    }
    Err(hinted(
        "the code ran out before it was approved",
        "Start again for a new one.",
    ))
}

/// Sleeps, waking early to notice a cancel.
fn nap(time: Duration, cancel: &Cancel) -> Result<()> {
    let until = Instant::now() + time;
    loop {
        cancel.check()?;
        let left = until.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Ok(());
        }
        thread::sleep(left.min(Duration::from_millis(250)));
    }
}

/// A WebAuthn challenge returned by the server for native passkey sign-in or registration
/// (used by Android Credential Manager).
#[derive(Clone, Debug)]
pub struct PasskeyChallenge {
    pub ceremony: String,
    /// Raw JSON for `publicKey` (ready to pass directly to Android Credential Manager).
    pub request_json: String,
}

#[derive(Deserialize)]
struct ChallengeReply {
    ceremony: String,
    options: serde_json::Value,
}

fn extract_public_key_json(options: serde_json::Value) -> Result<String> {
    let inner = options.get("publicKey").cloned().unwrap_or(options);
    Ok(serde_json::to_string(&inner)?)
}

/// Starts native passkey login (discoverable when `username` is `None`).
pub fn passkey_login_start(api: &Api, username: Option<&str>) -> Result<PasskeyChallenge> {
    let body = match username.map(str::trim).filter(|u| !u.is_empty()) {
        Some(u) => json!({ "username": u }),
        None => json!({}),
    };
    let reply: ChallengeReply = http::json(
        http::send(
            api.http
                .post(format!("{}/v1/auth/passkeys/login/options", api.origin))
                .json(&body),
            false,
        )
        .context("could not start passkey sign-in")?,
    )?;
    Ok(PasskeyChallenge {
        ceremony: reply.ceremony,
        request_json: extract_public_key_json(reply.options)?,
    })
}

/// Finishes native passkey login and returns the new opaque session token.
pub fn passkey_login_finish(
    api: &Api,
    ceremony: &str,
    credential_json: &str,
) -> Result<Zeroizing<String>> {
    let credential: serde_json::Value =
        serde_json::from_str(credential_json).context("invalid passkey response")?;
    let body = json!({
        "ceremony": ceremony,
        "credential": credential,
    });
    let session: SessionResponse = http::json(
        http::send(
            api.http
                .post(format!("{}/v1/auth/passkeys/login/verify", api.origin))
                .json(&body),
            false,
        )
        .context("passkey sign-in was not accepted")?,
    )?;
    ensure!(
        valid_token(&session.session_token),
        "the server sent an invalid session"
    );
    Ok(session.session_token)
}

/// Starts native passkey registration for a new account handle.
pub fn passkey_register_start(
    api: &Api,
    username: &str,
    turnstile_token: Option<&str>,
) -> Result<PasskeyChallenge> {
    let mut req = api
        .http
        .post(format!("{}/v1/auth/passkeys/register/options", api.origin))
        .json(&json!({ "username": username.trim() }));
    if let Some(ts) = turnstile_token.filter(|s| !s.is_empty()) {
        req = req.header("cf-turnstile-response", ts);
    }
    let reply: ChallengeReply =
        http::json(http::send(req, false).context("could not start account registration")?)?;
    Ok(PasskeyChallenge {
        ceremony: reply.ceremony,
        request_json: extract_public_key_json(reply.options)?,
    })
}

/// Finishes native passkey registration (or recovery) and returns the new opaque session token.
pub fn passkey_register_finish(
    api: &Api,
    ceremony: &str,
    credential_json: &str,
) -> Result<Zeroizing<String>> {
    let credential: serde_json::Value =
        serde_json::from_str(credential_json).context("invalid passkey response")?;
    let body = json!({
        "ceremony": ceremony,
        "credential": credential,
    });
    let session: SessionResponse = http::json(
        http::send(
            api.http
                .post(format!("{}/v1/auth/passkeys/register/verify", api.origin))
                .json(&body),
            false,
        )
        .context("could not complete passkey registration")?,
    )?;
    ensure!(
        valid_token(&session.session_token),
        "the server sent an invalid session"
    );
    Ok(session.session_token)
}

/// Starts native passkey account recovery with a handle and one-time recovery code.
pub fn passkey_recovery_start(
    api: &Api,
    username: &str,
    recovery_code: &str,
    turnstile_token: Option<&str>,
) -> Result<PasskeyChallenge> {
    let mut req = api
        .http
        .post(format!("{}/v1/auth/recovery/options", api.origin))
        .json(&json!({
            "username": username.trim(),
            "code": recovery_code.trim(),
        }));
    if let Some(ts) = turnstile_token.filter(|s| !s.is_empty()) {
        req = req.header("cf-turnstile-response", ts);
    }
    let reply: ChallengeReply =
        http::json(http::send(req, false).context("could not start account recovery")?)?;
    Ok(PasskeyChallenge {
        ceremony: reply.ceremony,
        request_json: extract_public_key_json(reply.options)?,
    })
}

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
use crate::Cancel;
use anyhow::{Result, anyhow, ensure};
use buraq_protocol::{
    ApiError, ErrorCode, PresignRequest, PresignResponse, PresignedSegment, SegmentSpec,
};
use reqwest::{
    StatusCode, Url,
    blocking::{Client, RequestBuilder, Response},
    dns::{Name, Resolve, Resolving},
    header,
    redirect::Policy,
};
use serde::de::DeserializeOwned;

pub use reqwest::StatusCode as Status;
use std::{
    collections::HashSet,
    io::Read,
    net::IpAddr,
    sync::{Arc, OnceLock},
    time::Duration,
};

static CLIENT: OnceLock<header::HeaderValue> = OnceLock::new();

/// Names this app in every request to the service (`Buraq-Client: <app>/<version>`), so the
/// service can tell an app that fell behind a protocol change to update. Call once, at start.
pub fn identify(app: buraq_protocol::App, version: &str) {
    if let Some(value) = buraq_protocol::ClientId::header_value(app, version)
        .and_then(|v| header::HeaderValue::from_str(&v).ok())
    {
        let _ = CLIENT.set(value);
    }
}

/// The headers every request to the service carries.
pub(crate) fn identity() -> header::HeaderMap {
    let mut headers = header::HeaderMap::new();
    if let Some(value) = CLIENT.get() {
        headers.insert(buraq_protocol::CLIENT_HEADER, value.clone());
    }
    headers
}

#[derive(Debug)]
pub struct ApiFailure {
    pub status: StatusCode,
    code: Option<ErrorCode>,
    needs_verification: bool,
    temporary: bool,
    retry_after: Option<u64>,
    message: String,
    hint: Option<&'static str>,
}
impl std::fmt::Display for ApiFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}
impl std::error::Error for ApiFailure {}

/// A problem with a suggestion attached.
#[derive(Debug)]
pub struct Hinted {
    message: String,
    hint: String,
}
impl std::fmt::Display for Hinted {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}
impl std::error::Error for Hinted {}
pub fn hinted(message: impl Into<String>, hint: impl Into<String>) -> anyhow::Error {
    Hinted {
        message: message.into(),
        hint: hint.into(),
    }
    .into()
}
pub fn hint(error: &anyhow::Error) -> Option<String> {
    error.chain().find_map(|cause| {
        cause
            .downcast_ref::<Hinted>()
            .map(|found| found.hint.clone())
            .or_else(|| cause.downcast_ref::<ApiFailure>()?.hint.map(str::to_owned))
    })
}

pub fn has_status(error: &anyhow::Error, status: StatusCode) -> bool {
    error
        .chain()
        .find_map(|cause| cause.downcast_ref::<ApiFailure>())
        .is_some_and(|failure| failure.status == status)
}

pub(crate) fn has_code(error: &anyhow::Error, code: ErrorCode) -> bool {
    error
        .chain()
        .find_map(|cause| cause.downcast_ref::<ApiFailure>())
        .and_then(|failure| failure.code)
        .is_some_and(|actual| std::mem::discriminant(&actual) == std::mem::discriminant(&code))
}

/// A new account has to show that a person is present before this send.
pub fn needs_verification(error: &anyhow::Error) -> bool {
    error
        .chain()
        .find_map(|cause| cause.downcast_ref::<ApiFailure>())
        .is_some_and(|failure| failure.needs_verification)
}

/// Whether `u` points at this computer.
fn is_local(u: &Url) -> bool {
    match u.host() {
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => IpAddr::V6(ip).to_canonical().is_loopback(),
        Some(url::Host::Domain(host)) => {
            let host = host.trim_end_matches('.');
            host == "localhost" || host.ends_with(".localhost")
        }
        None => false,
    }
}

/// Whether an address can route to the public internet.
fn public_ip(ip: IpAddr) -> bool {
    match ip.to_canonical() {
        IpAddr::V4(ip) => {
            let [a, b, _, _] = ip.octets();
            !(a == 0
                || a >= 224
                || ip.is_loopback()
                || ip.is_private()
                || ip.is_link_local()
                || a == 100 && (64..=127).contains(&b))
        }
        IpAddr::V6(ip) => {
            let [first, second, ..] = ip.segments();
            first & 0xe000 == 0x2000
                && first != 0x2002 // 6to4 carries an IPv4 address
                && !(first == 0x2001 && second < 0x0200) // special-purpose assignments
        }
    }
}

/// Whether `u` names this computer or uses a non-public address.
fn is_private(u: &Url) -> bool {
    is_local(u)
        || match u.host() {
            Some(url::Host::Ipv4(ip)) => !public_ip(ip.into()),
            Some(url::Host::Ipv6(ip)) => ip.to_ipv4_mapped().is_some() || !public_ip(ip.into()),
            _ => false,
        }
}

struct StorageResolver {
    local_server: bool,
    private_server: bool,
}

impl StorageResolver {
    fn new(origin: &str) -> Self {
        let server = Url::parse(origin).ok();
        Self {
            local_server: server.as_ref().is_some_and(is_local),
            private_server: server.as_ref().is_some_and(is_private),
        }
    }

    fn permits(&self, ip: IpAddr) -> bool {
        let canonical = ip.to_canonical();
        self.local_server
            || (self.private_server && !canonical.is_loopback() && !canonical.is_unspecified())
            || public_ip(ip)
    }
}

impl Resolve for StorageResolver {
    fn resolve(&self, name: Name) -> Resolving {
        let host = name.as_str().to_owned();
        let policy = Self { ..*self };
        Box::pin(async move {
            let approved: Vec<_> = tokio::net::lookup_host((host.as_str(), 0))
                .await?
                .filter(|addr| policy.permits(addr.ip()))
                .collect();
            if approved.is_empty() {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "storage host has no permitted addresses",
                )
                .into());
            }
            Ok(Box::new(approved.into_iter()) as reqwest::dns::Addrs)
        })
    }
}

pub fn safe_url(s: &str) -> Result<Url> {
    let u = Url::parse(s).map_err(|_| anyhow!("invalid URL"))?;
    ensure!(
        u.has_host()
            && u.username().is_empty()
            && u.password().is_none()
            && (u.scheme() == "https" || u.scheme() == "http" && is_local(&u)),
        "expected HTTPS or a loopback HTTP URL"
    );
    Ok(u)
}

/// [`safe_url`] for an address a server at `origin` sent. A server on the internet may only send
/// people to HTTPS addresses on the internet, never to this computer, the local network or plain
/// HTTP. A server on the local network may also point there, and a development server on this
/// computer anywhere [`safe_url`] allows.
pub fn safe_url_from(s: &str, origin: &str) -> Result<Url> {
    let u = safe_url(s)?;
    let server = Url::parse(origin).ok();
    let local_server = server.as_ref().is_some_and(is_local);
    let private_server = server.as_ref().is_some_and(is_private);
    ensure!(
        local_server
            || u.scheme() == "https" && !is_local(&u) && (private_server || !is_private(&u)),
        "the server sent an address on this computer or without HTTPS"
    );
    Ok(u)
}

/// Two-label suffixes where sibling subdomains belong to unrelated tenants rather than one site.
fn is_shared_suffix(parent: &str) -> bool {
    let Some((first, last)) = parent.split_once('.') else {
        return true;
    };
    if last.contains('.') {
        return false;
    }
    // Standard country-code second-level domains such as co.uk, com.au, or.jp.
    if last.len() == 2
        && last.bytes().all(|b| b.is_ascii_alphabetic())
        && matches!(
            first.to_ascii_lowercase().as_str(),
            "ac" | "ad"
                | "biz"
                | "co"
                | "com"
                | "ed"
                | "edu"
                | "gen"
                | "go"
                | "gov"
                | "gr"
                | "in"
                | "info"
                | "ltd"
                | "mil"
                | "ne"
                | "net"
                | "nom"
                | "or"
                | "org"
                | "plc"
                | "sch"
                | "web"
        )
    {
        return true;
    }
    matches!(
        parent.to_ascii_lowercase().as_str(),
        "amazonaws.com"
            | "appspot.com"
            | "azurewebsites.net"
            | "cloudfront.net"
            | "ddns.net"
            | "duckdns.org"
            | "eu.org"
            | "firebaseapp.com"
            | "fly.dev"
            | "github.io"
            | "gitlab.io"
            | "herokuapp.com"
            | "netlify.app"
            | "ngrok-free.app"
            | "ngrok.io"
            | "onrender.com"
            | "pages.dev"
            | "r2.dev"
            | "railway.app"
            | "run.app"
            | "trycloudflare.com"
            | "ts.net"
            | "vercel.app"
            | "web.app"
            | "workers.dev"
    )
}

/// Whether `u` belongs to the same service as the API at `origin`: the same host, or a host under
/// the API host's parent domain (`app.example.com` for `api.example.com`). Pages the person is
/// sent to, such as sign-in approval, must not lead to some other site.
pub fn same_site(u: &Url, origin: &str) -> bool {
    let Ok(api) = Url::parse(origin) else {
        return false;
    };
    let (Some(host), Some(api_host)) = (u.host_str(), api.host_str()) else {
        return false;
    };
    if host.eq_ignore_ascii_case(api_host) || is_local(u) && is_local(&api) {
        return true;
    }
    if !matches!(api.host(), Some(url::Host::Domain(_))) {
        return false;
    }
    api_host
        .split_once('.')
        .map(|(_, parent)| parent)
        .filter(|parent| parent.contains('.') && !is_shared_suffix(parent))
        .is_some_and(|parent| {
            host.len() > parent.len() + 1
                && host[host.len() - parent.len()..].eq_ignore_ascii_case(parent)
                && host.as_bytes()[host.len() - parent.len() - 1] == b'.'
        })
}

/// Follows at most three redirects, each to an address [`safe_url_from`] accepts for `origin`.
pub fn redirect_policy(origin: &str) -> Policy {
    let origin = origin.to_owned();
    Policy::custom(move |attempt| {
        if attempt.previous().len() > 3 {
            attempt.error("too many redirects")
        } else if safe_url_from(attempt.url().as_str(), &origin).is_ok() {
            attempt.follow()
        } else {
            attempt.stop()
        }
    })
}
pub fn origin(s: &str) -> Result<String> {
    let u = safe_url(s)?;
    ensure!(
        u.path() == "/" && u.query().is_none() && u.fragment().is_none(),
        "server must be an origin"
    );
    Ok(u.origin().ascii_serialization())
}
/// Map a named Buraq virtual host while keeping single-origin installations working.
fn sibling_origin(origin: &str, from: &str, to: &str) -> Result<Option<String>> {
    let mut url = safe_url(origin)?;
    let Some(base) = url.host_str().and_then(|host| host.strip_prefix(from)) else {
        return Ok(None);
    };
    let sibling = format!("{to}{base}");
    url.set_host(Some(&sibling))?;
    Ok(Some(url.origin().ascii_serialization()))
}

#[derive(serde::Deserialize)]
struct Addresses {
    api: String,
    share: String,
}
/// Deployments whose hosts are not named `api.` and `s.` publish both addresses.
fn published(origin: &str) -> Option<Addresses> {
    let url = safe_url(origin).ok()?;
    if url.scheme() != "https" {
        return None;
    }
    let client = Client::builder()
        .use_preconfigured_tls(crate::tls::config())
        .default_headers(identity())
        .redirect(Policy::none())
        .timeout(Duration::from_secs(5))
        .build()
        .ok()?;
    let reply = client
        .get(format!("{origin}/.well-known/buraq.json"))
        .send()
        .ok()?
        .error_for_status()
        .ok()?;
    let found: Addresses = json(reply).ok()?;
    // An address published over HTTPS must itself be HTTPS on the internet.
    let checked = |address: &str| {
        safe_url_from(address, origin).ok()?;
        self::origin(address).ok()
    };
    Some(Addresses {
        api: checked(&found.api)?,
        share: checked(&found.share)?,
    })
}
/// Where links for this API are opened.
pub fn share_origin(api: &str) -> Result<String> {
    Ok(match sibling_origin(api, "api.", "s.")? {
        Some(share) => share,
        None => published(api).map_or_else(|| api.to_owned(), |found| found.share),
    })
}
/// The API behind a link's host.
pub fn api_origin(share: &str) -> Result<String> {
    Ok(match sibling_origin(share, "s.", "api.")? {
        Some(api) => api,
        None => published(share).map_or_else(|| share.to_owned(), |found| found.api),
    })
}

#[derive(Clone)]
pub struct Api {
    pub http: Client,
    pub(crate) storage: reqwest::Client,
    /// Uploads to storage. Has no read timeout: see [`Api::new`].
    pub(crate) storage_upload: reqwest::Client,
    pub(crate) transfer_api: reqwest::Client,
    pub(crate) sse_async: reqwest::Client,
    pub(crate) runtime: &'static tokio::runtime::Runtime,
    pub sse: Client,
    pub origin: String,
}
impl Api {
    pub fn new(origin: String) -> Result<Self> {
        fn client(seconds: u64) -> Result<Client> {
            Ok(Client::builder()
                .use_preconfigured_tls(crate::tls::config())
                .default_headers(identity())
                .redirect(Policy::none())
                .tcp_nodelay(true)
                .tcp_keepalive(Duration::from_secs(12))
                .pool_idle_timeout(Duration::from_secs(15))
                .connect_timeout(Duration::from_secs(10))
                .timeout(Duration::from_secs(seconds))
                .build()?)
        }
        static RUNTIME: std::sync::OnceLock<std::io::Result<tokio::runtime::Runtime>> =
            std::sync::OnceLock::new();
        let runtime = RUNTIME
            .get_or_init(|| {
                tokio::runtime::Builder::new_multi_thread()
                    .worker_threads(crate::host::budget().runtime_threads)
                    .enable_all()
                    .build()
            })
            .as_ref()
            .map_err(|e| anyhow!("starting transfer runtime: {e}"))?;
        let unbounded_client = || {
            reqwest::Client::builder()
                .use_preconfigured_tls(crate::tls::config())
                .redirect(Policy::none())
                .tcp_nodelay(true)
                .connect_timeout(Duration::from_secs(10))
                .tcp_keepalive(Duration::from_secs(10))
                .tcp_keepalive_interval(Duration::from_secs(5))
                .tcp_keepalive_retries(3)
                .pool_idle_timeout(Duration::from_secs(20))
                .pool_max_idle_per_host(12)
        };
        let transfer_client = || unbounded_client().read_timeout(Duration::from_secs(45));
        // Proxies can resolve addresses themselves. Storage connects to the approved answers
        // directly and keeps the original hostname for TLS and the signed URL.
        let storage = transfer_client()
            .no_proxy()
            .dns_resolver(Arc::new(StorageResolver::new(&origin)))
            .build()?;
        // A read timeout also counts the whole time a request body is being sent, from the
        // start of the request until the reply arrives. On an upload that is a hard limit on
        // each piece: a piece that needs longer than that on a slow or shared connection is
        // cut off and sent again from the start, every time. Uploads watch their own progress
        // in `upload_body` instead.
        let storage_upload = unbounded_client()
            .no_proxy()
            .dns_resolver(Arc::new(StorageResolver::new(&origin)))
            .build()?;
        let transfer_api = transfer_client().default_headers(identity()).build()?;
        // No total request timeout on SSE: per-chunk 35s heartbeat timeouts run in events.rs.
        let sse_async = reqwest::Client::builder()
            .use_preconfigured_tls(crate::tls::config())
            .default_headers(identity())
            .redirect(Policy::none())
            .connect_timeout(Duration::from_secs(10))
            .tcp_keepalive(Duration::from_secs(12))
            .tcp_keepalive_interval(Duration::from_secs(5))
            .tcp_keepalive_retries(3)
            .pool_max_idle_per_host(0)
            .build()?;
        let sse = Client::builder()
            .use_preconfigured_tls(crate::tls::config())
            .default_headers(identity())
            .redirect(Policy::none())
            .connect_timeout(Duration::from_secs(10))
            .timeout(None)
            .tcp_keepalive(Duration::from_secs(20))
            .build()?;
        Ok(Self {
            runtime,
            storage,
            storage_upload,
            transfer_api,
            sse_async,
            http: client(15)?,
            sse,
            origin,
        })
    }
    pub fn host(&self) -> &str {
        self.origin
            .split_once("://")
            .map_or(self.origin.as_str(), |(_, host)| host)
    }
    pub fn root(&self) -> String {
        format!("{}/v1/transfers", self.origin)
    }
    pub fn transfer(&self, id: &str) -> String {
        format!("{}/{id}", self.root())
    }
    /// Best-effort close of a download session once finished or explicitly cancelled.
    pub fn finish_session(&self, id: &str, token: &str) {
        let url = format!("{}/sessions/current", self.transfer(id));
        let client = self.transfer_api.clone();
        let token = token.to_owned();
        self.runtime.block_on(async move {
            let _ = client
                .delete(&url)
                .bearer_auth(&token)
                .timeout(Duration::from_secs(5))
                .send()
                .await;
        });
    }
    pub fn presign_batch(
        &self,
        id: &str,
        indices: &[u16],
        token: &str,
        download: bool,
        specs: &[SegmentSpec],
    ) -> Result<Vec<PresignedSegment>> {
        let max_batch = if download { 8 } else { 6 };
        ensure!(
            !indices.is_empty() && indices.len() <= max_batch,
            "invalid presign batch size"
        );
        let route = if download {
            "download-presign"
        } else {
            "presign"
        };
        let req = self
            .http
            .post(format!("{}/segments/{route}", self.transfer(id)))
            .bearer_auth(token)
            .json(&PresignRequest {
                segment_indices: indices.to_vec(),
            });
        let data: PresignResponse = json(send(req, false)?)?;
        ensure!(
            data.segments.len() == indices.len(),
            "unexpected presign batch"
        );
        let expected: HashSet<u16> = indices.iter().copied().collect();
        let mut seen = HashSet::with_capacity(indices.len());
        for seg in &data.segments {
            ensure!(
                expected.contains(&seg.segment_index) && seen.insert(seg.segment_index),
                "unexpected segment in presign batch"
            );
            let spec = specs
                .get(seg.segment_index as usize)
                .ok_or_else(|| anyhow!("server segment layout mismatch"))?;
            ensure!(
                seg.ciphertext_len == spec.ciphertext_len,
                "server segment layout mismatch"
            );
            safe_url_from(&seg.url, &self.origin)?;
        }
        Ok(data.segments)
    }
    pub fn presign(
        &self,
        id: &str,
        n: u16,
        token: &str,
        download: bool,
        specs: &[SegmentSpec],
    ) -> Result<PresignedSegment> {
        let mut batch = self.presign_batch(id, &[n], token, download, specs)?;
        batch
            .pop()
            .ok_or_else(|| anyhow!("unexpected presign batch"))
    }
}

/// What anyone sees for a link that cannot be downloaded. It never says whether the link expired,
/// was closed or ran out of downloads; the server answers all of them alike.
pub const LINK_NOT_FOUND: &str = "we couldn’t find a transfer at this link. Check that you have the whole link, or ask the sender for a new one";

/// What happened, and what the person can do about it.
fn explain(
    status: StatusCode,
    code: Option<ErrorCode>,
    retry_after: Option<u64>,
) -> (String, Option<&'static str>) {
    let soon = retry_after.map_or_else(
        || "in a moment".into(),
        |secs| {
            if secs >= 3600 {
                let hours = secs.div_ceil(3600);
                format!("in about {hours} hour{}", if hours == 1 { "" } else { "s" })
            } else {
                format!("in {secs}s")
            }
        },
    );
    let (text, hint) = match (status, code) {
        (StatusCode::TOO_MANY_REQUESTS, Some(ErrorCode::TransferBusy)) => {
            return (format!("this link is busy. Try again {soon}"), None);
        }
        // Older servers said why a link ended. Say only that it cannot be found, like for any other.
        (StatusCode::GONE, Some(ErrorCode::QuotaExceeded)) => (LINK_NOT_FOUND, None),
        (_, Some(ErrorCode::DownloadRetryLimit)) => (
            "this download reached its retry limit",
            Some("Ask the sender for a new link."),
        ),
        (StatusCode::TOO_MANY_REQUESTS, Some(ErrorCode::QuotaExceeded)) => (
            "you’ve reached one of your plan limits (quota_exceeded)",
            Some(
                "Close links you no longer need with `buraq list`, or try again later.\n`buraq whoami` shows what is left.",
            ),
        ),
        (StatusCode::TOO_MANY_REQUESTS, _) => {
            return (
                format!("that was too many requests at once. Try again {soon}"),
                None,
            );
        }
        (StatusCode::SERVICE_UNAVAILABLE, Some(ErrorCode::Busy)) => {
            return (
                format!("Buraq is very busy right now. Try again {soon}"),
                None,
            );
        }
        (StatusCode::SERVICE_UNAVAILABLE, Some(ErrorCode::AnonymousPaused)) => (
            "guest uploads are paused right now (anonymous_paused)",
            Some("Try again later, or sign in with `buraq login`."),
        ),
        (StatusCode::SERVICE_UNAVAILABLE, Some(ErrorCode::FreePaused)) => (
            "free uploads are paused right now (free_paused)",
            Some("Nothing is wrong with your account. Try again later."),
        ),
        (StatusCode::FORBIDDEN, Some(ErrorCode::VerificationRequired)) => (
            "new accounts confirm each send in a browser (verification_required)",
            None,
        ),
        (StatusCode::FORBIDDEN, Some(ErrorCode::Forbidden)) => (
            "this network is not allowed to do that right now (forbidden)",
            Some("Signing in with `buraq login` may help."),
        ),
        (_, Some(ErrorCode::ProRequired)) => (
            "Delivering to someone else's inbox comes with Pro. Every account can deliver to its own devices.",
            Some("Use `--to self`, or see Pro with `buraq upgrade`."),
        ),
        (_, Some(ErrorCode::DeviceLimitReached)) => (
            "Your inbox device list is full.",
            Some("Revoke an unused device, then try again."),
        ),
        (_, Some(ErrorCode::DeliveryLimitReached)) => {
            ("This link has reached its recipient limit.", None)
        }
        (_, Some(ErrorCode::InboxFull)) => ("This inbox cannot accept this delivery.", None),
        (_, Some(ErrorCode::ClientOutdated)) => (
            "this version of Buraq is older than the service supports",
            Some(
                "Update to the newest version, then try again. In a terminal, `buraq update` does it.",
            ),
        ),
        (_, Some(ErrorCode::InvalidEnvelope)) => (
            "that is more than your plan allows (invalid_envelope)",
            Some(
                "Try a smaller selection, a shorter --expires, or fewer --max-downloads.\n`buraq whoami` shows your limits.",
            ),
        ),
        (StatusCode::NOT_FOUND, _) => (
            "this transfer has ended, or never existed (not_found)",
            None,
        ),
        (status, code) => {
            let label = code
                .and_then(|c| serde_json::to_value(c).ok())
                .and_then(|v| v.as_str().map(str::to_owned));
            return (
                format!(
                    "the server said no: HTTP {} ({})",
                    status.as_u16(),
                    label.as_deref().unwrap_or("request failed")
                ),
                status
                    .is_server_error()
                    .then_some("This is probably temporary. Try again in a moment."),
            );
        }
    };
    (text.into(), hint)
}

/// Why a request never got an answer. Never includes the URL, which can hold credentials.
fn unreachable(error: &reqwest::Error) -> anyhow::Error {
    let message = if error.is_timeout() {
        "the server took too long to answer"
    } else if error.is_connect() {
        "couldn’t reach the server"
    } else {
        "the connection was interrupted"
    };
    connection_error(message)
}

#[derive(Debug)]
struct Interrupted;
impl std::fmt::Display for Interrupted {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("connection interrupted")
    }
}
impl std::error::Error for Interrupted {}

fn connection_error(message: &str) -> anyhow::Error {
    anyhow::Error::new(Interrupted).context(message.to_owned())
}

pub(crate) fn is_temporary(error: &anyhow::Error) -> bool {
    error.chain().any(|c| c.is::<Interrupted>())
        || error
            .chain()
            .find_map(|c| c.downcast_ref::<ApiFailure>())
            .is_some_and(|e| e.temporary)
}

pub(crate) fn patient<T>(cancel: &Cancel, work: impl FnMut() -> Result<T>) -> Result<T> {
    patient_with(cancel, || {}, work)
}

pub(crate) fn patient_with<T>(
    cancel: &Cancel,
    mut on_retry: impl FnMut(),
    mut work: impl FnMut() -> Result<T>,
) -> Result<T> {
    let mut delay = 1;
    loop {
        cancel.check()?;
        match work() {
            Err(error) if is_temporary(&error) => {
                on_retry();
                let server = error
                    .chain()
                    .find_map(|c| c.downcast_ref::<ApiFailure>())
                    .and_then(|f| f.retry_after);
                let jitter = u64::from(rand_core::RngCore::next_u32(&mut rand_core::OsRng))
                    % (1 + delay / 4);
                cancel.wait(server.unwrap_or((delay + jitter).min(30)).min(86400))?;
                delay = (delay * 2).min(30);
            }
            result => return result,
        }
    }
}

// Strip URLs from HTTP errors, which may otherwise expose presigned credentials.
pub fn checked(response: Response) -> Result<Response> {
    let status = response.status();
    if status.is_success() {
        return Ok(response);
    }
    let retry_after = response
        .headers()
        .get(header::RETRY_AFTER)
        .and_then(|h| h.to_str().ok()?.parse::<u64>().ok());
    let code = json::<ApiError>(response).ok().map(|e| e.code);
    Err(failure(status, code, retry_after))
}
fn failure(status: StatusCode, code: Option<ErrorCode>, retry_after: Option<u64>) -> anyhow::Error {
    let temporary =
        status.is_server_error() || matches!(code, Some(ErrorCode::RateLimited | ErrorCode::Busy));
    let needs_verification = matches!(code, Some(ErrorCode::VerificationRequired));
    let (message, hint) = explain(status, code, retry_after);
    ApiFailure {
        status,
        code,
        needs_verification,
        temporary,
        retry_after,
        message,
        hint,
    }
    .into()
}
pub fn send(request: RequestBuilder, retry: bool) -> Result<Response> {
    send_unless(&Cancel::new(), request, retry)
}

/// [`send`], whose waits between tries end at once when `cancel` is flipped.
pub fn send_unless(cancel: &Cancel, request: RequestBuilder, retry: bool) -> Result<Response> {
    for attempt in 0..4 {
        cancel.check()?;
        let result = request
            .try_clone()
            .ok_or_else(|| anyhow!("request is not replayable"))?
            .send();
        match result {
            Ok(r) if retry && attempt < 3 && matches!(r.status().as_u16(), 502..=504) => {
                let delay = r
                    .headers()
                    .get(header::RETRY_AFTER)
                    .and_then(|h| h.to_str().ok()?.parse::<u64>().ok())
                    .unwrap_or(1 << attempt);
                cancel.wait(delay.clamp(1, 60))?;
            }
            Ok(r) if retry && attempt < 3 && r.status() == StatusCode::TOO_MANY_REQUESTS => {
                let status = r.status();
                let retry_after = r
                    .headers()
                    .get(header::RETRY_AFTER)
                    .and_then(|h| h.to_str().ok()?.parse::<u64>().ok());
                let code = json::<ApiError>(r).ok().map(|e| e.code);
                if matches!(
                    code,
                    Some(ErrorCode::QuotaExceeded | ErrorCode::DownloadRetryLimit)
                ) {
                    return Err(failure(status, code, retry_after));
                }
                let delay = retry_after.unwrap_or(20);
                cancel.wait(delay.clamp(1, 60))?;
            }
            Err(_) if retry && attempt < 3 => cancel.wait(1 << attempt)?,
            Ok(r) => return checked(r),
            Err(error) => return Err(unreachable(&error)),
        }
    }
    unreachable!()
}
pub fn json<T: DeserializeOwned>(r: Response) -> Result<T> {
    json_bounded(r, 128 * 1024)
}

pub fn json_bounded<T: DeserializeOwned>(r: Response, max_bytes: usize) -> Result<T> {
    let mut buf = zeroize::Zeroizing::new(Vec::new());
    r.take((max_bytes as u64).saturating_add(1))
        .read_to_end(&mut buf)
        .map_err(|_| connection_error("reading server response failed"))?;
    ensure!(buf.len() <= max_bytes, "server response too large");
    serde_json::from_slice(&buf).map_err(|_| anyhow!("invalid server response"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn storage_resolver_keeps_only_approved_addresses() {
        let public = StorageResolver::new("https://api.example");
        let first = [
            "8.8.8.8",
            "10.0.0.5",
            "::ffff:127.0.0.1",
            "100.64.0.1",
            "169.254.1.2",
            "fd00::5",
            "2606:4700::1111",
        ];
        let allowed: Vec<_> = first
            .into_iter()
            .filter(|addr| public.permits(addr.parse().unwrap()))
            .collect();
        assert_eq!(allowed, ["8.8.8.8", "2606:4700::1111"]);
        assert!(!public.permits("192.168.0.7".parse().unwrap()));
        let dev = StorageResolver::new("http://localhost:8000");
        assert!(dev.permits("127.0.0.1".parse().unwrap()));
    }

    #[test]
    fn url_and_origin_validation() {
        assert_eq!(
            origin("https://buraq.example").unwrap(),
            "https://buraq.example"
        );
        assert_eq!(
            origin("https://buraq.example/").unwrap(),
            "https://buraq.example"
        );
        assert_eq!(
            origin("http://127.0.0.1:3000").unwrap(),
            "http://127.0.0.1:3000"
        );
        assert_eq!(origin("http://[::1]:3000/").unwrap(), "http://[::1]:3000");
        assert_eq!(
            origin("http://localhost:3000").unwrap(),
            "http://localhost:3000"
        );

        let internet = "https://api.buraq.example";
        assert!(safe_url_from("https://storage.example/x?sig=1", internet).is_ok());
        for bad in [
            "http://127.0.0.1:9000/x",
            "https://127.0.0.1/x",
            "https://localhost/x",
            "http://localhost/x",
            "https://[::1]/x",
            "https://0.0.0.0/x",
            "https://x.localhost/x",
            "https://192.168.1.1/x",
            "https://169.254.169.254/x",
            "https://[fe80::1]/x",
            "https://[::ffff:127.0.0.1]/x",
        ] {
            assert!(safe_url_from(bad, internet).is_err(), "{bad}");
        }
        assert!(safe_url_from("http://127.0.0.1:9000/x", "http://localhost:3000").is_ok());
        assert!(safe_url_from("https://10.0.0.5/x", "https://10.0.0.2").is_ok());
        assert!(safe_url_from("https://127.0.0.1/x", "https://10.0.0.2").is_err());

        let at = |u: &str, o: &str| same_site(&Url::parse(u).unwrap(), o);
        assert!(at("https://app.buraq.example/approve", internet));
        assert!(at(
            "https://staging-app.buraq.fly/a",
            "https://staging-api.buraq.fly"
        ));
        assert!(at("https://api.buraq.example/a", internet));
        assert!(at("https://buraq.example/a", "https://buraq.example"));
        assert!(at("http://localhost:5173/a", "http://127.0.0.1:3000"));
        assert!(!at("https://evil.example/a", internet));
        assert!(!at("https://notburaq.example/a", internet));
        assert!(!at("https://buraq.example.evil/a", internet));
        assert!(!at("https://other.example/a", "https://buraq.example"));
        assert!(!at("https://example/a", "https://api.example"));
        // Sibling tenants on shared multi-label suffixes are never same-site, while exact hosts
        // and private subdomains beneath them remain allowed.
        assert!(!at("https://evil.co.uk/a", "https://buraq.co.uk"));
        assert!(!at("https://evil.fly.dev/a", "https://buraq.fly.dev"));
        assert!(!at("https://evil.pages.dev/a", "https://buraq.pages.dev"));
        assert!(at("https://buraq.fly.dev/a", "https://buraq.fly.dev"));
        assert!(at("https://app.buraq.co.uk/a", "https://api.buraq.co.uk"));

        for bad in [
            "http://buraq.example",
            "https://user:pass@buraq.example",
            "https://user@buraq.example",
            "https://buraq.example/path",
            "https://buraq.example/?q=1",
            "https://buraq.example/#frag",
            "ftp://buraq.example",
            "not-a-url",
        ] {
            assert!(origin(bad).is_err(), "expected rejection for {bad}");
        }
    }

    #[test]
    fn errors_say_what_happened_and_what_to_do() {
        let text = |status, code, retry| explain(status, Some(code), retry);
        let (busy, _) = text(
            StatusCode::TOO_MANY_REQUESTS,
            ErrorCode::TransferBusy,
            Some(20),
        );
        assert!(busy.contains("busy") && busy.contains("20s"));
        let (resting, _) = text(
            StatusCode::TOO_MANY_REQUESTS,
            ErrorCode::TransferBusy,
            Some(5 * 3600 + 10),
        );
        assert!(resting.contains("busy") && resting.contains("6 hours"));

        let (paused, hint) = text(
            StatusCode::SERVICE_UNAVAILABLE,
            ErrorCode::AnonymousPaused,
            None,
        );
        assert!(paused.contains("anonymous_paused"));
        assert!(hint.unwrap().contains("buraq login"));

        // An older server's "out of downloads" reads like any link that is not found.
        let (gone, _) = text(StatusCode::GONE, ErrorCode::QuotaExceeded, None);
        assert_eq!(gone, LINK_NOT_FOUND);
        assert!(!gone.contains("limit"));

        let (quota, hint) = text(
            StatusCode::TOO_MANY_REQUESTS,
            ErrorCode::QuotaExceeded,
            None,
        );
        assert!(quota.contains("quota_exceeded") && hint.unwrap().contains("buraq list"));

        let (forbidden, _) = text(StatusCode::FORBIDDEN, ErrorCode::Forbidden, None);
        assert!(forbidden.contains("forbidden"));

        let (outdated, hint) = text(
            StatusCode::UPGRADE_REQUIRED,
            ErrorCode::ClientOutdated,
            None,
        );
        assert!(outdated.contains("older than the service supports"));
        assert!(hint.is_some_and(|h| h.contains("buraq update")));

        let wrapped = hinted("no", "try yes").context("outer");
        assert_eq!(super::hint(&wrapped).as_deref(), Some("try yes"));
    }

    #[test]
    fn named_hosts_map_without_a_request() {
        assert_eq!(
            share_origin("https://api.b.example").unwrap(),
            "https://s.b.example"
        );
        assert_eq!(
            api_origin("https://s.b.example").unwrap(),
            "https://api.b.example"
        );
        assert_eq!(
            share_origin("http://127.0.0.1:9").unwrap(),
            "http://127.0.0.1:9"
        );
    }
}

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! How an app names itself to the service.
//!
//! Every request from a Buraq app carries `Buraq-Client: <app>/<version>`, such as
//! `cli/1.0.0` or `web/1.0.0-rc.4`. The service compares the version with the oldest one it still
//! supports and answers anything older with [`crate::ErrorCode::ClientOutdated`] (HTTP 426), so an
//! app that fell behind a protocol change says "update" instead of failing in a confusing way.
//! Requests without the header are served as before.

use semver::Version;

/// The request header, lower case as HTTP/2 sends it.
pub const CLIENT_HEADER: &str = "buraq-client";

/// The longest header value accepted. Longer values are ignored, not parsed.
const MAX_HEADER_LEN: usize = 64;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum App {
    Cli,
    Desktop,
    Web,
    Android,
}

impl App {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Cli => "cli",
            Self::Desktop => "desktop",
            Self::Web => "web",
            Self::Android => "android",
        }
    }

    fn parse(name: &str) -> Option<Self> {
        match name {
            "cli" => Some(Self::Cli),
            "desktop" => Some(Self::Desktop),
            "web" => Some(Self::Web),
            "android" => Some(Self::Android),
            _ => None,
        }
    }
}

/// An app and its version, as named in the `Buraq-Client` header.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ClientId {
    pub app: App,
    pub version: Version,
}

impl ClientId {
    /// The header value for `app` at `version`. `version` must be a semantic version.
    pub fn header_value(app: App, version: &str) -> Option<String> {
        let version = Version::parse(version).ok()?;
        let value = format!("{}/{version}", app.as_str());
        (value.len() <= MAX_HEADER_LEN).then_some(value)
    }

    /// Reads a header value. Anything malformed is `None`, which the service treats like an
    /// absent header.
    pub fn parse(value: &str) -> Option<Self> {
        if value.len() > MAX_HEADER_LEN {
            return None;
        }
        let (app, version) = value.split_once('/')?;
        Some(Self {
            app: App::parse(app)?,
            version: Version::parse(version).ok()?,
        })
    }

    /// Whether this client is at least `minimum`. Pre-releases count as older than their
    /// release, so `1.0.0-rc.9` comes before `1.0.0`.
    pub fn supported(&self, minimum: &Version) -> bool {
        self.version >= *minimum
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_every_app() {
        for app in [App::Cli, App::Desktop, App::Web, App::Android] {
            let value = ClientId::header_value(app, "1.0.0-rc.4").unwrap();
            let id = ClientId::parse(&value).unwrap();
            assert_eq!(id.app, app);
            assert_eq!(id.version, Version::parse("1.0.0-rc.4").unwrap());
        }
    }

    #[test]
    fn ignores_anything_malformed() {
        for bad in [
            "",
            "cli",
            "cli/",
            "/1.0.0",
            "phone/1.0.0",
            "cli/1.0",
            "cli/v1.0.0",
            "CLI/1.0.0",
            "cli/1.0.0/extra",
            &format!("cli/1.0.0-{}", "a".repeat(80)),
        ] {
            assert!(ClientId::parse(bad).is_none(), "{bad}");
        }
        assert!(ClientId::header_value(App::Cli, "not a version").is_none());
    }

    #[test]
    fn orders_release_candidates_before_their_release() {
        let at = |v: &str| ClientId::parse(&format!("cli/{v}")).unwrap();
        let minimum = Version::parse("1.0.0-rc.4").unwrap();
        assert!(!at("1.0.0-rc.3").supported(&minimum));
        assert!(at("1.0.0-rc.4").supported(&minimum));
        assert!(at("1.0.0-rc.10").supported(&minimum));
        assert!(at("1.0.0").supported(&minimum));
        assert!(!at("0.9.9").supported(&Version::parse("1.0.0").unwrap()));
        assert!(!at("1.0.0-rc.9").supported(&Version::parse("1.0.0").unwrap()));
    }
}

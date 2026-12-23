// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
use crate::{
    http, links,
    receive::Link,
    saved_links::{Recovery, SavedLinks, Snapshot},
    state::{StateDir, now},
};
use anyhow::{Context, Result, ensure};
use buraq_crypto_core::vault;
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

const FORMAT: &str = "buraq-links";
const MAX_BYTES: usize = 4_000_000;
/// The file holds the key to every link in it and can be guessed at offline. Older backups with a
/// shorter passphrase still open.
const MIN_PASSPHRASE: usize = 8;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub id: String,
    #[serde(alias = "link")]
    pub url: Zeroizing<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token: Option<Zeroizing<String>>,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub expires: u64,
    pub size: Option<u64>,
    pub created: Option<u64>,
    pub max_downloads: Option<u16>,
    pub downloads_remaining: Option<u16>,
    #[serde(default)]
    pub locked: bool,
}

#[derive(Deserialize)]
struct Incoming {
    version: u8,
    format: Option<String>,
    account: Option<String>,
    origin: Option<String>,
    links: Vec<serde_json::Value>,
}

#[derive(Serialize)]
struct Outgoing<'a> {
    version: u8,
    format: &'static str,
    account: Option<&'a str>,
    origin: &'a str,
    links: Vec<Entry>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Outcome {
    Restored,
    Existing,
    Invalid,
    Ended,
}

impl Entry {
    fn matches(&self, share: &str) -> bool {
        self.name.len() <= 1024
            && self.token.as_ref().is_none_or(|token| {
                !token.is_empty()
                    && token.len() <= 512
                    && token.bytes().all(|byte| byte.is_ascii_graphic())
            })
            && Link::parse(&self.url).is_ok_and(|link| link.matches(&self.id, share))
    }
}

pub fn export(
    state: &StateDir,
    api_origin: &str,
    account: Option<&str>,
    snapshot: Snapshot,
    passphrase: &str,
) -> Result<Vec<u8>> {
    ensure!(!snapshot.locked, "Unlock saved links to back them up.");
    ensure!(
        passphrase.chars().count() >= MIN_PASSPHRASE,
        "Use a passphrase of at least {MIN_PASSPHRASE} characters."
    );
    let share = http::share_origin(api_origin)?;
    let mut entries: Vec<_> = snapshot.recovered.into_values().collect();
    for (id, url) in snapshot.links {
        if let Some(record) = state.load(&id)? {
            entries.push(Entry {
                id,
                url,
                token: Some(record.manage_token),
                name: record.name,
                expires: record.expires.saturating_mul(1000),
                size: Some(record.size),
                created: Some(record.created.saturating_mul(1000)),
                max_downloads: None,
                downloads_remaining: None,
                locked: record.locked,
            });
        }
    }
    entries.retain(|entry| entry.matches(&share));
    let plain = Zeroizing::new(serde_json::to_vec(&Outgoing {
        format: FORMAT,
        version: 1,
        account,
        origin: &share,
        links: entries,
    })?);
    let bytes = vault::seal(&plain, passphrase.as_bytes(), &mut rand_core::OsRng)?;
    ensure!(bytes.len() <= MAX_BYTES, "This links backup is too large.");
    Ok(bytes)
}

pub fn restore(
    saved: &SavedLinks<'_>,
    bytes: &[u8],
    passphrase: &str,
    api_origin: &str,
    account: impl FnOnce() -> Result<Option<String>>,
) -> Result<Vec<Outcome>> {
    ensure!(bytes.len() <= MAX_BYTES, "This links backup is too large.");
    let plain = vault::open(bytes, passphrase.as_bytes())
        .map_err(|_| anyhow::anyhow!("That passphrase did not open this backup."))?;
    let incoming: Incoming =
        serde_json::from_slice(&plain).context("This backup file is damaged.")?;
    let share = http::share_origin(api_origin)?;
    ensure!(
        incoming.version == 1
            && (incoming.format.as_deref() == Some(FORMAT)
                || incoming.format.is_none() && incoming.origin.is_some()),
        "This is not a supported links backup."
    );
    ensure!(
        incoming
            .origin
            .as_deref()
            .is_none_or(|origin| origin == share),
        "This backup belongs to a different Buraq service."
    );
    if let Some(owner) = incoming.account {
        ensure!(
            account()?.is_none_or(|here| here == owner),
            "Sign in to the account that made this backup, or restore while signed out."
        );
    }
    let mut entries = Vec::new();
    let mut results = Vec::with_capacity(incoming.links.len());
    let now_ms = now().saturating_mul(1000);
    for raw in incoming.links {
        let Ok(entry) = serde_json::from_value::<Entry>(raw) else {
            results.push(Outcome::Invalid);
            continue;
        };
        if !entry.matches(&share) {
            results.push(Outcome::Invalid);
        } else if entry.expires != 0 && entry.expires <= now_ms {
            results.push(Outcome::Ended);
        } else {
            results.push(Outcome::Restored);
            entries.push(entry);
        }
    }
    let mut written = saved.recover(&entries)?.into_iter();
    for result in &mut results {
        if *result == Outcome::Restored && written.next() == Some(Recovery::Existing) {
            *result = Outcome::Existing;
        }
    }
    Ok(results)
}

/// A recovered entry can close only the transfer named by its validated URL and management token.
pub fn remove_recovered(saved: &SavedLinks<'_>, api_origin: &str, entry: &Entry) -> Result<()> {
    ensure!(
        entry.matches(&http::share_origin(api_origin)?),
        "Invalid recovered link."
    );
    if let Some(token) = &entry.token {
        links::close_remote(api_origin, &entry.id, token)?;
    }
    saved.forget_recovered(&entry.id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use buraq_crypto_core::{MasterKey, new_transfer_id};
    use rand_core::OsRng;
    use serde_json::json;

    const ORIGIN: &str = "https://api.example.com";
    const PASS: &str = "test backup passphrase";

    #[test]
    fn web_and_legacy_android_backups_recover_and_round_trip_without_replacing_links() {
        let share = http::share_origin(ORIGIN).unwrap();
        let id = String::from(new_transfer_id(&mut OsRng).unwrap());
        let other = String::from(new_transfer_id(&mut OsRng).unwrap());
        let key = MasterKey::generate(&mut OsRng).unwrap().fragment();
        let key = key.as_str();
        let different = MasterKey::generate(&mut OsRng).unwrap().fragment();
        let different = different.as_str();
        let url = format!("{share}/t/{id}#{key}");
        let other_url = format!("{share}/t/{other}#{key}");
        let web = json!({
            "format": "buraq-links", "version": 1, "account": "ayan",
            "links": [
                {"id": id, "url": url, "token": "test-manage-token", "name": "photo.jpg",
                    "expires": (now() + 3600) * 1000, "size": 42, "maxDownloads": 3, "downloadsRemaining": 2},
                {"id": other, "url": url, "token": "unused", "name": "Wrong ID"},
                {"id": other, "url": format!("https://other.example/t/{other}#{key}"), "name": "Wrong origin"}
            ]
        });
        let web = vault::seal(
            &serde_json::to_vec(&web).unwrap(),
            PASS.as_bytes(),
            &mut OsRng,
        )
        .unwrap();
        let dir = tempfile::tempdir().unwrap();
        let state = StateDir::open_at(dir.path().join("state")).unwrap();
        let saved = SavedLinks::new(&state);
        assert!(restore(&saved, &web, PASS, ORIGIN, || Ok(Some("different".into()))).is_err());
        assert!(saved.snapshot(None).unwrap().recovered.is_empty());
        assert_eq!(
            restore(&saved, &web, PASS, ORIGIN, || Ok(Some("ayan".into()))).unwrap(),
            [Outcome::Restored, Outcome::Invalid, Outcome::Invalid]
        );
        let old_android = json!({
            "version": 1, "origin": share, "account": null,
            "links": [
                {"id": id, "link": format!("{share}/t/{id}#{different}")},
                {"id": other, "link": other_url}
            ]
        });
        let old_android = vault::seal(
            &serde_json::to_vec(&old_android).unwrap(),
            PASS.as_bytes(),
            &mut OsRng,
        )
        .unwrap();
        assert_eq!(
            restore(&saved, &old_android, PASS, ORIGIN, || Ok(None)).unwrap(),
            [Outcome::Existing, Outcome::Restored]
        );
        let recovered = saved.snapshot(None).unwrap().recovered;
        assert_eq!(recovered[&id].url.as_str(), url);
        assert_eq!(
            recovered[&id].token.as_ref().unwrap().as_str(),
            "test-manage-token"
        );
        assert_eq!(recovered[&id].downloads_remaining, Some(2));
        assert_eq!(recovered[&other].url.as_str(), other_url);
        assert!(recovered[&other].token.is_none());

        for short in ["", "1234", "sevench", "éééé"] {
            assert!(export(&state, ORIGIN, None, saved.snapshot(None).unwrap(), short).is_err());
        }
        let exported = export(&state, ORIGIN, None, saved.snapshot(None).unwrap(), PASS).unwrap();
        let body: serde_json::Value =
            serde_json::from_slice(&vault::open(&exported, PASS.as_bytes()).unwrap()).unwrap();
        assert_eq!(body["format"], "buraq-links");
        assert_eq!(body["version"], 1);
        assert_eq!(body["links"].as_array().unwrap().len(), 2);
        let fresh_dir = tempfile::tempdir().unwrap();
        let fresh = StateDir::open_at(fresh_dir.path().join("state")).unwrap();
        let fresh = SavedLinks::new(&fresh);
        assert_eq!(
            restore(&fresh, &exported, PASS, ORIGIN, || Ok(None)).unwrap(),
            [Outcome::Restored, Outcome::Restored]
        );
        assert_eq!(
            fresh.snapshot(None).unwrap().recovered[&id].url.as_str(),
            url
        );
    }
}

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! Verified contacts for the inbox. People compare a safety number out of band; once they match,
//! this client remembers ("pins") the device keys it was computed from. Deliveries then seal only
//! to pinned devices, and incoming deliveries can be shown as coming from a verified device.
//!
//! Pins stay on this device, per server and signed-in account. The server never sees them, so it
//! cannot quietly change what was verified.
use crate::{
    http::{self, Api},
    session,
    state::StateDir,
};
use anyhow::{Context, Result, ensure};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use buraq_crypto_core::inbox::DeviceKey;
use buraq_crypto_core::verify::{pin_changes, safety_number};
use buraq_protocol::{ContactDevice, ContactKeysRequest, ContactKeysResponse, InboxItem};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, io::Read, io::Write, path::PathBuf};

/// The keys someone was verified with.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Pin {
    pub handle: String,
    /// Base64URL-unpadded X25519 public keys.
    pub keys: Vec<String>,
    pub verified_unix: u64,
}

impl Pin {
    pub fn key_bytes(&self) -> Vec<DeviceKey> {
        self.keys
            .iter()
            .filter_map(|k| decode_key(k).ok())
            .collect()
    }
}

#[derive(Default, Serialize, Deserialize)]
struct Store {
    /// Own account id, then contact account id.
    accounts: BTreeMap<String, BTreeMap<String, Pin>>,
    /// Own handle, then the account it named when contacts were verified under it. Handles never
    /// change hands while their account exists, so another account behind the same handle later
    /// means the service is not describing the account these pins belong to.
    #[serde(default)]
    owners: BTreeMap<String, String>,
}

fn path(state: &StateDir, origin: &str) -> PathBuf {
    state
        .0
        .join(format!("inbox-verified-{:x}.json", Sha256::digest(origin)))
}

fn load(state: &StateDir, origin: &str) -> Result<Store> {
    session::check_state_dir(state)?;
    let path = path(state, origin);
    let Some(file) = session::open_private(&path)? else {
        return Ok(Store::default());
    };
    ensure!(
        file.metadata()?.len() <= 1 << 20,
        "invalid verified contacts file"
    );
    serde_json::from_reader(file.take((1 << 20) + 1)).map_err(|_| {
        http::hinted(
            "the list of people you verified here is damaged",
            format!(
                "Nothing was sent. Move {} aside and verify your contacts again.",
                path.display()
            ),
        )
    })
}

fn save(state: &StateDir, origin: &str, store: &Store) -> Result<()> {
    let mut tmp = tempfile::NamedTempFile::new_in(&state.0)?;
    #[cfg(windows)]
    crate::win::make_private(tmp.path(), false)?;
    tmp.write_all(&serde_json::to_vec(store)?)?;
    tmp.as_file().sync_all()?;
    tmp.persist(path(state, origin))?;
    Ok(())
}

pub fn decode_key(raw: &str) -> Result<DeviceKey> {
    buraq_crypto_core::inbox::decode_public_key(raw)
        .map_err(|_| anyhow::anyhow!("invalid device key"))
}

/// Pins for everyone this account verified on this device, keyed by contact account id.
pub fn pins(state: &StateDir, origin: &str, me: &str) -> Result<BTreeMap<String, Pin>> {
    Ok(load(state, origin)?.accounts.remove(me).unwrap_or_default())
}

/// Fails when contacts were verified here under `my_handle` for another account than `me`.
/// Also checks pre-owner-map self-pins left by earlier versions.
fn check_owner(store: &Store, me: &str, my_handle: &str) -> Result<()> {
    let lower = my_handle.to_ascii_lowercase();
    let owner = store.owners.get(&lower).map(String::as_str).or_else(|| {
        store.accounts.iter().find_map(|(account_id, pins)| {
            pins.get(account_id)
                .filter(|pin| pin.handle.eq_ignore_ascii_case(my_handle))
                .map(|_| account_id.as_str())
        })
    });
    if let Some(owner) = owner {
        ensure!(
            owner.eq_ignore_ascii_case(me),
            "the service now names a different account for @{my_handle} than when you verified contacts here. Nothing was sent. If you deleted that account and made a new one with the same handle, verify your contacts again after moving aside the inbox-verified files in your Buraq folder"
        );
    }
    Ok(())
}

/// Backfills `owners` for upgraded stores that already hold verified contacts for `me`.
fn remember_owner_if_pinned(
    state: &StateDir,
    origin: &str,
    store: &mut Store,
    me: &str,
    my_handle: &str,
) -> Result<()> {
    let lower = my_handle.to_ascii_lowercase();
    if store.owners.contains_key(&lower) || store.accounts.get(me).is_none_or(BTreeMap::is_empty) {
        return Ok(());
    }
    let _lock = session::lock_session(state, &format!("verify:{origin}"))?;
    let mut latest = load(state, origin)?;
    check_owner(&latest, me, my_handle)?;
    if !latest.owners.contains_key(&lower) && latest.accounts.get(me).is_some_and(|p| !p.is_empty())
    {
        latest.owners.insert(lower, me.to_owned());
        save(state, origin, &latest)?;
        *store = latest;
    }
    Ok(())
}

/// Every pin of the signed-in account `me` (handle `my_handle`, both as the service gave them),
/// as delivery planning reads them.
pub fn pinned(
    state: &StateDir,
    origin: &str,
    me: &str,
    my_handle: &str,
) -> Result<Vec<buraq_crypto_core::verify::Pinned>> {
    let mut store = load(state, origin)?;
    check_owner(&store, me, my_handle)?;
    remember_owner_if_pinned(state, origin, &mut store, me, my_handle)?;
    Ok(to_pinned(store.accounts.remove(me).unwrap_or_default()))
}

pub fn to_pinned(pins: BTreeMap<String, Pin>) -> Vec<buraq_crypto_core::verify::Pinned> {
    pins.into_iter()
        .map(|(account_id, pin)| buraq_crypto_core::verify::Pinned {
            keys: pin.key_bytes(),
            account_id,
            handle: pin.handle,
        })
        .collect()
}

pub fn forget(state: &StateDir, origin: &str, me: &str, contact: &str) -> Result<bool> {
    let _lock = session::lock_session(state, &format!("verify:{origin}"))?;
    let mut store = load(state, origin)?;
    let removed = store
        .accounts
        .get_mut(me)
        .and_then(|pins| pins.remove(contact))
        .is_some();
    if removed {
        save(state, origin, &store)?;
    }
    Ok(removed)
}

/// Asks the server for someone's current device keys. `404` means there is no relationship
/// that allows it yet, which reads the same as an unknown handle.
pub fn contact_keys(api: &Api, token: &str, handle: &str) -> Result<ContactKeysResponse> {
    let handle = handle.trim().trim_start_matches('@');
    http::json(http::send(
        api.http
            .post(format!("{}/v1/inbox/keys", api.origin))
            .bearer_auth(token)
            .json(&ContactKeysRequest {
                handle: handle.into(),
            }),
        false,
    )?)
}

/// Everything needed to compare numbers with someone, and to pin them afterwards.
#[derive(Clone, Debug, Serialize)]
pub struct Verification {
    pub me: String,
    pub my_handle: String,
    pub handle: String,
    pub account_id: String,
    /// Sixty digits. Show as twelve groups of five.
    pub safety_number: String,
    pub devices: Vec<ContactDevice>,
    pub my_devices: Vec<ContactDevice>,
    pub own: bool,
    pub pinned: Option<Pin>,
    /// Devices added and removed since the pin, when there is one.
    pub added: Vec<String>,
    pub removed: Vec<String>,
}

fn keys_of(devices: &[ContactDevice]) -> Result<Vec<DeviceKey>> {
    devices.iter().map(|d| decode_key(&d.public_key)).collect()
}

pub fn prepare(api: &Api, token: &str, state: &StateDir, handle: &str) -> Result<Verification> {
    let profile: serde_json::Value = http::json(http::send(
        api.http
            .get(format!("{}/v1/me", api.origin))
            .bearer_auth(token),
        false,
    )?)?;
    let me = profile["account_id"]
        .as_str()
        .context("missing account identity")?
        .to_owned();
    let my_handle = profile["username"]
        .as_str()
        .context("missing handle")?
        .to_owned();
    let wanted = if handle == "self" {
        my_handle.as_str()
    } else {
        handle.trim().trim_start_matches('@')
    };
    let mut store = load(state, &api.origin)?;
    check_owner(&store, &me, &my_handle)?;
    remember_owner_if_pinned(state, &api.origin, &mut store, &me, &my_handle)?;
    let theirs = contact_keys(api, token, wanted)?;
    ensure!(
        theirs.handle.eq_ignore_ascii_case(wanted),
        "the service answered for @{} instead of @{wanted}",
        theirs.handle
    );
    let own = theirs.account_id == me;
    ensure!(
        own == theirs.handle.eq_ignore_ascii_case(&my_handle),
        "the service gave a different account for @{}",
        theirs.handle
    );
    let mine = if own {
        theirs.clone()
    } else {
        contact_keys(api, token, &my_handle)?
    };
    ensure!(
        mine.account_id == me && mine.handle.eq_ignore_ascii_case(&my_handle),
        "the service gave a different account for you"
    );
    // A number that leaves out this device's own key would not describe what senders seal to.
    if let Some(device) = crate::inbox::InboxDevice::load(state, api)?
        && device.account_id == me
    {
        let here = URL_SAFE_NO_PAD.encode(device.public());
        ensure!(
            mine.devices.iter().any(|d| d.public_key == here),
            "this device's inbox key is missing from your devices on the service. Open your inbox here to add it again, then verify"
        );
    }
    let pinned = store
        .accounts
        .remove(&me)
        .unwrap_or_default()
        .remove(&theirs.account_id);
    build(me, my_handle, theirs, mine, pinned)
}

fn build(
    me: String,
    my_handle: String,
    theirs: ContactKeysResponse,
    mine: ContactKeysResponse,
    pinned: Option<Pin>,
) -> Result<Verification> {
    let account = uuid_bytes(&theirs.account_id)?;
    let my_account = uuid_bytes(&me)?;
    let their_keys = keys_of(&theirs.devices)?;
    let my_keys = keys_of(&mine.devices)?;
    let number = safety_number(&my_account, &my_keys, &account, &their_keys);
    let changes = pinned
        .as_ref()
        .map(|pin| pin_changes(&pin.key_bytes(), &their_keys))
        .unwrap_or_default();
    let encode = |keys: Vec<DeviceKey>| keys.iter().map(|k| URL_SAFE_NO_PAD.encode(k)).collect();
    Ok(Verification {
        own: theirs.account_id == me,
        me,
        my_handle,
        handle: theirs.handle,
        account_id: theirs.account_id,
        safety_number: number,
        devices: theirs.devices,
        my_devices: mine.devices,
        pinned,
        added: encode(changes.added),
        removed: encode(changes.removed),
    })
}

/// Pins the keys a matching safety number was computed from.
pub fn confirm(state: &StateDir, origin: &str, v: &Verification) -> Result<Pin> {
    let _lock = session::lock_session(state, &format!("verify:{origin}"))?;
    let mut store = load(state, origin)?;
    let pin = Pin {
        handle: v.handle.clone(),
        keys: v.devices.iter().map(|d| d.public_key.clone()).collect(),
        verified_unix: std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0),
    };
    check_owner(&store, &v.me, &v.my_handle)?;
    store
        .owners
        .insert(v.my_handle.to_ascii_lowercase(), v.me.clone());
    store
        .accounts
        .entry(v.me.clone())
        .or_default()
        .insert(v.account_id.clone(), pin.clone());
    save(state, origin, &store)?;
    Ok(pin)
}

pub use buraq_crypto_core::verify::SenderTrust;

/// `confirmed` is whether the envelope opened in authenticated mode for `item.sender_device_key`.
/// `pins` are every pin of the account the inbox belongs to ([`to_pinned`]).
pub fn sender_trust(
    item: &InboxItem,
    confirmed: bool,
    pins: &[buraq_crypto_core::verify::Pinned],
) -> SenderTrust {
    let sender = item
        .sender_device_key
        .as_deref()
        .and_then(|k| decode_key(k).ok());
    buraq_crypto_core::verify::delivery_trust(
        pins,
        &item.sender_account_id,
        &item.sender_handle,
        sender.as_ref(),
        confirmed,
    )
}

fn uuid_bytes(text: &str) -> Result<[u8; 16]> {
    buraq_protocol::uuid_bytes(text).context("invalid account id")
}

#[cfg(test)]
mod tests {
    use super::*;
    use buraq_crypto_core::inbox::DeviceKeyPair;
    use buraq_protocol::ClientKind;
    #[cfg(unix)]
    use std::fs;

    fn key(seed: u8) -> DeviceKey {
        *DeviceKeyPair::from_secret([seed; 32]).public()
    }

    fn device(key: DeviceKey) -> ContactDevice {
        ContactDevice {
            device_id: "d".into(),
            public_key: URL_SAFE_NO_PAD.encode(key),
            label: "Laptop".into(),
            client_kind: ClientKind::Desktop,
            created_unix: 0,
        }
    }

    fn private_dir() -> (tempfile::TempDir, StateDir) {
        let tmp = tempfile::tempdir().unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(tmp.path(), fs::Permissions::from_mode(0o700)).unwrap();
        }
        let state = StateDir(tmp.path().into());
        (tmp, state)
    }

    #[test]
    fn pins_and_reports_new_devices() {
        let (_tmp, state) = private_dir();
        let me = "11111111-2222-3333-4444-555555555555".to_string();
        let them = "99999999-2222-3333-4444-555555555555".to_string();
        let contact = |keys: &[DeviceKey]| ContactKeysResponse {
            handle: "maya".into(),
            account_id: them.clone(),
            devices: keys.iter().map(|k| device(*k)).collect(),
        };
        let mine = ContactKeysResponse {
            handle: "ayan".into(),
            account_id: me.clone(),
            devices: vec![device(key(3))],
        };
        let first = build(
            me.clone(),
            "ayan".into(),
            contact(&[key(7)]),
            mine.clone(),
            None,
        )
        .unwrap();
        assert_eq!(first.safety_number.len(), 60);
        confirm(&state, "https://api.test", &first).unwrap();
        let pinned = pins(&state, "https://api.test", &me).unwrap();
        assert_eq!(pinned[&them].keys.len(), 1);
        assert!(pins(&state, "https://other.test", &me).unwrap().is_empty());

        let later = build(
            me.clone(),
            "ayan".into(),
            contact(&[key(7), key(8)]),
            mine,
            pinned.get(&them).cloned(),
        )
        .unwrap();
        assert_eq!(later.added, vec![URL_SAFE_NO_PAD.encode(key(8))]);
        assert_ne!(later.safety_number, first.safety_number);
        assert!(forget(&state, "https://api.test", &me, &them).unwrap());
        assert!(pins(&state, "https://api.test", &me).unwrap().is_empty());

        // The service naming another account for the same own handle stops everything.
        let other = "77777777-2222-3333-4444-555555555555";
        assert!(super::pinned(&state, "https://api.test", &me, "Ayan").is_ok());
        assert!(super::pinned(&state, "https://api.test", other, "ayan").is_err());
        assert!(super::pinned(&state, "https://api.test", other, "sam").is_ok());
    }

    #[cfg(unix)]
    #[test]
    fn refuses_pins_that_are_not_private() {
        use std::os::unix::fs::PermissionsExt;
        let (tmp, state) = private_dir();
        let me = "11111111-2222-3333-4444-555555555555";
        let file = path(&state, "https://api.test");
        fs::write(&file, b"{\"accounts\":{}}").unwrap();
        fs::set_permissions(&file, fs::Permissions::from_mode(0o600)).unwrap();
        assert!(super::pinned(&state, "https://api.test", me, "ayan").is_ok());
        fs::set_permissions(&file, fs::Permissions::from_mode(0o644)).unwrap();
        assert!(super::pinned(&state, "https://api.test", me, "ayan").is_err());
        fs::remove_file(&file).unwrap();
        let elsewhere = tmp.path().join("elsewhere.json");
        fs::write(&elsewhere, b"{\"accounts\":{}}").unwrap();
        fs::set_permissions(&elsewhere, fs::Permissions::from_mode(0o600)).unwrap();
        std::os::unix::fs::symlink(&elsewhere, &file).unwrap();
        assert!(super::pinned(&state, "https://api.test", me, "ayan").is_err());
        fs::remove_file(&file).unwrap();
        let dangling = tmp.path().join("does-not-exist.json");
        std::os::unix::fs::symlink(&dangling, &file).unwrap();
        assert!(super::pinned(&state, "https://api.test", me, "ayan").is_err());
        fs::remove_file(&file).unwrap();
        fs::write(&file, b"not json").unwrap();
        fs::set_permissions(&file, fs::Permissions::from_mode(0o600)).unwrap();
        assert!(super::pinned(&state, "https://api.test", me, "ayan").is_err());
    }

    #[test]
    fn backfills_owner_for_upgraded_pin_store() {
        let (_tmp, state) = private_dir();
        let me = "11111111-2222-3333-4444-555555555555";
        let other = "77777777-2222-3333-4444-555555555555";
        let them = "99999999-2222-3333-4444-555555555555";
        // Simulate a pre-rc.5 store with verified contacts and an empty owners map.
        let mut legacy = Store::default();
        legacy.accounts.entry(me.into()).or_default().insert(
            them.into(),
            Pin {
                handle: "maya".into(),
                keys: vec![URL_SAFE_NO_PAD.encode(key(7))],
                verified_unix: 1,
            },
        );
        save(&state, "https://api.test", &legacy).unwrap();
        // First read under the real owner backfills `owners`.
        assert_eq!(
            super::pinned(&state, "https://api.test", me, "ayan")
                .unwrap()
                .len(),
            1
        );
        // Any later attempt by the service to name another account for @ayan fails closed.
        assert!(super::pinned(&state, "https://api.test", other, "ayan").is_err());

        // A pre-rc.5 self-pin under `me` also blocks another account immediately, even before backfill.
        let (_tmp2, state2) = private_dir();
        let mut self_pinned = Store::default();
        self_pinned.accounts.entry(me.into()).or_default().insert(
            me.into(),
            Pin {
                handle: "ayan".into(),
                keys: vec![URL_SAFE_NO_PAD.encode(key(3))],
                verified_unix: 1,
            },
        );
        save(&state2, "https://api.test", &self_pinned).unwrap();
        assert!(super::pinned(&state2, "https://api.test", other, "ayan").is_err());
    }
}

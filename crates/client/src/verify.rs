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
use std::{collections::BTreeMap, fs, io::Read, io::Write, path::PathBuf};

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
}

fn path(state: &StateDir, origin: &str) -> PathBuf {
    state
        .0
        .join(format!("inbox-verified-{:x}.json", Sha256::digest(origin)))
}

fn load(state: &StateDir, origin: &str) -> Result<Store> {
    session::check_state_dir(state)?;
    let path = path(state, origin);
    if !path.try_exists()? {
        return Ok(Store::default());
    }
    let meta = fs::symlink_metadata(&path)?;
    ensure!(
        meta.is_file() && meta.len() <= 1 << 20,
        "invalid verified contacts file"
    );
    Ok(serde_json::from_reader(
        fs::File::open(path)?.take((1 << 20) + 1),
    )?)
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
        handle
    };
    let theirs = contact_keys(api, token, wanted)?;
    let own = theirs.account_id == me;
    let mine = if own {
        theirs.clone()
    } else {
        contact_keys(api, token, &my_handle)?
    };
    let pinned = pins(state, &api.origin, &me)?.remove(&theirs.account_id);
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
pub fn sender_trust(
    item: &InboxItem,
    confirmed: bool,
    pins: &BTreeMap<String, Pin>,
) -> SenderTrust {
    let pinned = pins.get(&item.sender_account_id).map(Pin::key_bytes);
    let sender = item
        .sender_device_key
        .as_deref()
        .and_then(|k| decode_key(k).ok());
    buraq_crypto_core::verify::sender_trust(pinned.as_deref(), sender.as_ref(), confirmed)
}

fn uuid_bytes(text: &str) -> Result<[u8; 16]> {
    let compact: String = text.chars().filter(|c| *c != '-').collect();
    ensure!(
        compact.len() == 32 && compact.is_ascii(),
        "invalid account id"
    );
    let mut raw = [0; 16];
    for (i, b) in raw.iter_mut().enumerate() {
        *b = u8::from_str_radix(&compact[i * 2..i * 2 + 2], 16)?;
    }
    Ok(raw)
}

#[cfg(test)]
mod tests {
    use super::*;
    use buraq_crypto_core::inbox::DeviceKeyPair;
    use buraq_protocol::ClientKind;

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
    }
}

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! Direct delivery keeps transfer keys on recipient devices. The API sees only sealed keys.
use crate::{
    Cancel, auth,
    http::{self, Api},
    saved_links::SavedLinks,
    session,
    state::StateDir,
};
use anyhow::{Context, Result, ensure};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use buraq_crypto_core::{
    inbox::{self, DeviceKeyPair, EnvelopeContext, InboxKey},
    open_transfer, open_transfer_with_root_key,
};
use buraq_protocol::*;
use rand_core::OsRng;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{Read, Write},
    path::PathBuf,
};
use zeroize::Zeroizing;

#[derive(Serialize, Deserialize)]
struct StoredDevice {
    account_id: String,
    device_id: String,
    file_key: bool,
    sealed: Vec<u8>,
}
pub struct InboxDevice {
    pub account_id: String,
    pub device_id: String,
    keys: DeviceKeyPair,
}
fn path(state: &StateDir, origin: &str) -> PathBuf {
    state
        .0
        .join(format!("inbox-device-{:x}.json", Sha256::digest(origin)))
}
/// Where another account's key waits while a different account uses this inbox here.
fn parked(state: &StateDir, origin: &str, account: &str) -> PathBuf {
    state.0.join(format!(
        "inbox-device-{:x}-{:x}.json",
        Sha256::digest(origin),
        Sha256::digest(account)
    ))
}
fn aad(origin: &str, account: &str) -> Vec<u8> {
    format!("buraq/v1/inbox/device:{origin}:{account}").into_bytes()
}
impl InboxDevice {
    pub fn load(state: &StateDir, api: &Api) -> Result<Option<Self>> {
        session::check_state_dir(state)?;
        let path = path(state, &api.origin);
        let Some(file) = session::open_private(&path).context("invalid inbox device file")? else {
            return Ok(None);
        };
        ensure!(file.metadata()?.len() <= 4096, "invalid inbox device file");
        let stored: StoredDevice = serde_json::from_reader(file.take(4097))?;
        let raw = SavedLinks::new(state).unwrap_device(
            stored.file_key,
            &stored.sealed,
            &aad(&api.origin, &stored.account_id),
        )?;
        let keys = DeviceKeyPair::from_secret(raw.as_slice().try_into()?);
        Ok(Some(Self {
            account_id: stored.account_id,
            device_id: stored.device_id,
            keys,
        }))
    }
    /// Loads the inbox device belonging to `account_id` for `api.origin`, parking any previous
    /// account's device keypair and restoring a previously parked keypair for `account_id`.
    /// Returns `Ok(None)` when `account_id` has not enrolled this device yet.
    pub fn load_for_account(state: &StateDir, api: &Api, account_id: &str) -> Result<Option<Self>> {
        let _lock = session::lock_session(state, &format!("inbox:{}", api.origin))?;
        let active_path = path(state, &api.origin);
        let current = Self::load(state, api)?;
        if let Some(device) = current {
            if device.account_id == account_id {
                return Ok((!device.device_id.is_empty()).then_some(device));
            }
            let _ = fs::rename(&active_path, parked(state, &api.origin, &device.account_id));
        }
        let waiting = parked(state, &api.origin, account_id);
        if waiting.exists() {
            fs::rename(&waiting, &active_path)?;
            let restored = Self::load(state, api)?;
            return Ok(restored.filter(|d| d.account_id == account_id && !d.device_id.is_empty()));
        }
        Ok(None)
    }
    /// Clears a confirmed-revoked server registration for `account_id` while preserving the
    /// local keypair in case it is re-enrolled, so callers immediately offer re-enrollment.
    pub fn clear_revoked_registration(
        state: &StateDir,
        api: &Api,
        account_id: &str,
        revoked_device_id: &str,
    ) -> Result<()> {
        let _lock = session::lock_session(state, &format!("inbox:{}", api.origin))?;
        let active_path = path(state, &api.origin);
        let Some(file) = session::open_private(&active_path)? else {
            return Ok(());
        };
        let mut stored: StoredDevice = serde_json::from_reader(file.take(4097))?;
        if stored.account_id == account_id && stored.device_id == revoked_device_id {
            stored.device_id.clear();
            let mut tmp = tempfile::NamedTempFile::new_in(&state.0)?;
            #[cfg(windows)]
            crate::win::make_private(tmp.path(), false)?;
            tmp.write_all(&serde_json::to_vec(&stored)?)?;
            tmp.as_file().sync_all()?;
            tmp.persist(&active_path)?;
        }
        Ok(())
    }
    /// Reuse a registered key, or ask the person to approve its enrollment in a browser.
    pub fn ensure_registered(
        api: &Api,
        state: &StateDir,
        token: &str,
        kind: ClientKind,
        label: &str,
        approve: impl FnOnce(&auth::Request) -> Result<()>,
        cancel: &Cancel,
    ) -> Result<Self> {
        let _lock = session::lock_session(state, &format!("inbox:{}", api.origin))?;
        let profile: serde_json::Value = get(api, token, "/v1/me")?;
        let account = profile["account_id"]
            .as_str()
            .context("missing account identity")?;
        let mut previous = Self::load(state, api)?;
        // Signing out keeps the key. Another account signing in here parks it, so neither
        // account's earlier messages become unreadable on this device.
        if let Some(device) = previous.as_ref()
            && device.account_id != account
        {
            fs::rename(
                path(state, &api.origin),
                parked(state, &api.origin, &device.account_id),
            )?;
            previous = None;
        }
        let waiting = parked(state, &api.origin, account);
        if previous.is_none() && waiting.exists() {
            fs::rename(&waiting, path(state, &api.origin))?;
            previous = Self::load(state, api)?;
        }
        if let Some(device) = previous.as_ref()
            && device.account_id == account
            && !device.device_id.is_empty()
            && find_device(api, token, &device.keys)?.as_deref() == Some(device.device_id.as_str())
        {
            return Ok(previous.expect("checked previous device"));
        }
        let keys = match previous {
            Some(device) if device.account_id == account => device.keys,
            _ => DeviceKeyPair::generate(&mut OsRng)?,
        };
        let (file_key, sealed) =
            SavedLinks::new(state).wrap_device(keys.secret(), &aad(&api.origin, account))?;
        // Persist the secret before registration. A retry reuses the same public key if the reply is lost.
        let mut stored = StoredDevice {
            account_id: account.into(),
            device_id: String::new(),
            file_key,
            sealed,
        };
        let save = |stored: &StoredDevice| -> Result<()> {
            let mut tmp = tempfile::NamedTempFile::new_in(&state.0)?;
            #[cfg(windows)]
            crate::win::make_private(tmp.path(), false)?;
            tmp.write_all(&serde_json::to_vec(stored)?)?;
            tmp.as_file().sync_all()?;
            tmp.persist(path(state, &api.origin))?;
            Ok(())
        };
        save(&stored)?;
        let device_id = match find_device(api, token, &keys)? {
            Some(id) => id,
            None => {
                let request = auth::start_inbox(
                    api,
                    token,
                    &RegisterDeviceRequest {
                        public_key: URL_SAFE_NO_PAD.encode(keys.public()),
                        label: label.into(),
                        client_kind: kind,
                    },
                )?;
                approve(&request)?;
                auth::wait(api, &request, cancel)?;
                find_device(api, token, &keys)?.context("the approved inbox device is missing")?
            }
        };
        stored.device_id.clone_from(&device_id);
        save(&stored)?;
        Ok(Self {
            account_id: account.into(),
            device_id,
            keys,
        })
    }

    /// Prepares (or reuses) this device's sealed inbox keypair and asks the server for a fresh
    /// WebAuthn passkey challenge so mobile apps can enroll directly via Credential Manager.
    /// Returns `Ok(None)` if this device is already registered on the account.
    pub fn begin_native_passkey_enrollment(
        api: &Api,
        state: &StateDir,
        token: &str,
        kind: ClientKind,
        label: &str,
    ) -> Result<Option<auth::PasskeyChallenge>> {
        let _lock = session::lock_session(state, &format!("inbox:{}", api.origin))?;
        let profile: serde_json::Value = get(api, token, "/v1/me")?;
        let account = profile["account_id"]
            .as_str()
            .context("missing account identity")?;
        let mut previous = Self::load(state, api)?;
        if let Some(device) = previous.as_ref()
            && device.account_id != account
        {
            fs::rename(
                path(state, &api.origin),
                parked(state, &api.origin, &device.account_id),
            )?;
            previous = None;
        }
        let waiting = parked(state, &api.origin, account);
        if previous.is_none() && waiting.exists() {
            fs::rename(&waiting, path(state, &api.origin))?;
            previous = Self::load(state, api)?;
        }
        if let Some(device) = previous.as_ref()
            && device.account_id == account
            && !device.device_id.is_empty()
            && find_device(api, token, &device.keys)?.as_deref() == Some(device.device_id.as_str())
        {
            return Ok(None);
        }
        let keys = match previous {
            Some(device) if device.account_id == account => device.keys,
            _ => DeviceKeyPair::generate(&mut OsRng)?,
        };
        let (file_key, sealed) =
            SavedLinks::new(state).wrap_device(keys.secret(), &aad(&api.origin, account))?;
        let mut stored = StoredDevice {
            account_id: account.into(),
            device_id: String::new(),
            file_key,
            sealed,
        };
        let save = |stored: &StoredDevice| -> Result<()> {
            let mut tmp = tempfile::NamedTempFile::new_in(&state.0)?;
            #[cfg(windows)]
            crate::win::make_private(tmp.path(), false)?;
            tmp.write_all(&serde_json::to_vec(stored)?)?;
            tmp.as_file().sync_all()?;
            tmp.persist(path(state, &api.origin))?;
            Ok(())
        };
        if let Some(existing_id) = find_device(api, token, &keys)? {
            stored.device_id = existing_id;
            save(&stored)?;
            return Ok(None);
        }
        save(&stored)?;

        #[derive(Deserialize)]
        struct ChallengeReply {
            ceremony: String,
            options: serde_json::Value,
        }
        let reply: ChallengeReply = http::json(
            http::send(
                api.http
                    .post(format!("{}/v1/inbox/devices/options", api.origin))
                    .bearer_auth(token)
                    .json(&RegisterDeviceRequest {
                        public_key: URL_SAFE_NO_PAD.encode(keys.public()),
                        label: label.into(),
                        client_kind: kind,
                    }),
                false,
            )
            .context("could not start inbox enrollment")?,
        )?;
        let inner = reply
            .options
            .get("publicKey")
            .cloned()
            .unwrap_or(reply.options);
        Ok(Some(auth::PasskeyChallenge {
            ceremony: reply.ceremony,
            request_json: serde_json::to_string(&inner)?,
        }))
    }

    /// Completes native passkey inbox enrollment with the Credential Manager assertion JSON and
    /// persists the server-assigned `device_id`.
    pub fn finish_native_passkey_enrollment(
        api: &Api,
        state: &StateDir,
        token: &str,
        ceremony: &str,
        credential_json: &str,
    ) -> Result<Self> {
        let _lock = session::lock_session(state, &format!("inbox:{}", api.origin))?;
        let credential: serde_json::Value =
            serde_json::from_str(credential_json).context("invalid passkey response")?;
        let registered: RegisterDeviceResponse = http::json(
            http::send(
                api.http
                    .post(format!("{}/v1/inbox/devices/verify", api.origin))
                    .bearer_auth(token)
                    .json(&serde_json::json!({
                        "ceremony": ceremony,
                        "credential": credential,
                    })),
                false,
            )
            .context("could not finish inbox enrollment")?,
        )?;
        let device = Self::load(state, api)?.context("inbox device key missing")?;
        let (file_key, sealed) = SavedLinks::new(state)
            .wrap_device(device.keys.secret(), &aad(&api.origin, &device.account_id))?;
        let stored = StoredDevice {
            account_id: device.account_id.clone(),
            device_id: registered.device_id.clone(),
            file_key,
            sealed,
        };
        let mut tmp = tempfile::NamedTempFile::new_in(&state.0)?;
        #[cfg(windows)]
        crate::win::make_private(tmp.path(), false)?;
        tmp.write_all(&serde_json::to_vec(&stored)?)?;
        tmp.as_file().sync_all()?;
        tmp.persist(path(state, &api.origin))?;
        Ok(Self {
            account_id: device.account_id,
            device_id: registered.device_id,
            keys: device.keys,
        })
    }
    /// This device's public key, as the service lists it.
    pub fn public(&self) -> &inbox::DeviceKey {
        self.keys.public()
    }
    pub fn revoke_local(api: &Api, state: &StateDir, token: &str) -> Result<()> {
        let _lock = session::lock_session(state, &format!("inbox:{}", api.origin))?;
        if let Some(device) = Self::load(state, api)? {
            if let Some(device_id) = find_device(api, token, &device.keys)? {
                match revoke_device(api, token, &device_id) {
                    Err(e) if http::has_status(&e, reqwest::StatusCode::NOT_FOUND) => (),
                    result => result?,
                }
            }
            fs::remove_file(path(state, &api.origin))?;
        }
        Ok(())
    }
    pub fn decrypt_item(&self, item: &InboxItem, share: &str) -> Result<DecryptedItem> {
        self.decrypt_item_with_sender(item, share)
            .map(|(opened, _)| opened)
    }

    /// Whether opening the delivery also authenticated the sending key.
    pub fn decrypt_item_with_sender(
        &self,
        item: &InboxItem,
        share: &str,
    ) -> Result<(DecryptedItem, bool)> {
        let Some(ct) = &item.ciphertext else {
            return Ok((DecryptedItem::OtherDevice, false));
        };
        let sealed = URL_SAFE_NO_PAD.decode(ct)?;
        let context = self.context(item)?;
        let sender = item
            .sender_device_key
            .as_deref()
            .and_then(|k| crate::verify::decode_key(k).ok());
        let (key, confirmed) =
            inbox::open_inbox_key_any(self.keys.secret(), &sealed, &context, sender.as_ref())?;
        let (fragment, opened) = match key {
            InboxKey::Master(master) => {
                let fragment = master.fragment();
                if item.envelope.passphrase_params.is_some() {
                    return Ok((
                        DecryptedItem::Locked {
                            link: Zeroizing::new(format!(
                                "{share}/t/{}#{}",
                                String::from(item.transfer_id),
                                fragment.as_str()
                            )),
                        },
                        confirmed,
                    ));
                }
                (
                    fragment,
                    open_transfer(&master, item.transfer_id, &item.envelope, None)?,
                )
            }
            InboxKey::Root(root) => (
                inbox::root_key_fragment(&root),
                open_transfer_with_root_key(&root, item.transfer_id, &item.envelope)?,
            ),
        };
        Ok((
            DecryptedItem::Ready {
                link: Zeroizing::new(format!(
                    "{share}/t/{}#{}",
                    String::from(item.transfer_id),
                    fragment.as_str()
                )),
                name: received_filename(&opened.metadata.display_name),
                size: opened.metadata.total_plaintext_size,
            },
            confirmed,
        ))
    }

    /// Use only this device's key and keys independently pinned for its account.
    /// The boolean says whether the delivery was sent using this very device's key.
    pub fn proven_self(
        &self,
        item: &InboxItem,
        confirmed: bool,
        pins: &[buraq_crypto_core::verify::Pinned],
    ) -> Option<bool> {
        if !confirmed || item.sender_account_id != self.account_id {
            return None;
        }
        let key = crate::verify::decode_key(item.sender_device_key.as_deref()?).ok()?;
        if &key == self.public() {
            return Some(true);
        }
        pins.iter()
            .any(|pin| pin.account_id == self.account_id && pin.keys.contains(&key))
            .then_some(false)
    }
}
impl InboxDevice {
    /// Whether `item` was sealed by the device it names as its sender. Only then can the sender
    /// be shown as verified; see [`crate::verify::sender_trust`].
    pub fn sender_confirmed(&self, item: &InboxItem) -> bool {
        let (Some(ct), Some(key)) = (&item.ciphertext, &item.sender_device_key) else {
            return false;
        };
        let (Ok(sealed), Ok(sender)) = (URL_SAFE_NO_PAD.decode(ct), crate::verify::decode_key(key))
        else {
            return false;
        };
        let Ok(context) = self.context(item) else {
            return false;
        };
        inbox::open_inbox_key_from(self.keys.secret(), &sealed, &context, &sender).is_ok()
    }

    fn context(&self, item: &InboxItem) -> Result<EnvelopeContext> {
        Ok(EnvelopeContext {
            transfer_id: item.transfer_id,
            sender_account_id: uuid_bytes(&item.sender_account_id)?,
            recipient_account_id: uuid_bytes(&self.account_id)?,
            recipient_device_id: uuid_bytes(&self.device_id)?,
        })
    }
}

pub enum DecryptedItem {
    Ready {
        link: Zeroizing<String>,
        name: String,
        size: u64,
    },
    Locked {
        link: Zeroizing<String>,
    },
    OtherDevice,
}
impl DecryptedItem {
    pub fn link(&self) -> Option<&str> {
        match self {
            Self::Ready { link, .. } | Self::Locked { link } => Some(link),
            Self::OtherDevice => None,
        }
    }
}
fn find_device(api: &Api, token: &str, keys: &DeviceKeyPair) -> Result<Option<String>> {
    let public_key = URL_SAFE_NO_PAD.encode(keys.public());
    Ok(list_devices(api, token)?
        .devices
        .into_iter()
        .find(|device| device.public_key == public_key)
        .map(|device| device.device_id))
}

fn uuid_bytes(text: &str) -> Result<[u8; 16]> {
    buraq_protocol::uuid_bytes(text).context("invalid inbox identity")
}
/// An id from the service or the person, checked before it goes into a request path.
fn safe_id(id: &str) -> Result<&str> {
    uuid_bytes(id)?;
    Ok(id)
}
const INBOX_PAGE_LIMIT: usize = 30;
const INBOX_MAX_PAGES: usize = 10;
const INBOX_LIST_JSON_LIMIT: usize = 2 * 1024 * 1024;
const INBOX_LOOKUP_JSON_LIMIT: usize = 512 * 1024;

fn get<T: serde::de::DeserializeOwned>(api: &Api, token: &str, path: &str) -> Result<T> {
    get_bounded(api, token, path, 128 * 1024)
}
fn get_bounded<T: serde::de::DeserializeOwned>(
    api: &Api,
    token: &str,
    path: &str,
    max_bytes: usize,
) -> Result<T> {
    http::json_bounded(
        http::send(
            api.http
                .get(format!("{}{path}", api.origin))
                .bearer_auth(token),
            false,
        )?,
        max_bytes,
    )
}
fn mutate(
    api: &Api,
    token: &str,
    path: &str,
    method: reqwest::Method,
    body: serde_json::Value,
) -> Result<()> {
    http::send(
        api.http
            .request(method, format!("{}{path}", api.origin))
            .bearer_auth(token)
            .json(&body),
        false,
    )?;
    Ok(())
}
pub fn list_inbox(api: &Api, token: &str, device: &InboxDevice) -> Result<InboxListResponse> {
    let device_id = safe_id(&device.device_id)?;
    let mut cursor: Option<String> = None;
    let mut all_items = Vec::new();
    let mut seen_ids = std::collections::HashSet::new();
    let mut first_meta: Option<(u32, u32, u32, InboxPolicy)> = None;

    for _ in 0..INBOX_MAX_PAGES {
        let mut path = format!("/v1/inbox?device_id={device_id}&limit={INBOX_PAGE_LIMIT}");
        if let Some(ref before) = cursor {
            path.push_str("&before=");
            path.push_str(before);
        }
        let page: InboxListResponse = get_bounded(api, token, &path, INBOX_LIST_JSON_LIMIT)?;
        if first_meta.is_none() {
            first_meta = Some((
                page.unread_count,
                page.requests_count,
                page.unacknowledged_devices,
                page.policy,
            ));
        }
        let next = page.next_cursor;
        for item in page.items {
            if seen_ids.insert(item.delivery_id.clone()) {
                all_items.push(item);
            }
        }
        if next.is_none() || all_items.len() >= 150 {
            break;
        }
        cursor = next;
    }

    let (unread_count, requests_count, unacknowledged_devices, policy) =
        first_meta.unwrap_or((0, 0, 0, InboxPolicy::Requests));
    Ok(InboxListResponse {
        items: all_items,
        unread_count,
        requests_count,
        unacknowledged_devices,
        policy,
        next_cursor: None,
    })
}
pub fn list_devices(api: &Api, token: &str) -> Result<ListDevicesResponse> {
    get_bounded(api, token, "/v1/inbox/devices", INBOX_LOOKUP_JSON_LIMIT)
}
pub fn get_settings(api: &Api, token: &str) -> Result<InboxSettingsResponse> {
    get(api, token, "/v1/inbox/settings")
}
pub fn mark_read(api: &Api, token: &str, id: &str) -> Result<()> {
    mutate(
        api,
        token,
        &format!("/v1/inbox/{}/read", safe_id(id)?),
        reqwest::Method::POST,
        serde_json::Value::Null,
    )
}
pub fn accept_request(api: &Api, token: &str, id: &str) -> Result<()> {
    mutate(
        api,
        token,
        &format!("/v1/inbox/{}/accept", safe_id(id)?),
        reqwest::Method::POST,
        serde_json::Value::Null,
    )
}
pub fn dismiss(api: &Api, token: &str, id: &str) -> Result<()> {
    mutate(
        api,
        token,
        &format!("/v1/inbox/{}", safe_id(id)?),
        reqwest::Method::DELETE,
        serde_json::Value::Null,
    )
}
pub fn revoke_device(api: &Api, token: &str, id: &str) -> Result<()> {
    mutate(
        api,
        token,
        &format!("/v1/inbox/devices/{}", safe_id(id)?),
        reqwest::Method::DELETE,
        serde_json::Value::Null,
    )
}
pub fn acknowledge_devices(api: &Api, token: &str) -> Result<()> {
    mutate(
        api,
        token,
        "/v1/inbox/devices/acknowledge",
        reqwest::Method::POST,
        serde_json::Value::Null,
    )
}
pub fn set_policy(api: &Api, token: &str, policy: InboxPolicy) -> Result<()> {
    mutate(
        api,
        token,
        "/v1/inbox/settings",
        reqwest::Method::PUT,
        serde_json::json!({"policy":policy}),
    )
}
pub fn block_handle(api: &Api, token: &str, handle: &str) -> Result<()> {
    mutate(
        api,
        token,
        "/v1/inbox/blocks",
        reqwest::Method::POST,
        serde_json::json!({"handle":handle}),
    )
}
pub fn unblock_handle(api: &Api, token: &str, handle: &str) -> Result<()> {
    mutate(
        api,
        token,
        &format!("/v1/inbox/blocks/{}", safe_handle(handle)?),
        reqwest::Method::DELETE,
        serde_json::Value::Null,
    )
}
pub fn remove_approved(api: &Api, token: &str, handle: &str) -> Result<()> {
    mutate(
        api,
        token,
        &format!("/v1/inbox/approved/{}", safe_handle(handle)?),
        reqwest::Method::DELETE,
        serde_json::Value::Null,
    )
}
fn safe_handle(handle: &str) -> Result<&str> {
    let handle = handle.trim().trim_start_matches('@');
    ensure!(
        (3..=32).contains(&handle.len())
            && handle.as_bytes()[0].is_ascii_alphanumeric()
            && handle
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'.' | b'-')),
        "that isn't a Buraq handle. Handles are 3 to 32 letters, numbers, dots, dashes or underscores"
    );
    Ok(handle)
}
/// What a delivery did. `held_back` names verified contacts whose new, unverified devices were
/// left out; the link still reached their verified devices.
pub struct Delivery {
    pub results: Vec<RecipientDeliveryResult>,
    pub held_back: Vec<String>,
}

impl Delivery {
    /// One line for people, when some devices were left out.
    pub fn held_back_note(&self) -> Option<String> {
        if self.held_back.is_empty() {
            return None;
        }
        let names: Vec<String> = self.held_back.iter().map(|h| format!("@{h}")).collect();
        Some(format!(
            "{} added a device since you verified them. Only the verified devices got this link. Verify again to include the new one.",
            names.join(", ")
        ))
    }
}

/// Seals `key` for each recipient's devices and records the deliveries. For people verified on
/// this device, only pinned devices get a key unless `include_new_devices` is set. With an inbox
/// device of the sender's own, envelopes are sealed in authenticated mode.
#[allow(clippy::too_many_arguments)]
pub fn deliver_transfer(
    api: &Api,
    token: &str,
    state: &StateDir,
    id: TransferId,
    key: &InboxKey,
    recipients: &[String],
    sender_device: Option<&InboxDevice>,
    include_new_devices: bool,
) -> Result<Delivery> {
    ensure!(!recipients.is_empty(), "Choose at least one recipient");
    let me: serde_json::Value = get(api, token, "/v1/me")?;
    let sender = me["account_id"]
        .as_str()
        .context("missing account identity")?;
    let my_handle = me["username"].as_str().context("missing handle")?;
    // A pin file that cannot be read stops the delivery: sending as if nobody were verified
    // would skip the checks people verified for.
    let pins = crate::verify::pinned(state, &api.origin, sender, my_handle)?;
    let sender_device = sender_device.filter(|d| d.account_id == sender);
    let handles: Vec<String> = recipients
        .iter()
        .map(|h| {
            if h == "self" {
                Ok(my_handle.into())
            } else {
                Ok(safe_handle(h)?.to_ascii_lowercase())
            }
        })
        .collect::<Result<_>>()?;
    let lookup: LookupRecipientsResponse = http::json_bounded(
        http::send(
            api.http
                .post(format!("{}/v1/inbox/lookup", api.origin))
                .bearer_auth(token)
                .json(&LookupRecipientsRequest {
                    handles: handles.clone(),
                }),
            false,
        )?,
        INBOX_LOOKUP_JSON_LIMIT,
    )?;
    // Only the people asked for, each once, and verified ones under the account verified.
    let plan = buraq_crypto_core::verify::plan_delivery(
        sender,
        my_handle,
        &handles,
        &lookup,
        &pins,
        include_new_devices,
    )?;
    // Do not partially deliver when the sender needs to correct an unavailable recipient.
    let missing: Vec<String> = plan.unavailable.iter().map(|h| format!("@{h}")).collect();
    ensure!(
        missing.is_empty(),
        "{} can't take deliveries right now. Nothing was delivered. Check the spelling, or share the link another way",
        missing.join(", ")
    );
    let my_account = uuid_bytes(sender)?;
    let mut held_back = Vec::new();
    let mut deliveries = Vec::new();
    for recipient in plan.recipients {
        if recipient.held_back {
            ensure!(
                !recipient.seal_to.is_empty(),
                "@{}'s devices changed since you verified them, and none of the verified ones are left. Nothing was delivered. Compare safety numbers again first.",
                recipient.handle
            );
            held_back.push(recipient.handle.clone());
        }
        let mut envelopes = Vec::new();
        for device in recipient.seal_to {
            let context = EnvelopeContext {
                transfer_id: id,
                sender_account_id: my_account,
                recipient_account_id: recipient.account,
                recipient_device_id: device.device,
            };
            let sealed = match sender_device {
                Some(own) => {
                    inbox::seal_inbox_key_from(key, &device.key, &context, &own.keys, &mut OsRng)?
                }
                None => inbox::seal_inbox_key(key, &device.key, &context, &mut OsRng)?,
            };
            envelopes.push(DeviceEnvelopeInput {
                device_id: device.device_id,
                ciphertext: URL_SAFE_NO_PAD.encode(sealed),
            });
        }
        deliveries.push(RecipientDeliveryInput {
            handle: recipient.handle,
            envelopes,
        });
    }
    let reply: CreateDeliveriesResponse = http::json(http::send(
        api.http
            .post(format!("{}/deliveries", api.transfer(&String::from(id))))
            .bearer_auth(token)
            .json(&CreateDeliveriesRequest {
                deliveries,
                sender_device_id: sender_device.map(|d| d.device_id.clone()),
            }),
        false,
    )?)?;
    Ok(Delivery {
        results: reply.results,
        held_back,
    })
}

/// One cancellable stream per native client. Bounded lines and a heartbeat deadline
/// protect the UI from unbounded input; periodic wakeups also cover lost events.
pub struct InboxMonitor(tokio::task::JoinHandle<()>);
impl InboxMonitor {
    pub fn start(
        api: &Api,
        token: Zeroizing<String>,
        changed: impl Fn() + Send + Sync + 'static,
    ) -> Self {
        use futures_util::StreamExt;
        use std::time::Duration;
        let client = api.sse_async.clone();
        let url = format!("{}/v1/inbox/events", api.origin);
        Self(api.runtime.spawn(async move {
            let mut delay = 2;
            loop {
                if let Ok(response) = client.get(&url).bearer_auth(token.as_str()).send().await {
                    if response.status() == reqwest::StatusCode::UNAUTHORIZED {
                        return;
                    }
                    if response.status().is_success() {
                        let mut stream = response.bytes_stream();
                        let mut line = Vec::new();
                        let mut last_refresh = std::time::Instant::now();
                        while let Ok(Some(Ok(chunk))) =
                            tokio::time::timeout(Duration::from_secs(35), stream.next()).await
                        {
                            let mut invalid = false;
                            for byte in chunk {
                                if byte == b'\n' {
                                    if line.starts_with(b"data:")
                                        && serde_json::from_slice::<InboxEvent>(
                                            line[5..].trim_ascii(),
                                        )
                                        .is_ok()
                                    {
                                        changed();
                                        delay = 2;
                                        last_refresh = std::time::Instant::now();
                                    }
                                    line.clear();
                                } else {
                                    line.push(byte);
                                    if line.len() > 16 * 1024 {
                                        invalid = true;
                                        break;
                                    }
                                }
                            }
                            if invalid {
                                break;
                            }
                            if last_refresh.elapsed() > Duration::from_secs(60) {
                                changed();
                                last_refresh = std::time::Instant::now();
                            }
                        }
                    }
                }
                changed(); // UI refresh is also the polling fallback when streams are full.
                tokio::time::sleep(Duration::from_secs(delay)).await;
                delay = (delay * 2).min(30);
            }
        }))
    }
}
impl Drop for InboxMonitor {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// Preflight before encrypting or creating a transfer. Rechecked at delivery time.
/// Whether each handle can take a delivery now. `self` means the sender's own devices.
/// The answer is the same for every reason a handle cannot receive, by design.
/// The signed-in account's id.
pub fn account_id(api: &Api, token: &str) -> Result<String> {
    let me: serde_json::Value = get(api, token, "/v1/me")?;
    Ok(me["account_id"]
        .as_str()
        .context("missing account identity")?
        .to_owned())
}

pub fn check_recipients(
    api: &Api,
    token: &str,
    recipients: &[String],
) -> Result<Vec<RecipientCheck>> {
    ensure!(!recipients.is_empty(), "Choose at least one recipient");
    let me: serde_json::Value = get(api, token, "/v1/me")?;
    let own = me["username"]
        .as_str()
        .context("Missing handle")?
        .to_owned();
    let handles: Vec<String> = recipients
        .iter()
        .map(|h| {
            if h == "self" {
                Ok(own.clone())
            } else {
                Ok(safe_handle(h)?.into())
            }
        })
        .collect::<Result<_>>()?;
    let reply: LookupRecipientsResponse = http::json_bounded(
        http::send(
            api.http
                .post(format!("{}/v1/inbox/lookup", api.origin))
                .bearer_auth(token)
                .json(&LookupRecipientsRequest { handles }),
            false,
        )?,
        INBOX_LOOKUP_JSON_LIMIT,
    )?;
    Ok(reply
        .recipients
        .into_iter()
        .map(|r| RecipientCheck {
            own: r.handle == own,
            devices: if r.handle == own { r.devices.len() } else { 0 },
            available: r.available,
            handle: r.handle,
        })
        .collect())
}

/// One answer from [`check_recipients`]. Device counts are only shown for your own account.
#[derive(Clone, Debug, serde::Serialize)]
pub struct RecipientCheck {
    pub handle: String,
    pub available: bool,
    pub own: bool,
    pub devices: usize,
}

pub fn validate_recipients(api: &Api, token: &str, recipients: &[String]) -> Result<()> {
    let checked = check_recipients(api, token, recipients)?;
    let missing: Vec<String> = checked
        .iter()
        .filter(|r| !r.available)
        .map(|r| {
            if r.own {
                "your devices".to_owned()
            } else {
                format!("@{}", r.handle)
            }
        })
        .collect();
    ensure!(
        missing.is_empty(),
        "{} can't take deliveries right now. Check the spelling, or share the link another way",
        missing.join(", ")
    );
    Ok(())
}

/// Delivers a link already held by the sender, validating the API origin before any lookup.
pub fn deliver_link(
    api: &Api,
    token: &str,
    state: &StateDir,
    link: &str,
    recipients: &[String],
    device: Option<&InboxDevice>,
    include_new_devices: bool,
) -> Result<Delivery> {
    let url = http::safe_url(link)?;
    ensure!(
        http::api_origin(&url.origin().ascii_serialization())? == api.origin,
        "Use the server that owns this link"
    );
    let id = TransferId::try_from(
        url.path()
            .strip_prefix("/t/")
            .context("Invalid Buraq link")?
            .to_owned(),
    )
    .map_err(|_| anyhow::anyhow!("Invalid transfer ID"))?;
    let fragment = url.fragment().context("The link is missing its key")?;
    let key = if fragment.starts_with("r.") {
        InboxKey::Root(inbox::parse_root_key_fragment(fragment)?)
    } else {
        InboxKey::Master(buraq_crypto_core::MasterKey::from_fragment(fragment)?)
    };
    deliver_transfer(
        api,
        token,
        state,
        id,
        &key,
        recipients,
        device,
        include_new_devices,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn wrapped_device_secret_is_bound_to_account_and_origin() {
        let tmp = tempfile::tempdir().unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(tmp.path(), fs::Permissions::from_mode(0o700)).unwrap();
        }
        let state = StateDir(tmp.path().into());
        let wrapping = state.0.join("saved-links.key");
        fs::write(&wrapping, [82; 32]).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&wrapping, fs::Permissions::from_mode(0o600)).unwrap();
        }
        let api = Api::new("http://localhost:9999".into()).unwrap();
        let account = "11111111-2222-3333-4444-555555555555";
        let keys = DeviceKeyPair::from_secret([51; 32]);
        let (file_key, sealed) = SavedLinks::new(&state)
            .wrap_device(keys.secret(), &aad(&api.origin, account))
            .unwrap();
        assert_ne!(sealed.as_slice(), keys.secret());
        let mut stored = StoredDevice {
            account_id: account.into(),
            device_id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee".into(),
            file_key,
            sealed,
        };
        let mut temp = tempfile::NamedTempFile::new_in(&state.0).unwrap();
        serde_json::to_writer(&mut temp, &stored).unwrap();
        temp.persist(path(&state, &api.origin)).unwrap();
        assert_eq!(
            InboxDevice::load(&state, &api)
                .unwrap()
                .unwrap()
                .keys
                .public(),
            keys.public()
        );
        stored.account_id = "11111111-2222-3333-4444-555555555556".into();
        fs::write(
            path(&state, &api.origin),
            serde_json::to_vec(&stored).unwrap(),
        )
        .unwrap();
        assert!(InboxDevice::load(&state, &api).is_err());
        assert!(
            SavedLinks::new(&state)
                .unwrap_device(
                    file_key,
                    &stored.sealed,
                    &aad("http://localhost:9998", account)
                )
                .is_err()
        );
    }
}

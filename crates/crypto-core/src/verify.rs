// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! Contact verification for the inbox.
//!
//! The service hands out the device keys used to seal deliveries, so a dishonest or compromised
//! service could add a key of its own. Two people can rule that out by comparing a safety number
//! out of band: 60 digits derived from both accounts and every device key each side currently
//! uses. If the numbers match, neither side's key list was altered on the way. Clients then pin
//! the verified keys and treat any later addition as a change that needs attention.
//!
//! Each half is `SHA-256` iterated over a domain label, the account id and the sorted, unique
//! device keys; 30 digits come from the first 30 bytes as six 5-digit groups (40 bits each, mod
//! 100000). The half of the account with the smaller id comes first, so both people see the
//! same number.

use crate::inbox::DeviceKey;
use sha2::{Digest, Sha256};

/// Iterations of the per-account digest. Slows a search for a key set with a matching half.
const ROUNDS: u32 = 5_200;
pub const SAFETY_DIGITS: usize = 60;

fn half(account_id: &[u8; 16], keys: &[DeviceKey]) -> String {
    let mut keys = keys.to_vec();
    keys.sort_unstable();
    keys.dedup();
    let mut hasher = Sha256::new();
    hasher.update(b"buraq/v1/inbox/safety");
    hasher.update(account_id);
    hasher.update((keys.len() as u32).to_be_bytes());
    for key in &keys {
        hasher.update(key);
    }
    let mut digest: [u8; 32] = hasher.finalize().into();
    for _ in 0..ROUNDS {
        let mut next = Sha256::new();
        next.update(digest);
        next.update(account_id);
        digest = next.finalize().into();
    }
    let mut out = String::with_capacity(30);
    for chunk in digest[..30].chunks(5) {
        let value = chunk.iter().fold(0u64, |acc, b| (acc << 8) | u64::from(*b));
        out.push_str(&format!("{:05}", value % 100_000));
    }
    out
}

/// The 60-digit safety number for two accounts and their current device keys. For your own
/// devices pass the same account twice.
pub fn safety_number(
    a_account: &[u8; 16],
    a_keys: &[DeviceKey],
    b_account: &[u8; 16],
    b_keys: &[DeviceKey],
) -> String {
    let (first, second) = if a_account <= b_account {
        (half(a_account, a_keys), half(b_account, b_keys))
    } else {
        (half(b_account, b_keys), half(a_account, a_keys))
    };
    first + &second
}

/// How a contact's current keys differ from the ones verified earlier.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct PinChanges {
    /// Keys the service now lists that were never verified. Sealing to them needs a decision.
    pub added: Vec<DeviceKey>,
    /// Verified keys no longer listed, such as a revoked or idle device. Harmless.
    pub removed: Vec<DeviceKey>,
}

impl PinChanges {
    pub fn is_unchanged(&self) -> bool {
        self.added.is_empty() && self.removed.is_empty()
    }
}

pub fn pin_changes(pinned: &[DeviceKey], current: &[DeviceKey]) -> PinChanges {
    let mut changes = PinChanges::default();
    for key in current {
        if !pinned.contains(key) && !changes.added.contains(key) {
            changes.added.push(*key);
        }
    }
    for key in pinned {
        if !current.contains(key) && !changes.removed.contains(key) {
            changes.removed.push(*key);
        }
    }
    changes
}

/// How much an incoming delivery can be trusted to come from who it says.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SenderTrust {
    /// Sealed by a device of the sender that was verified.
    Verified,
    /// The sender was never verified. Nothing is claimed either way.
    Unverified,
    /// The sender was verified, but this delivery was not sealed by one of the verified devices.
    /// It may come from a new device of theirs, or from someone else.
    Unconfirmed,
}

impl SenderTrust {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Verified => "verified",
            Self::Unverified => "unverified",
            Self::Unconfirmed => "unconfirmed",
        }
    }
}

/// `confirmed` is whether the envelope opened in authenticated mode for `sender`.
pub fn sender_trust(
    pinned: Option<&[DeviceKey]>,
    sender: Option<&DeviceKey>,
    confirmed: bool,
) -> SenderTrust {
    match (pinned, sender) {
        (None, _) => SenderTrust::Unverified,
        (Some(pinned), Some(key)) if confirmed && pinned.contains(key) => SenderTrust::Verified,
        _ => SenderTrust::Unconfirmed,
    }
}

/// Someone verified on this device: their account, the handle they had then and the keys.
#[derive(Clone, Debug)]
pub struct Pinned {
    pub account_id: String,
    pub handle: String,
    pub keys: Vec<DeviceKey>,
}

/// What is known about a person from the pins: verified under this account, never verified, or
/// verified under a different account than the service now names for the handle. Handles never
/// change hands while their account exists, so the last case means the service swapped the
/// account, or the handle was given up and taken again. Either way, verify them again.
#[derive(Debug, PartialEq, Eq)]
pub enum PinMatch<'a> {
    Pinned(&'a [DeviceKey]),
    Never,
    Moved,
}

pub fn find_pin<'a>(pins: &'a [Pinned], account_id: &str, handle: &str) -> PinMatch<'a> {
    if let Some(pin) = pins
        .iter()
        .find(|p| p.account_id.eq_ignore_ascii_case(account_id))
    {
        return if pin.handle.eq_ignore_ascii_case(handle) {
            PinMatch::Pinned(&pin.keys)
        } else {
            PinMatch::Moved
        };
    }
    if pins.iter().any(|p| p.handle.eq_ignore_ascii_case(handle)) {
        return PinMatch::Moved;
    }
    PinMatch::Never
}

/// [`sender_trust`] for a delivery, given every pin. A sender whose handle was verified under
/// another account is never shown as merely unverified.
pub fn delivery_trust(
    pins: &[Pinned],
    sender_account_id: &str,
    sender_handle: &str,
    sender: Option<&DeviceKey>,
    confirmed: bool,
) -> SenderTrust {
    match find_pin(pins, sender_account_id, sender_handle) {
        PinMatch::Pinned(keys) => sender_trust(Some(keys), sender, confirmed),
        PinMatch::Never => SenderTrust::Unverified,
        PinMatch::Moved => SenderTrust::Unconfirmed,
    }
}

/// More devices than any account may have; a longer list is not trusted.
pub const MAX_RECIPIENT_DEVICES: usize = 32;

/// One device a key is sealed for.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PlannedDevice {
    pub device_id: String,
    pub device: [u8; 16],
    pub key: DeviceKey,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PlannedRecipient {
    pub handle: String,
    pub account_id: String,
    pub account: [u8; 16],
    pub seal_to: Vec<PlannedDevice>,
    /// Verified, and some current devices were left out because they came later.
    pub held_back: bool,
}

/// Who gets a sealed key, decided before anything is sealed.
#[derive(Debug, PartialEq, Eq)]
pub struct DeliveryPlan {
    pub recipients: Vec<PlannedRecipient>,
    /// Handles that cannot take deliveries right now.
    pub unavailable: Vec<String>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum PlanError {
    /// The service's answer does not match the handles asked for: someone extra, someone twice,
    /// or someone missing. Sealing anything could hand the key to a stranger.
    Mismatch,
    /// The handle was verified under another account.
    Moved(String),
    /// The service sent a device list that cannot be right.
    Devices(String),
}

impl core::fmt::Display for PlanError {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        match self {
            Self::Mismatch => f.write_str(
                "the service answered for different people than you chose. Nothing was delivered",
            ),
            Self::Moved(handle) => write!(
                f,
                "@{handle} is not the account you verified. Nothing was delivered. Compare safety numbers with them again before sending"
            ),
            Self::Devices(handle) => write!(
                f,
                "the service sent an invalid device list for @{handle}. Nothing was delivered"
            ),
        }
    }
}

impl std::error::Error for PlanError {}

/// Checks the service's lookup answer against the handles asked for (already without `@`; `self`
/// already replaced by `my_handle`), then picks each recipient's devices as [`select_devices`]
/// does. Every handle asked for must be answered exactly once and nobody else may appear, so a
/// dishonest service cannot add a recipient of its own. A handle verified under another account
/// stops the whole delivery, as does a recipient claiming to be the sender under another account.
pub fn plan_delivery(
    my_account_id: &str,
    my_handle: &str,
    requested: &[String],
    reply: &buraq_protocol::LookupRecipientsResponse,
    pins: &[Pinned],
    include_new: bool,
) -> Result<DeliveryPlan, PlanError> {
    let mut wanted: Vec<String> = requested.iter().map(|h| h.to_ascii_lowercase()).collect();
    wanted.sort_unstable();
    wanted.dedup();
    let mut answered: Vec<String> = Vec::with_capacity(wanted.len());
    let mut plan = DeliveryPlan {
        recipients: Vec::new(),
        unavailable: Vec::new(),
    };
    for entry in &reply.recipients {
        let handle = entry.handle.to_ascii_lowercase();
        if wanted.binary_search(&handle).is_err() || answered.contains(&handle) {
            return Err(PlanError::Mismatch);
        }
        answered.push(handle.clone());
        if !entry.available {
            plan.unavailable.push(handle);
            continue;
        }
        let devices_error = || PlanError::Devices(handle.clone());
        let account_id = entry.account_id.as_deref().ok_or_else(devices_error)?;
        let account = buraq_protocol::uuid_bytes(account_id).ok_or_else(devices_error)?;
        if handle == my_handle.to_ascii_lowercase()
            && !account_id.eq_ignore_ascii_case(my_account_id)
        {
            return Err(PlanError::Moved(handle));
        }
        if entry.devices.len() > MAX_RECIPIENT_DEVICES {
            return Err(devices_error());
        }
        let mut current: Vec<PlannedDevice> = Vec::with_capacity(entry.devices.len());
        for device in &entry.devices {
            let planned = PlannedDevice {
                device_id: device.device_id.clone(),
                device: buraq_protocol::uuid_bytes(&device.device_id).ok_or_else(devices_error)?,
                key: crate::inbox::decode_public_key(&device.public_key)
                    .map_err(|_| devices_error())?,
            };
            if current
                .iter()
                .any(|d| d.device == planned.device || d.key == planned.key)
            {
                return Err(devices_error());
            }
            current.push(planned);
        }
        let pinned = match find_pin(pins, account_id, &handle) {
            PinMatch::Pinned(keys) => Some(keys),
            PinMatch::Never => None,
            PinMatch::Moved => return Err(PlanError::Moved(handle)),
        };
        let keys: Vec<DeviceKey> = current.iter().map(|d| d.key).collect();
        let picked = select_devices(pinned, &keys, include_new);
        current.retain(|d| picked.seal_to.contains(&d.key));
        plan.recipients.push(PlannedRecipient {
            handle,
            account_id: account_id.to_owned(),
            account,
            seal_to: current,
            held_back: !picked.held_back.is_empty(),
        });
    }
    answered.sort_unstable();
    if answered != wanted {
        return Err(PlanError::Mismatch);
    }
    Ok(plan)
}

/// Which of a recipient's current devices get a sealed key.
#[derive(Debug, PartialEq, Eq)]
pub struct Selection {
    pub seal_to: Vec<DeviceKey>,
    /// Devices left out because they were added after verification.
    pub held_back: Vec<DeviceKey>,
}

/// Every device for someone never verified. For a verified contact only the pinned devices,
/// unless `include_new` is set after the sender chose to include new ones.
pub fn select_devices(
    pinned: Option<&[DeviceKey]>,
    current: &[DeviceKey],
    include_new: bool,
) -> Selection {
    match pinned {
        Some(pinned) if !include_new => {
            let (seal_to, held_back) = current.iter().partition(|k| pinned.contains(k));
            Selection { seal_to, held_back }
        }
        _ => Selection {
            seal_to: current.to_vec(),
            held_back: Vec::new(),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const K: usize = crate::inbox::PUBLIC_KEY_BYTES;

    const A: [u8; 16] = [1; 16];
    const B: [u8; 16] = [2; 16];

    #[test]
    fn both_sides_see_the_same_number() {
        let a = [[7u8; K], [8u8; K]];
        let b = [[9u8; K]];
        let one = safety_number(&A, &a, &B, &b);
        let other = safety_number(&B, &b, &A, &[[8u8; K], [7u8; K], [7u8; K]]);
        assert_eq!(one, other);
        assert_eq!(one.len(), SAFETY_DIGITS);
        assert!(one.bytes().all(|c| c.is_ascii_digit()));
    }

    #[test]
    fn an_added_key_changes_the_number() {
        let a = [[7u8; K]];
        let b = [[9u8; K]];
        let before = safety_number(&A, &a, &B, &b);
        let after = safety_number(&A, &a, &B, &[[9u8; K], [10u8; K]]);
        assert_ne!(before, after);
        assert_eq!(before[..30], after[..30]);
        // The same keys under another account give another number.
        assert_ne!(before, safety_number(&[3; 16], &a, &B, &b));
    }

    #[test]
    fn known_answer() {
        assert_eq!(
            safety_number(&A, &[[7u8; K]], &B, &[[9u8; K]]),
            "330728652703994761908137595444516744098259276667451155568396"
        );
        let n = safety_number(&A, &[], &A, &[]);
        assert_eq!(n[..30], n[30..]);
    }

    #[test]
    fn reports_added_and_removed_keys() {
        let changes = pin_changes(&[[1; K], [2; K]], &[[2; K], [3; K], [3; K]]);
        assert_eq!(changes.added, vec![[3; K]]);
        assert_eq!(changes.removed, vec![[1; K]]);
        assert!(pin_changes(&[[1; K]], &[[1; K]]).is_unchanged());
    }

    #[test]
    fn trusts_only_authenticated_pinned_senders() {
        let pinned = [[1u8; K]];
        assert_eq!(
            sender_trust(None, Some(&[1; K]), true),
            SenderTrust::Unverified
        );
        assert_eq!(
            sender_trust(Some(&pinned), Some(&[1; K]), true),
            SenderTrust::Verified
        );
        assert_eq!(
            sender_trust(Some(&pinned), Some(&[1; K]), false),
            SenderTrust::Unconfirmed
        );
        assert_eq!(
            sender_trust(Some(&pinned), Some(&[2; K]), true),
            SenderTrust::Unconfirmed
        );
        assert_eq!(
            sender_trust(Some(&pinned), None, false),
            SenderTrust::Unconfirmed
        );
    }

    #[test]
    fn seals_only_to_pinned_devices_unless_told() {
        let current = [[1u8; K], [2u8; K]];
        let pinned = [[1u8; K], [3u8; K]];
        let picked = select_devices(Some(&pinned), &current, false);
        assert_eq!(picked.seal_to, vec![[1; K]]);
        assert_eq!(picked.held_back, vec![[2; K]]);
        assert_eq!(
            select_devices(Some(&pinned), &current, true).seal_to.len(),
            2
        );
        assert_eq!(select_devices(None, &current, false).seal_to.len(), 2);
    }

    mod planning {
        use super::super::*;
        use crate::inbox::DeviceKeyPair;
        use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
        use buraq_protocol::{LookupDeviceKey, LookupRecipientEntry, LookupRecipientsResponse};

        const ME: &str = "11111111-1111-1111-1111-111111111111";
        const MAYA: &str = "22222222-2222-2222-2222-222222222222";
        const EVE: &str = "33333333-3333-3333-3333-333333333333";

        fn key(seed: u8) -> DeviceKey {
            *DeviceKeyPair::from_secret([seed; 32]).public()
        }
        fn device(n: u8, seed: u8) -> LookupDeviceKey {
            LookupDeviceKey {
                device_id: format!("{n:08x}-0000-0000-0000-000000000000"),
                public_key: URL_SAFE_NO_PAD.encode(key(seed)),
            }
        }
        fn entry(
            handle: &str,
            account: &str,
            devices: Vec<LookupDeviceKey>,
        ) -> LookupRecipientEntry {
            LookupRecipientEntry {
                handle: handle.into(),
                available: true,
                account_id: Some(account.into()),
                devices,
            }
        }
        fn reply(recipients: Vec<LookupRecipientEntry>) -> LookupRecipientsResponse {
            LookupRecipientsResponse { recipients }
        }
        fn asked(handles: &[&str]) -> Vec<String> {
            handles.iter().map(|h| h.to_string()).collect()
        }
        fn maya_pin() -> Vec<Pinned> {
            vec![Pinned {
                account_id: MAYA.into(),
                handle: "maya".into(),
                keys: vec![key(7)],
            }]
        }

        #[test]
        fn plans_what_was_asked() {
            let plan = plan_delivery(
                ME,
                "ayan",
                &asked(&["Maya", "maya"]),
                &reply(vec![entry("maya", MAYA, vec![device(1, 7), device(2, 8)])]),
                &maya_pin(),
                false,
            )
            .unwrap();
            assert_eq!(plan.recipients.len(), 1);
            assert_eq!(plan.recipients[0].seal_to.len(), 1);
            assert_eq!(plan.recipients[0].seal_to[0].key, key(7));
            assert!(plan.recipients[0].held_back);
        }

        #[test]
        fn refuses_a_recipient_nobody_asked_for() {
            let extra = reply(vec![
                entry("maya", MAYA, vec![device(1, 7)]),
                entry("eve", EVE, vec![device(2, 9)]),
            ]);
            assert_eq!(
                plan_delivery(ME, "ayan", &asked(&["maya"]), &extra, &maya_pin(), false),
                Err(PlanError::Mismatch)
            );
            let twice = reply(vec![
                entry("maya", MAYA, vec![device(1, 7)]),
                entry("MAYA", EVE, vec![device(2, 9)]),
            ]);
            assert_eq!(
                plan_delivery(ME, "ayan", &asked(&["maya"]), &twice, &[], false),
                Err(PlanError::Mismatch)
            );
            let missing = reply(vec![entry("maya", MAYA, vec![device(1, 7)])]);
            assert_eq!(
                plan_delivery(ME, "ayan", &asked(&["maya", "sam"]), &missing, &[], false),
                Err(PlanError::Mismatch)
            );
        }

        #[test]
        fn refuses_a_verified_handle_under_another_account() {
            let swapped = reply(vec![entry("maya", EVE, vec![device(1, 9)])]);
            assert_eq!(
                plan_delivery(ME, "ayan", &asked(&["maya"]), &swapped, &maya_pin(), true),
                Err(PlanError::Moved("maya".into()))
            );
            let not_me = reply(vec![entry("ayan", EVE, vec![device(1, 9)])]);
            assert_eq!(
                plan_delivery(ME, "ayan", &asked(&["ayan"]), &not_me, &[], false),
                Err(PlanError::Moved("ayan".into()))
            );
        }

        #[test]
        fn refuses_bad_device_lists() {
            for devices in [
                vec![device(1, 7), device(1, 8)],
                vec![device(1, 7), device(2, 7)],
                vec![LookupDeviceKey {
                    device_id: "../../me".into(),
                    public_key: URL_SAFE_NO_PAD.encode(key(7)),
                }],
                (0..=MAX_RECIPIENT_DEVICES as u8)
                    .map(|n| device(n, n))
                    .collect(),
            ] {
                assert_eq!(
                    plan_delivery(
                        ME,
                        "ayan",
                        &asked(&["maya"]),
                        &reply(vec![entry("maya", MAYA, devices)]),
                        &[],
                        false
                    ),
                    Err(PlanError::Devices("maya".into()))
                );
            }
        }

        #[test]
        fn notes_who_cannot_take_deliveries() {
            let plan = plan_delivery(
                ME,
                "ayan",
                &asked(&["sam"]),
                &reply(vec![LookupRecipientEntry {
                    handle: "sam".into(),
                    available: false,
                    account_id: None,
                    devices: Vec::new(),
                }]),
                &[],
                false,
            )
            .unwrap();
            assert_eq!(plan.unavailable, vec!["sam".to_string()]);
            assert!(plan.recipients.is_empty());
        }

        #[test]
        fn a_moved_sender_is_never_merely_unverified() {
            let pins = maya_pin();
            assert_eq!(
                delivery_trust(&pins, EVE, "Maya", Some(&key(7)), true),
                SenderTrust::Unconfirmed
            );
            // Relabelling a verified account with another handle must never show as verified.
            assert_eq!(
                delivery_trust(&pins, MAYA, "ceo", Some(&key(7)), true),
                SenderTrust::Unconfirmed
            );
            assert_eq!(
                delivery_trust(&pins, MAYA, "maya", Some(&key(7)), true),
                SenderTrust::Verified
            );
            assert_eq!(
                delivery_trust(&pins, EVE, "eve", Some(&key(9)), true),
                SenderTrust::Unverified
            );
        }

        #[test]
        fn refuses_a_verified_account_returned_for_another_handle() {
            let redirected = reply(vec![entry("bob", MAYA, vec![device(1, 7)])]);
            assert_eq!(
                plan_delivery(
                    ME,
                    "ayan",
                    &asked(&["bob"]),
                    &redirected,
                    &maya_pin(),
                    false
                ),
                Err(PlanError::Moved("bob".into()))
            );
        }
    }
}

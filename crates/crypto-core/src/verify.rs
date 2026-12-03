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
}

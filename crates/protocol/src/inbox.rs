// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
use crate::TransferId;
use serde::{Deserialize, Serialize};

/// Exact byte length of an encrypted inbox key envelope:
/// `ephemeral_x25519 (32) || ml_kem_768_ciphertext (1088) || ciphertext (33) || poly1305_tag (16)`.
pub const INBOX_ENVELOPE_BYTES: usize = 1169;

/// Exact byte length of an inbox device public key: X25519 (32) then ML-KEM-768 (1184).
pub const INBOX_PUBLIC_KEY_BYTES: usize = 1216;

/// Maximum characters allowed in a human-readable device label.
pub const MAX_DEVICE_LABEL_CHARS: usize = 64;

/// The 16 bytes of an account, device or delivery id, which the service writes as a hyphenated
/// UUID (`8-4-4-4-12` hex digits). Anything else is refused, so an id from the service can be
/// put in a request path as it is.
pub fn uuid_bytes(text: &str) -> Option<[u8; 16]> {
    let bytes = text.as_bytes();
    if bytes.len() != 36 {
        return None;
    }
    let mut raw = [0u8; 16];
    let mut digits = 0;
    for (i, &c) in bytes.iter().enumerate() {
        if matches!(i, 8 | 13 | 18 | 23) {
            if c != b'-' {
                return None;
            }
            continue;
        }
        let value = (c as char).to_digit(16)? as u8;
        raw[digits / 2] |= if digits % 2 == 0 { value << 4 } else { value };
        digits += 1;
    }
    Some(raw)
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InboxPolicy {
    /// Self and approved senders land directly in Inbox; first-time senders land in muted Requests.
    #[default]
    Requests,
    /// Only self and explicitly approved handles may deliver; everyone else sees unavailable.
    ApprovedOnly,
    /// Only your own account may deliver to your devices.
    SelfOnly,
    /// Any eligible sender land directly in Inbox (opt-in).
    Anyone,
    /// Direct Delivery disabled completely.
    Off,
}

impl InboxPolicy {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Requests => "requests",
            Self::ApprovedOnly => "approved_only",
            Self::SelfOnly => "self_only",
            Self::Anyone => "anyone",
            Self::Off => "off",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "requests" => Some(Self::Requests),
            "approved_only" | "approved-only" => Some(Self::ApprovedOnly),
            "self_only" | "self-only" => Some(Self::SelfOnly),
            "anyone" => Some(Self::Anyone),
            "off" => Some(Self::Off),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ClientKind {
    Web,
    Desktop,
    Cli,
    Android,
}

impl ClientKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Web => "web",
            Self::Desktop => "desktop",
            Self::Cli => "cli",
            Self::Android => "android",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "web" => Some(Self::Web),
            "desktop" => Some(Self::Desktop),
            "cli" => Some(Self::Cli),
            "android" => Some(Self::Android),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeliveryState {
    Inbox,
    Request,
}

/// Sanitizes an untrusted device label by stripping control and bidi characters
/// and clamping to `MAX_DEVICE_LABEL_CHARS`.
pub fn sanitize_device_label(input: &str) -> String {
    let mut out = String::new();
    for c in input.chars() {
        if c.is_control()
            || matches!(
                c,
                '\u{061c}'
                    | '\u{200e}'..='\u{200f}'
                    | '\u{2028}'..='\u{202e}'
                    | '\u{2066}'..='\u{206f}'
                    | '\u{feff}'
            )
        {
            continue;
        }
        if out.chars().count() >= MAX_DEVICE_LABEL_CHARS {
            break;
        }
        out.push(c);
    }
    let trimmed = out.trim();
    if trimmed.is_empty() {
        "Device".to_owned()
    } else {
        trimmed.to_owned()
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RegisterDeviceRequest {
    /// Base64URL-unpadded device public key, [`INBOX_PUBLIC_KEY_BYTES`] long.
    pub public_key: String,
    pub label: String,
    pub client_kind: ClientKind,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RegisterDeviceResponse {
    pub device_id: String,
    pub fingerprint: String,
    pub created: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct InboxDeviceInfo {
    pub device_id: String,
    pub public_key: String,
    pub fingerprint: String,
    pub label: String,
    pub client_kind: ClientKind,
    pub created_unix: u64,
    pub last_seen_unix: u64,
    pub unacknowledged: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ListDevicesResponse {
    pub devices: Vec<InboxDeviceInfo>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct LookupRecipientsRequest {
    pub handles: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct LookupDeviceKey {
    pub device_id: String,
    /// Base64URL-unpadded device public key, [`INBOX_PUBLIC_KEY_BYTES`] long.
    pub public_key: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct LookupRecipientEntry {
    pub handle: String,
    pub available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub devices: Vec<LookupDeviceKey>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct LookupRecipientsResponse {
    pub recipients: Vec<LookupRecipientEntry>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DeviceEnvelopeInput {
    pub device_id: String,
    /// Base64URL-unpadded sealed inbox envelope, exactly [`INBOX_ENVELOPE_BYTES`] long.
    pub ciphertext: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RecipientDeliveryInput {
    pub handle: String,
    pub envelopes: Vec<DeviceEnvelopeInput>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct CreateDeliveriesRequest {
    pub deliveries: Vec<RecipientDeliveryInput>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sender_device_id: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeliveryOutcomeStatus {
    Delivered,
    AlreadyDelivered,
    Unavailable,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RecipientDeliveryResult {
    pub handle: String,
    pub status: DeliveryOutcomeStatus,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct CreateDeliveriesResponse {
    pub results: Vec<RecipientDeliveryResult>,
}

#[derive(Serialize, Deserialize)]
pub struct InboxItem {
    pub delivery_id: String,
    pub transfer_id: TransferId,
    pub sender_account_id: String,
    pub sender_handle: String,
    pub is_self: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sender_device_id: Option<String>,
    /// Base64URL-unpadded public key of the sending device, kept with the delivery so it can be
    /// checked even after that device is gone. Older servers leave it out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sender_device_key: Option<String>,
    pub state: DeliveryState,
    pub created_unix: u64,
    pub read_unix: Option<u64>,
    pub transfer_status: crate::TransferStatus,
    pub expires_unix: u64,
    pub max_downloads: u16,
    pub download_count: u32,
    pub envelope: crate::Envelope,
    /// Base64URL-unpadded sealed inbox envelope for the requesting `device_id`,
    /// or `None` if this device was registered after the delivery was sent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ciphertext: Option<String>,
}

/// Asks for someone's current inbox device keys, to compare safety numbers with them.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ContactKeysRequest {
    pub handle: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ContactDevice {
    pub device_id: String,
    /// Base64URL-unpadded device public key, [`INBOX_PUBLIC_KEY_BYTES`] long.
    pub public_key: String,
    pub label: String,
    pub client_kind: ClientKind,
    pub created_unix: u64,
}

/// The keys a sender would seal to right now. Answered only for yourself and for people you
/// already exchange deliveries with, or who accept deliveries from you.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ContactKeysResponse {
    pub handle: String,
    pub account_id: String,
    pub devices: Vec<ContactDevice>,
}

#[derive(Serialize, Deserialize)]
pub struct InboxListResponse {
    pub items: Vec<InboxItem>,
    pub unread_count: u32,
    pub requests_count: u32,
    pub unacknowledged_devices: u32,
    pub policy: InboxPolicy,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct InboxPeer {
    pub handle: String,
    pub created_unix: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct InboxSettingsResponse {
    pub policy: InboxPolicy,
    pub approved: Vec<InboxPeer>,
    pub blocked: Vec<InboxPeer>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct UpdateInboxSettingsRequest {
    pub policy: InboxPolicy,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct BlockHandleRequest {
    pub handle: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "event", rename_all = "snake_case")]
pub enum InboxEvent {
    Sync {
        unread_count: u32,
        requests_count: u32,
        unacknowledged_devices: u32,
    },
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitizes_device_labels() {
        assert_eq!(
            sanitize_device_label("  Firefox\x1b[31m\u{202e}\n "),
            "Firefox[31m"
        );
        assert_eq!(sanitize_device_label("\x00\n\t"), "Device");
        let long = "a".repeat(120);
        assert_eq!(
            sanitize_device_label(&long).chars().count(),
            MAX_DEVICE_LABEL_CHARS
        );
    }

    #[test]
    fn reads_only_hyphenated_uuids() {
        let id = uuid_bytes("0123abcd-4567-89ef-ABCD-0123456789ab").unwrap();
        assert_eq!(id[0], 0x01);
        assert_eq!(id[15], 0xab);
        for bad in [
            "",
            "0123abcd456789efabcd0123456789ab",
            "0123abcd-4567-89ef-abcd-0123456789a",
            "0123abcd-4567-89ef-abcd-0123456789abc",
            "0123abcd-4567-89ef-abcd/0123456789ab",
            "../../me-4567-89ef-abcd-0123456789ab",
            "0123abcd-4567-89ef-abcd-0123456789a?",
            "+123abcd-4567-89ef-abcd-0123456789ab",
            "0123abcd-4567-89ef-abcd-0123456789\u{e9}",
        ] {
            assert!(uuid_bytes(bad).is_none(), "{bad}");
        }
    }
}

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct TransferId(pub [u8; 16]);
impl TryFrom<String> for TransferId {
    type Error = &'static str;
    fn try_from(s: String) -> Result<Self, Self::Error> {
        let mut id = [0; 16];
        if s.len() != 22 || URL_SAFE_NO_PAD.decode_slice(s, &mut id).ok() != Some(16) {
            return Err("invalid transfer ID");
        }
        Ok(Self(id))
    }
}
impl From<TransferId> for String {
    fn from(id: TransferId) -> Self {
        URL_SAFE_NO_PAD.encode(id.0)
    }
}
#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum KdfAlgorithm {
    Argon2id,
}
#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PassphraseParams {
    pub alg: KdfAlgorithm,
    pub m_kib: u32,
    pub t: u32,
    pub p: u32,
    pub salt: [u8; 16],
}
impl PassphraseParams {
    pub fn with_salt(salt: [u8; 16]) -> Self {
        Self {
            alg: KdfAlgorithm::Argon2id,
            m_kib: 65536,
            t: 3,
            p: 1,
            salt,
        }
    }
}
impl PassphraseParams {
    pub fn within_v1_bounds(&self) -> bool {
        (65536..=262144).contains(&self.m_kib)
            && (3..=6).contains(&self.t)
            && (1..=4).contains(&self.p)
    }
}
#[derive(Serialize, Deserialize)]
pub struct Envelope {
    pub protocol_version: u8,
    pub passphrase_params: Option<PassphraseParams>,
    pub key_commitment: [u8; 32],
    #[serde(with = "metadata_blob")]
    pub encrypted_metadata: Vec<u8>,
    pub segment_size_mib: u16,
    pub segment_count: u16,
    pub total_encrypted_size: u64,
}
#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum PayloadType {
    SingleFile,
    ZipStream,
}
#[derive(Serialize, Deserialize, Clone)]
pub struct ManifestEntry {
    pub path: String,
    pub size: u64,
}
#[derive(Serialize, Deserialize, Clone)]
pub struct Metadata {
    pub schema_version: u8,
    pub payload_type: PayloadType,
    pub display_name: String,
    pub mime_type: String,
    pub total_plaintext_size: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub manifest: Option<Vec<ManifestEntry>>,
    /// The sender's X25519 public key for nearby transfers, base64url: a receiver on the same
    /// network checks that whoever serves the file is the sender. Absent when the sender's app
    /// does not serve nearby. Readers that predate it ignore it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub nearby_sender: Option<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TransferStatus {
    Uploading,
    Completed,
    Expired,
    Aborted,
    Deleted,
    Tombstoned,
    Purged,
}
#[derive(Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SenderState {
    Uploading,
    Retrying,
}
#[derive(Clone, Copy, Serialize, Deserialize)]
pub struct SenderBeat {
    pub segment_index: u16,
    pub segment_bytes: u64,
    pub state: SenderState,
    /// Total encrypted bytes uploaded across all in-flight (uncommitted) pieces.
    #[serde(default)]
    pub in_flight_bytes: u64,
    /// Smoothed sender upload speed in bytes a second across all parallel pieces.
    #[serde(default)]
    pub bytes_per_sec: u64,
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "event", rename_all = "snake_case")]
pub enum Event {
    SegmentReady {
        segment_index: u16,
    },
    TransferCompleted,
    TransferAborted,
    SenderEdge {
        segment_index: u16,
        segment_bytes: u64,
        #[serde(default)]
        in_flight_bytes: u64,
        #[serde(default)]
        bytes_per_sec: u64,
    },
    SenderStalled,
    SenderResumed,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    AnonymousPaused,
    FreePaused,
    TransferBusy,
    Forbidden,
    VerificationRequired,
    InvalidEnvelope,
    NotFound,
    Unauthorized,
    QuotaExceeded,
    DownloadRetryLimit,
    RateLimited,
    Conflict,
    ServiceUnavailable,
    InternalError,
    InvalidRequest,
    /// The service is full right now. Retry after the `Retry-After` header.
    Busy,
    RecipientUnavailable,
    ProRequired,
    DeviceLimitReached,
    DeliveryLimitReached,
    InboxFull,
    /// This app is older than the oldest version the service supports (HTTP 426). Update it.
    ClientOutdated,
}
#[derive(Serialize, Deserialize)]
pub struct ApiError {
    pub code: ErrorCode,
}
#[derive(Serialize, Deserialize)]
pub struct CreateTransfer {
    pub transfer_id: TransferId,
    pub envelope: Envelope,
    pub access_verifier: [u8; 32],
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_downloads: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ttl_minutes: Option<u32>,
}
#[derive(Serialize, Deserialize)]
pub struct PresignedSegment {
    pub segment_index: u16,
    pub url: Zeroizing<String>,
    pub ciphertext_len: u64,
}
/// The current sender's link options, advertised by the server before a new upload.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TransferOptions {
    pub max_transfer_bytes: u64,
    pub max_segments: u16,
    pub min_ttl_minutes: u32,
    pub max_ttl_minutes: u32,
    pub max_downloads: u16,
    pub default_ttl_minutes: u32,
    pub default_downloads: u16,
    pub ttl_choices: Vec<u32>,
    pub download_choices: Vec<u16>,
    pub verification_required: bool,
}

/// The plans a server offers, for comparing them before signing up or upgrading. A server without
/// paid plans lists only what it has; clients show whatever arrives and never assume a plan.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PlanCatalog {
    pub plans: Vec<Plan>,
    /// A page where people can help pay for the service. Clients show a short, dismissible note
    /// pointing to it, to people who are not paying already. Absent when the server has none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub support_url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Plan {
    /// `guest`, `free_new`, `free` or `pro`. Unknown ids should still be shown by name.
    pub id: String,
    pub name: String,
    pub limits: PlanLimits,
    /// Present only for a plan that is sold here.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub price: Option<PlanPrice>,
    /// How many other people's inboxes one send can deliver to.
    #[serde(default)]
    pub delivery_recipients: u16,
    /// Whether this plan delivers to the account's own devices. Older servers leave it out.
    #[serde(default)]
    pub deliver_to_self: bool,
    /// Pieces uploaded at once.
    #[serde(default)]
    pub parallel_uploads: u8,
    /// Whether each send asks for a quick check that a person is there.
    #[serde(default)]
    pub person_check: bool,
    /// A plan this one turns into on its own, such as a new account's first week.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub becomes: Option<PlanStep>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PlanLimits {
    pub max_transfer_bytes: u64,
    pub max_ttl_minutes: u32,
    pub max_downloads: u16,
    /// Bytes all of this sender's open links may hold together.
    pub live_bytes: u64,
    /// Bytes this sender may upload in a rolling day.
    pub daily_bytes: u64,
    pub active_uploads: u8,
}

/// Amounts in the currency's minor unit (cents for USD).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PlanPrice {
    pub currency: String,
    pub monthly: u32,
    pub yearly: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PlanStep {
    pub plan: String,
    pub after_days: u16,
}

#[derive(Serialize, Deserialize)]
pub struct TransferCreated {
    pub transfer_id: TransferId,
    pub manage_token: Zeroizing<String>,
    pub first_segment: Option<PresignedSegment>,
    /// How many pieces this sender may upload at once. Older servers leave it out, meaning 1.
    #[serde(default)]
    pub parallel_uploads: u8,
    /// Absolute expiry, in seconds since 1970. Older servers omit it.
    #[serde(default)]
    pub expires_unix: Option<u64>,
}
#[derive(Serialize, Deserialize)]
pub struct TransferInfo {
    pub status: TransferStatus,
    pub envelope: Envelope,
    pub committed_segments: Vec<u16>,
}
#[derive(Serialize, Deserialize)]
pub struct PresignRequest {
    pub segment_indices: Vec<u16>,
}
#[derive(Serialize, Deserialize)]
pub struct PresignResponse {
    pub segments: Vec<PresignedSegment>,
}
#[derive(Serialize, Deserialize)]
pub struct UploadStatus {
    pub committed_segments: Vec<u16>,
    #[serde(default)]
    pub status: Option<TransferStatus>,
    #[serde(default)]
    pub download_count: u32,
    #[serde(default)]
    pub max_downloads: u16,
    #[serde(default)]
    pub downloads_remaining: u32,
    /// Absolute expiry, in seconds since 1970. Older servers omit it.
    #[serde(default)]
    pub expires_unix: Option<u64>,
}
#[derive(Serialize, Deserialize)]
pub struct StartSession {
    pub access_key: Zeroizing<[u8; 32]>,
}
#[derive(Serialize, Deserialize)]
pub struct SessionCreated {
    pub session_token: Zeroizing<String>,
}

mod metadata_blob {
    use super::*;
    use crate::MAX_ENCRYPTED_METADATA_BYTES;
    use serde::{Deserializer, Serializer, de::Error};

    pub fn serialize<S: Serializer>(bytes: &[u8], serializer: S) -> Result<S::Ok, S::Error> {
        if bytes.len() > MAX_ENCRYPTED_METADATA_BYTES {
            return Err(serde::ser::Error::custom("metadata too large"));
        }
        serializer.serialize_str(&URL_SAFE_NO_PAD.encode(bytes))
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Vec<u8>, D::Error> {
        let encoded = std::borrow::Cow::<'de, str>::deserialize(deserializer)?;
        if encoded.len() > (MAX_ENCRYPTED_METADATA_BYTES * 4).div_ceil(3) {
            return Err(D::Error::custom("metadata too large"));
        }
        let decoded = URL_SAFE_NO_PAD
            .decode(encoded.as_bytes())
            .map_err(|_| D::Error::custom("invalid metadata encoding"))?;
        if decoded.len() > MAX_ENCRYPTED_METADATA_BYTES {
            return Err(D::Error::custom("metadata too large"));
        }
        Ok(decoded)
    }
}

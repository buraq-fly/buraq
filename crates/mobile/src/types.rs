// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! UniFFI records, errors, and foreign callback interfaces shared between Rust and Kotlin.

use buraq_client::{http, receive};
use std::sync::Arc;

#[derive(Debug, thiserror::Error, uniffi::Error)]
pub enum MobileError {
    #[error("{detail}")]
    Problem {
        detail: String,
        hint: Option<String>,
        cancelled: bool,
        passphrase: bool,
        missing: bool,
        outdated: bool,
    },
}

impl MobileError {
    pub fn from_anyhow(error: anyhow::Error) -> Self {
        let info = ProblemInfo::from_anyhow(error);
        Self::Problem {
            detail: info.message,
            hint: info.hint,
            cancelled: info.cancelled,
            passphrase: info.passphrase,
            missing: info.missing,
            outdated: info.outdated,
        }
    }

    pub fn simple(message: impl Into<String>) -> Self {
        Self::Problem {
            detail: message.into(),
            hint: None,
            cancelled: false,
            passphrase: false,
            missing: false,
            outdated: false,
        }
    }
}

#[derive(Clone, Debug, uniffi::Record)]
pub struct ProblemInfo {
    pub message: String,
    pub hint: Option<String>,
    pub cancelled: bool,
    pub passphrase: bool,
    pub missing: bool,
    pub outdated: bool,
}

impl ProblemInfo {
    pub fn from_anyhow(error: anyhow::Error) -> Self {
        let cancelled = buraq_client::cancelled(&error);
        let passphrase = receive::wrong_passphrase(&error);
        let missing = http::has_status(&error, http::Status::NOT_FOUND);
        let outdated = http::has_status(&error, http::Status::UPGRADE_REQUIRED);
        let hint = http::hint(&error);
        let message = if cancelled {
            "Cancelled.".to_owned()
        } else {
            let text = error.to_string();
            let mut chars = text.chars();
            match chars.next() {
                Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
                None => "Something went wrong.".to_owned(),
            }
        };
        Self {
            message,
            hint,
            cancelled,
            passphrase,
            missing,
            outdated,
        }
    }
}

#[derive(Clone, Debug, uniffi::Record)]
pub struct LocalInterface {
    pub ip: String,
    pub broadcast: Option<String>,
}

/// Platform OS hooks implemented in Kotlin (Android Keystore, WakeLock, MulticastLock, interfaces).
#[uniffi::export(with_foreign)]
pub trait PlatformBridge: Send + Sync {
    fn keystore_get_or_create(
        &self,
        account: String,
        create: Option<Vec<u8>>,
    ) -> Result<Option<Vec<u8>>, MobileError>;
    fn set_awake(&self, busy: bool);
    fn set_multicast_lock(&self, active: bool);
    fn local_ipv4_interfaces(&self) -> Vec<LocalInterface>;
}

/// Chunked stream reader implemented in Kotlin over Android's ContentResolver InputStream.
#[uniffi::export(with_foreign)]
pub trait ByteReader: Send + Sync {
    /// Reads up to `max_bytes`; an empty vector signals EOF.
    fn read_chunk(&self, max_bytes: u32) -> Result<Vec<u8>, MobileError>;
    fn close_reader(&self);
}

#[uniffi::export(with_foreign)]
pub trait ContentOpener: Send + Sync {
    fn open_reader(&self, id: String) -> Result<Arc<dyn ByteReader>, MobileError>;
    /// Verifies that the underlying Android content item has not changed since inspection.
    fn verify_unchanged(&self, id: String) -> Result<(), MobileError>;
}

#[derive(Clone, Debug, uniffi::Record)]
pub struct ContentDescriptor {
    pub id: String,
    pub name: String,
    pub size: u64,
    pub mime_type: Option<String>,
    /// Original Android content URI, stored in upload checkpoints for resume.
    pub uri: Option<String>,
}

#[derive(Clone, Debug, uniffi::Record)]
pub struct SignOutResult {
    pub remote_revoked: bool,
    pub remote_note: Option<String>,
}

#[derive(Clone, Debug, uniffi::Record)]
pub struct PendingUploadInfo {
    pub id: String,
    pub name: String,
    pub size: u64,
    pub expires: u64,
    pub sources: Vec<String>,
    pub link: Option<String>,
}

#[derive(Clone, Debug, uniffi::Record)]
pub struct SelectionInfo {
    pub id: u64,
    pub name: String,
    pub files: u32,
    pub size: u64,
    pub packed: bool,
}

#[derive(Clone, Debug, uniffi::Record)]
pub struct SendChoice {
    pub ttl_minutes: Option<u32>,
    pub max_downloads: Option<u32>,
    pub passphrase: Option<String>,
    pub guest: bool,
    pub recipients: Vec<String>,
    pub include_passphrase: bool,
    pub include_new_devices: bool,
    pub turnstile_token: Option<String>,
}

#[derive(Clone, Debug, uniffi::Record)]
pub struct DeliveryOutcome {
    pub handle: String,
    pub status: String,
}

#[derive(Clone, Debug, uniffi::Record)]
pub struct SentInfo {
    pub id: String,
    pub name: String,
    pub size: u64,
    pub ttl_minutes: Option<u32>,
    pub max_downloads: Option<u32>,
    pub expires_unix: Option<u64>,
    pub locked: bool,
    pub delivered: Vec<DeliveryOutcome>,
}

#[uniffi::export(with_foreign)]
pub trait SendCallbacks: Send + Sync {
    fn on_link(&self, job_id: u64, link: String, sent: SentInfo);
    /// Blocks until the Android Turnstile bottom sheet returns a token, or None to fall back to browser.
    fn on_turnstile_needed(&self, job_id: u64, action: String) -> Option<String>;
    fn on_browser_verify(&self, job_id: u64, code: String, browser_url: String, device_url: String);
    fn on_verified(&self, job_id: u64);
    fn on_activity(&self, job_id: u64, label: String);
    fn on_progress(&self, job_id: u64, done: u64, total: u64, bytes_per_sec: u64);
    fn on_nearby(&self, job_id: u64, code: Option<String>, receiving: u32, received: u32);
    fn on_link_warning(&self, job_id: u64, message: String);
    fn on_done(&self, job_id: u64);
    fn on_failed(&self, job_id: u64, problem: ProblemInfo);
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum InputKind {
    Link,
    NearbyCode,
    Unknown,
}

#[derive(Clone, Debug, uniffi::Record)]
pub struct FileDetailsInfo {
    pub name: String,
    pub size: u64,
    pub archive: bool,
    pub mime_type: String,
}

#[derive(Clone, Debug, uniffi::Record)]
pub struct FoundLinkInfo {
    pub id: u64,
    pub host: String,
    pub locked: bool,
    pub live: bool,
    pub file: Option<FileDetailsInfo>,
}

#[uniffi::export(with_foreign)]
pub trait ReceiveCallbacks: Send + Sync {
    fn on_activity(&self, job_id: u64, label: String);
    fn on_sender_edge(
        &self,
        job_id: u64,
        done: u64,
        total: u64,
        ready: u64,
        next_left: Option<u64>,
        bytes_per_sec: u64,
    );
    fn on_progress(&self, job_id: u64, done: u64, total: u64, bytes_per_sec: u64);
    fn on_done(
        &self,
        job_id: u64,
        staged_path: String,
        display_name: String,
        mime_type: String,
        via_nearby: bool,
    );
    fn on_failed(&self, job_id: u64, problem: ProblemInfo);
}

#[uniffi::export(with_foreign)]
pub trait NearbyFindCallbacks: Send + Sync {
    fn on_offer(&self, search_id: u64, name: String, size: u64, archive: bool, files: u64);
    fn on_progress(&self, search_id: u64, done: u64, total: u64);
    fn on_done(&self, search_id: u64, staged_path: String, display_name: String, mime_type: String);
    fn on_failed(&self, search_id: u64, problem: ProblemInfo);
}

#[derive(Clone, Debug, uniffi::Record)]
pub struct QuotaInfo {
    pub max_transfer_bytes: u64,
    pub max_ttl_minutes: u32,
    pub max_downloads: u32,
    pub daily_bytes: u64,
    pub live_bytes: u64,
}

#[derive(Clone, Debug, uniffi::Record)]
pub struct UnseenGiftInfo {
    pub id: i64,
    pub period: String,
    pub from_handle: Option<String>,
    pub note: String,
    pub starts_at: String,
    pub ends_at: String,
}

#[derive(Clone, Debug, uniffi::Record)]
pub struct AccountInfo {
    pub username: String,
    pub tier: String,
    pub pro_until: Option<String>,
    pub unseen_gift: Option<UnseenGiftInfo>,
    pub is_new: bool,
    pub max_delivery_recipients: u32,
    pub deliver_to_self: bool,
    pub remaining_daily_bytes: Option<u64>,
    pub remaining_live_bytes: Option<u64>,
    pub quota: Option<QuotaInfo>,
}

#[derive(Clone, Debug, uniffi::Record)]
pub struct TransferOptionsInfo {
    pub max_transfer_bytes: u64,
    pub max_ttl_minutes: u32,
    pub default_ttl_minutes: u32,
    pub max_downloads: u32,
    pub default_max_downloads: u32,
    pub unlimited_downloads: bool,
    pub human_check_required: bool,
    pub deliver_to_self: bool,
    pub max_delivery_recipients: u32,
}

#[derive(Clone, Debug, uniffi::Record)]
pub struct PlanLimitInfo {
    pub tier: String,
    pub max_transfer_bytes: u64,
    pub max_ttl_minutes: u32,
    pub max_downloads: u32,
    pub live_bytes: u64,
    pub daily_bytes: u64,
    pub active_uploads: u32,
}

#[derive(Clone, Debug, uniffi::Record)]
pub struct PlansInfo {
    pub support_url: Option<String>,
    pub pro_monthly_cents: Option<u64>,
    pub pro_yearly_cents: Option<u64>,
    pub pro_currency: Option<String>,
    pub tiers: Vec<PlanLimitInfo>,
}

#[derive(Clone, Debug, uniffi::Record)]
pub struct SupportInfo {
    pub url: Option<String>,
    pub monero: Option<String>,
    pub bitcoin: Option<String>,
}

#[derive(Clone, Debug, uniffi::Record)]
pub struct BillingCheckoutInfo {
    pub transaction_id: String,
    pub period: String,
    pub state: String,
    pub changes_at: Option<String>,
    pub cancel_at_period_end: bool,
}

#[derive(Clone, Debug, uniffi::Record)]
pub struct BillingStatusInfo {
    pub enabled: bool,
    pub gifts_enabled: bool,
    pub environment: Option<String>,
    pub client_token: Option<String>,
    pub can_manage: bool,
    pub payment_pending: bool,
    pub checkout: Option<BillingCheckoutInfo>,
}

#[derive(Clone, Debug, uniffi::Record)]
pub struct GiftCheckInfo {
    pub eligible: bool,
    pub handle: Option<String>,
    pub stacks: bool,
    pub reason: Option<String>,
}

#[derive(Clone, Debug, uniffi::Record)]
pub struct GiftStartInfo {
    pub transaction_id: String,
    pub receipt_token: String,
    pub recipient_handle: String,
}

#[derive(Clone, Debug, uniffi::Record)]
pub struct GiftRefreshInfo {
    pub state: String,
    pub payment_pending: bool,
}

#[derive(Clone, Debug, uniffi::Record)]
pub struct PasskeyChallengeInfo {
    pub ceremony: String,
    pub request_json: String,
}

#[uniffi::export(with_foreign)]
pub trait BrowserAuthCallbacks: Send + Sync {
    fn on_code(&self, code: String, browser_url: String, device_url: String, expires_in: u64);
    fn on_signed_in(&self, account: AccountInfo);
    fn on_failed(&self, problem: ProblemInfo);
}

#[derive(Clone, Debug, uniffi::Record)]
pub struct LinkRowInfo {
    pub id: String,
    pub name: String,
    pub size: u64,
    pub created: u64,
    pub expires: u64,
    pub state: String,
    pub downloads: Option<u32>,
    pub max_downloads: Option<u32>,
    pub exhausted: bool,
    pub link: Option<String>,
    pub note: Option<String>,
    pub locked: bool,
}

#[derive(Clone, Debug, uniffi::Record)]
pub struct LinkListInfo {
    pub rows: Vec<LinkRowInfo>,
    pub storage_issue: Option<String>,
}

#[derive(Clone, Debug, uniffi::Record)]
pub struct InboxItemInfo {
    pub delivery_id: String,
    pub transfer_id: String,
    pub sender_handle: String,
    pub is_self: bool,
    pub state: String,
    pub read: bool,
    pub created_unix: u64,
    pub expires_unix: Option<u64>,
    pub name: Option<String>,
    pub size: Option<u64>,
    pub archive: bool,
    pub locked: bool,
    pub link: Option<String>,
    pub verified_sender: bool,
}

#[derive(Clone, Debug, uniffi::Record)]
pub struct InboxDeviceInfo {
    pub device_id: String,
    pub label: String,
    pub client_kind: String,
    pub fingerprint: String,
    pub is_this_device: bool,
    pub unacknowledged: bool,
    pub created_unix: u64,
    pub last_seen_unix: u64,
}

#[derive(Clone, Debug, uniffi::Record)]
pub struct InboxSnapshot {
    pub enrolled: bool,
    pub unread_count: u32,
    pub policy: String,
    pub items: Vec<InboxItemInfo>,
}

#[derive(Clone, Debug, uniffi::Record)]
pub struct RecipientCheckInfo {
    pub handle: String,
    pub ok: bool,
    pub note: Option<String>,
}

#[derive(Clone, Debug, uniffi::Record)]
pub struct QrMatrixInfo {
    pub size: u32,
    /// Row-major `size * size` bytes (`1` = dark module, `0` = light).
    pub modules: Vec<u8>,
}

#[derive(Clone, Debug, uniffi::Record)]
pub struct UpdateInfo {
    pub version: String,
    pub published: String,
    pub size: u64,
    pub notes: Vec<String>,
}

#[uniffi::export(with_foreign)]
pub trait UpdateProgressCallback: Send + Sync {
    fn on_progress(&self, done: u64, total: u64);
}

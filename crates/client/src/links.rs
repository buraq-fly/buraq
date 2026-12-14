// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! Links this computer sent: how each is doing, and closing one. The records hold only what
//! revoking needs, never a link or its key.

use crate::{
    http::{self, Api},
    state::{Record, StateDir, now},
};
use anyhow::Result;
use buraq_protocol::{TransferId, TransferStatus, UploadStatus};
use reqwest::StatusCode;

/// How the transfer is doing, or `None` when the service no longer knows it.
pub fn status(id: &str, record: &Record) -> Result<Option<UploadStatus>> {
    let api = Api::new(http::origin(&record.origin)?)?;
    match http::send(
        api.http
            .get(format!("{}/upload-status", api.transfer(id)))
            .bearer_auth(record.manage_token.as_str()),
        false,
    ) {
        Ok(response) => http::json(response).map(Some),
        Err(error) if http::has_status(&error, StatusCode::NOT_FOUND) => Ok(None),
        Err(error) => Err(error),
    }
}

/// Refreshes one record and forgets a link whose expiry or server status is terminal.
pub fn refresh(state: &StateDir, id: &str, record: &Record) -> Result<Option<UploadStatus>> {
    if record.expires != 0 && record.expires <= now() {
        state.remove(id);
        return Ok(None);
    }
    if record.pending_close {
        if close_remote(&record.origin, id, &record.manage_token).is_ok() {
            state.remove(id);
            return Ok(None);
        }
        return status(id, record);
    }
    let found = status(id, record)?;
    if found.as_ref().is_none_or(ended) {
        state.remove(id);
    }
    Ok(found)
}

/// Retries remote DELETE for any transfer cancelled while offline, removing confirmed or expired ones.
pub fn drain_pending_closes(state: &StateDir) {
    let Ok(records) = state.records() else {
        return;
    };
    let current = now();
    for (id, record) in records {
        if !record.pending_close {
            continue;
        }
        if (record.expires != 0 && record.expires <= current)
            || record.manage_token.is_empty()
            || close_remote(&record.origin, &id, &record.manage_token).is_ok()
        {
            state.remove(&id);
        }
    }
}

/// True once the link can no longer be downloaded.
pub fn ended(status: &UploadStatus) -> bool {
    !matches!(
        status.status,
        Some(TransferStatus::Uploading | TransferStatus::Completed) | None
    )
}

/// True when a finite download limit has no new downloads remaining (a last download may still
/// be running during the server grace window, so the link is not yet `ended`).
pub fn exhausted(status: &UploadStatus) -> bool {
    status.max_downloads != buraq_protocol::UNLIMITED_DOWNLOADS && status.downloads_remaining == 0
}

/// True when a new receiver can still start a cloud download from this link.
pub fn can_share(status: &UploadStatus) -> bool {
    !ended(status) && !exhausted(status)
}

/// Closes a link this computer sent: its files are deleted and running downloads stop. A link
/// that already ended is simply forgotten.
pub fn close(state: &StateDir, id: &str) -> Result<()> {
    TransferId::try_from(id.to_owned()).map_err(|_| anyhow::anyhow!("invalid transfer ID"))?;
    let Some(record) = state.load(id)? else {
        crate::saved_links::SavedLinks::new(state).forget(id)?;
        return Ok(());
    };
    if record.error.is_none() && !record.manage_token.is_empty() {
        close_remote(&record.origin, id, &record.manage_token)?;
    }
    state.remove(id);
    Ok(())
}

pub(crate) fn close_remote(origin: &str, id: &str, token: &str) -> Result<()> {
    let api = Api::new(http::origin(origin)?)?;
    match http::send(api.http.delete(api.transfer(id)).bearer_auth(token), true) {
        Ok(_) => Ok(()),
        Err(error) if http::has_status(&error, StatusCode::NOT_FOUND) => Ok(()),
        Err(error) => Err(error),
    }
}

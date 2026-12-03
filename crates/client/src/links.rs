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
    let found = if record.expires != 0 && record.expires <= now() {
        None
    } else {
        status(id, record)?
    };
    if found.as_ref().is_none_or(ended) {
        state.remove(id);
    }
    Ok(found)
}

/// True once the link can no longer be downloaded.
pub fn ended(status: &UploadStatus) -> bool {
    !matches!(
        status.status,
        Some(TransferStatus::Uploading | TransferStatus::Completed) | None
    )
}

/// Closes a link this computer sent: its files are deleted and running downloads stop. A link
/// that already ended is simply forgotten.
pub fn close(state: &StateDir, id: &str) -> Result<()> {
    TransferId::try_from(id.to_owned()).map_err(|_| anyhow::anyhow!("invalid transfer ID"))?;
    let Some(record) = state.load(id)? else {
        crate::saved_links::SavedLinks::new(state).forget(id)?;
        return Ok(());
    };
    if record.error.is_none() {
        let api = Api::new(http::origin(&record.origin)?)?;
        match http::send(
            api.http
                .delete(api.transfer(id))
                .bearer_auth(record.manage_token.as_str()),
            true,
        ) {
            Ok(_) => {}
            Err(error) if http::has_status(&error, StatusCode::NOT_FOUND) => {}
            Err(error) => return Err(error),
        }
    }
    state.remove(id);
    Ok(())
}

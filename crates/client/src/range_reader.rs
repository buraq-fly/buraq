// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! Keep a single signed URL while racing a silent connection against a range request.
//! Offsets here count ciphertext. The caller checkpoints authenticated plaintext only.
use crate::Cancel;
use anyhow::{Result, bail, ensure};
use bytes::Bytes;
use reqwest::{Client, Response, StatusCode, header};
use std::time::{Duration, Instant};

#[derive(Debug)]
pub(crate) struct Interrupted;
impl std::fmt::Display for Interrupted {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("storage connection interrupted")
    }
}
impl std::error::Error for Interrupted {}

pub(crate) struct RangeReader<'a> {
    client: &'a Client,
    url: &'a str,
    offset: u64,
    end: u64,
    length: u64,
    cancel: &'a Cancel,
    response: Option<Response>,
    buffered: Bytes,
    gap: f64,
}
impl<'a> RangeReader<'a> {
    pub fn new(
        client: &'a Client,
        url: &'a str,
        offset: u64,
        end: u64,
        length: u64,
        cancel: &'a Cancel,
    ) -> Self {
        Self {
            client,
            url,
            offset,
            end,
            length,
            cancel,
            response: None,
            buffered: Bytes::new(),
            gap: 6.25,
        }
    }
    async fn chunk(
        client: &Client,
        url: &str,
        offset: u64,
        end: u64,
        length: u64,
        existing: Option<Response>,
    ) -> Result<(Response, Bytes)> {
        let mut response = if let Some(r) = existing {
            r
        } else {
            let mut request = client.get(url);
            let ranged = offset > 0 || end < length;
            if ranged {
                let header_value = if end < length {
                    format!("bytes={offset}-{}", end - 1)
                } else {
                    format!("bytes={offset}-")
                };
                request = request.header(header::RANGE, header_value);
            }
            let r = request.send().await.map_err(|_| Interrupted)?;
            let status = r.status();
            if status.is_server_error() || matches!(status.as_u16(), 403 | 408 | 429) {
                return Err(Interrupted.into());
            }
            if status == StatusCode::NOT_FOUND || status == StatusCode::GONE {
                bail!("transfer segment is no longer available");
            }
            let expected_len = end - offset;
            if !ranged {
                ensure!(status == StatusCode::OK, "storage refused this download");
                ensure!(
                    r.content_length() == Some(expected_len),
                    "unexpected storage response length"
                );
            } else {
                ensure!(
                    status == StatusCode::PARTIAL_CONTENT,
                    "storage did not honor the resume range"
                );
                let expected_range = format!("bytes {offset}-{}/{length}", end - 1);
                let actual_range = r
                    .headers()
                    .get(header::CONTENT_RANGE)
                    .and_then(|h| h.to_str().ok());
                // Allow a server that honors open-ended range or exact bounded range when end == length.
                let exact_match = actual_range == Some(expected_range.as_str());
                let open_suffix = end < length
                    && actual_range
                        == Some(format!("bytes {offset}-{}/{length}", length - 1).as_str());
                ensure!(exact_match || open_suffix, "unexpected storage range");
                if exact_match {
                    ensure!(
                        r.content_length() == Some(expected_len),
                        "unexpected storage response length"
                    );
                } else {
                    ensure!(
                        r.content_length() == Some(length - offset),
                        "unexpected storage response length"
                    );
                }
            }
            r
        };
        let mut bytes = response
            .chunk()
            .await
            .map_err(|_| Interrupted)?
            .ok_or(Interrupted)?;
        let remaining = (end - offset) as usize;
        if bytes.len() > remaining {
            bytes.truncate(remaining);
        }
        Ok((response, bytes))
    }
    async fn refill(&mut self) -> Result<()> {
        self.cancel.check()?;
        let started = Instant::now();
        let primary = Self::chunk(
            self.client,
            self.url,
            self.offset,
            self.end,
            self.length,
            self.response.take(),
        );
        tokio::pin!(primary);
        let deadline = Duration::from_secs_f64((4.0 * self.gap).clamp(12.0, 25.0));
        let cancel_fut = self.cancel.cancelled_async();
        tokio::pin!(cancel_fut);
        let result = tokio::select! {
            biased;
            _ = &mut cancel_fut => return Err(crate::Cancelled.into()),
            outcome = tokio::time::timeout(deadline, async {
                tokio::select! {
                    result = &mut primary => result,
                    _ = tokio::time::sleep(Duration::from_secs(7)) => {
                        let hedge = Self::chunk(self.client, self.url, self.offset, self.end, self.length, None);
                        tokio::pin!(hedge);
                        tokio::select! {
                            result = &mut primary => match result { Ok(data) => Ok(data), Err(_) => hedge.await },
                            result = &mut hedge => match result { Ok(data) => Ok(data), Err(_) => primary.await },
                        }
                    }
                }
            }) => outcome.map_err(|_| Interrupted)??,
        };
        self.gap = 0.75 * self.gap + 0.25 * started.elapsed().as_secs_f64();
        self.response = Some(result.0);
        self.buffered = result.1;
        self.offset += self.buffered.len() as u64;
        Ok(())
    }
    pub async fn read_exact(&mut self, mut target: &mut [u8]) -> Result<()> {
        while !target.is_empty() {
            self.cancel.check()?;
            if self.buffered.is_empty() {
                self.refill().await?;
            }
            let n = self.buffered.len().min(target.len());
            target[..n].copy_from_slice(&self.buffered.split_to(n));
            target = &mut target[n..];
        }
        Ok(())
    }
}

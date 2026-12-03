// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
use crate::*;
use std::ops::Range;

#[derive(Debug, PartialEq, Eq)]
pub enum LayoutError {
    SegmentSize,
    SizeOverflow,
    SegmentCap,
    InvalidCiphertextLength,
    SegmentCount,
}

pub fn frame_count(bytes: u64) -> u64 {
    bytes.div_ceil(FRAME_BYTES).max(1)
}

pub fn frame_plain_len(total_plaintext: u64, frame: u64) -> Option<u64> {
    if frame >= frame_count(total_plaintext) {
        return None;
    }
    Some((total_plaintext - frame * FRAME_BYTES).min(FRAME_BYTES))
}

pub fn frame_cipher_len(total_plaintext: u64, frame: u64) -> Option<u64> {
    Some(frame_plain_len(total_plaintext, frame)? + TAG_BYTES)
}

#[derive(Debug, Clone)]
pub struct SegmentSpec {
    pub segment_index: u64,
    pub frame_range: Range<u64>,
    pub ciphertext_len: u64,
}

#[derive(Debug)]
pub struct Layout {
    segments: Vec<SegmentSpec>,
    total_encrypted_size: u64,
}
impl Layout {
    pub fn new(bytes: u64, size_mib: u16, cap: u16) -> Result<Self, LayoutError> {
        if !SEGMENT_SIZES_MIB.contains(&size_mib) {
            return Err(LayoutError::SegmentSize);
        }
        let frames = frame_count(bytes);
        let total_encrypted_size = bytes
            .checked_add(frames * TAG_BYTES)
            .ok_or(LayoutError::SizeOverflow)?;
        let first = if bytes <= SMALL_FILE_THRESHOLD {
            frames
        } else {
            FIRST_SEGMENT_FRAMES
        };
        let count = 1 + (frames - first).div_ceil(size_mib.into());
        if count > cap.into() {
            return Err(LayoutError::SegmentCap);
        }
        let mut segments = Vec::with_capacity(count as usize);
        let mut start = 0;
        for segment_index in 0..count {
            let end = if start == 0 {
                first
            } else {
                (start + u64::from(size_mib)).min(frames)
            };
            let cipher_end = if end == frames {
                total_encrypted_size
            } else {
                end * CIPHER_FRAME_BYTES
            };
            segments.push(SegmentSpec {
                segment_index,
                frame_range: start..end,
                ciphertext_len: cipher_end - start * CIPHER_FRAME_BYTES,
            });
            start = end;
        }
        Ok(Self {
            segments,
            total_encrypted_size,
        })
    }
    pub fn segments(&self) -> &[SegmentSpec] {
        &self.segments
    }
    pub fn total_encrypted_size(&self) -> u64 {
        self.total_encrypted_size
    }
    pub fn frame_to_segment_offset(&self, frame: u64) -> Option<(u64, u64)> {
        let index = self
            .segments
            .partition_point(|s| s.frame_range.end <= frame);
        let seg = self.segments.get(index)?;
        Some((
            seg.segment_index,
            (frame - seg.frame_range.start) * CIPHER_FRAME_BYTES,
        ))
    }
    /// Reconstruct the only possible layout from the public create request.
    pub fn from_wire(cipher_bytes: u64, size_mib: u16, count: u16) -> Result<Self, LayoutError> {
        let frames = cipher_bytes.div_ceil(CIPHER_FRAME_BYTES);
        let plain = cipher_bytes
            .checked_sub(frames * TAG_BYTES)
            .ok_or(LayoutError::InvalidCiphertextLength)?;
        if frame_count(plain) != frames {
            return Err(LayoutError::InvalidCiphertextLength);
        }
        let layout = Self::new(plain, size_mib, count.min(MAX_PROTOCOL_SEGMENTS))?;
        if layout.segments.len() != usize::from(count) {
            return Err(LayoutError::SegmentCount);
        }
        Ok(layout)
    }
}

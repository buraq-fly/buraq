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
    UnknownVersion,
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

/// How a transfer's segments are sized after the small first one. The envelope's version names
/// it, so a client that predates a form refuses the link instead of misreading its pieces.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Growth {
    /// Every later segment has the transfer's segment size. Envelope version 1.
    Even,
    /// Later segments start at `GROWING_START_FRAMES` and double up to the transfer's segment
    /// size, so a receiver can start on the first pieces within seconds even on a slow
    /// connection, while the rest of a large file still moves in few, large pieces.
    /// Envelope version 2.
    Doubling,
}

/// The first segment after the opening one, in frames, when segments grow.
pub const GROWING_START_FRAMES: u64 = 8;

impl Growth {
    /// The form an envelope version names, or `None` for a version this client does not know.
    pub fn of_envelope(version: u8) -> Option<Self> {
        match version {
            ENVELOPE_EVEN => Some(Self::Even),
            ENVELOPE_GROWING => Some(Self::Doubling),
            _ => None,
        }
    }
    /// The envelope version that names this form.
    pub fn envelope_version(self) -> u8 {
        match self {
            Self::Even => ENVELOPE_EVEN,
            Self::Doubling => ENVELOPE_GROWING,
        }
    }
}

/// Frames in the first segment of a transfer of `frames` frames holding `bytes` bytes.
fn first_segment_frames(bytes: u64, frames: u64) -> u64 {
    if bytes <= SMALL_FILE_THRESHOLD {
        frames
    } else {
        FIRST_SEGMENT_FRAMES
    }
}

/// The frame lengths of every segment, in order, without allocating anything until the count is
/// known to stay within `cap`. Every step is checked, so no input can overflow or loop long.
fn segment_lengths(
    bytes: u64,
    size_mib: u16,
    cap: u16,
    growth: Growth,
) -> Result<Vec<u64>, LayoutError> {
    if !SEGMENT_SIZES_MIB.contains(&size_mib) {
        return Err(LayoutError::SegmentSize);
    }
    let frames = frame_count(bytes);
    let first = first_segment_frames(bytes, frames);
    let size = u64::from(size_mib);
    let mut step = match growth {
        Growth::Even => size,
        Growth::Doubling => GROWING_START_FRAMES.min(size),
    };
    // Count first: the doubling part is at most a handful of segments, the rest are even.
    let mut count: u64 = 1;
    let mut covered = first;
    while covered < frames && step < size {
        covered = covered.saturating_add(step);
        count += 1;
        step = step.saturating_mul(2).min(size);
    }
    count = count.saturating_add(frames.saturating_sub(covered).div_ceil(size));
    if count > u64::from(cap) || count > u64::from(MAX_PROTOCOL_SEGMENTS) {
        return Err(LayoutError::SegmentCap);
    }
    let mut lengths = Vec::with_capacity(count as usize);
    let mut start = 0u64;
    let mut step = match growth {
        Growth::Even => size,
        Growth::Doubling => GROWING_START_FRAMES.min(size),
    };
    while start < frames || lengths.is_empty() {
        let len = if start == 0 {
            first
        } else {
            let len = step.min(frames - start);
            step = step.saturating_mul(2).min(size);
            len
        };
        lengths.push(len);
        start += len;
    }
    debug_assert_eq!(lengths.len() as u64, count);
    Ok(lengths)
}

/// How many segments a transfer of `bytes` would have, or an error past `cap`.
pub fn segment_count(
    bytes: u64,
    size_mib: u16,
    cap: u16,
    growth: Growth,
) -> Result<u16, LayoutError> {
    Ok(segment_lengths(bytes, size_mib, cap, growth)?.len() as u16)
}

#[derive(Debug)]
pub struct Layout {
    segments: Vec<SegmentSpec>,
    total_encrypted_size: u64,
    growth: Growth,
}
impl Layout {
    /// Even segments, as in envelope version 1.
    pub fn new(bytes: u64, size_mib: u16, cap: u16) -> Result<Self, LayoutError> {
        Self::with_growth(bytes, size_mib, cap, Growth::Even)
    }
    pub fn with_growth(
        bytes: u64,
        size_mib: u16,
        cap: u16,
        growth: Growth,
    ) -> Result<Self, LayoutError> {
        if bytes > MAX_TRANSFER_BYTES {
            return Err(LayoutError::SizeOverflow);
        }
        let frames = frame_count(bytes);
        let total_encrypted_size = frames
            .checked_mul(TAG_BYTES)
            .and_then(|tags| bytes.checked_add(tags))
            .ok_or(LayoutError::SizeOverflow)?;
        let lengths = segment_lengths(bytes, size_mib, cap, growth)?;
        let mut segments = Vec::with_capacity(lengths.len());
        let mut start = 0;
        for (segment_index, len) in lengths.into_iter().enumerate() {
            let end = start + len;
            let cipher_end = if end == frames {
                total_encrypted_size
            } else {
                end * CIPHER_FRAME_BYTES
            };
            segments.push(SegmentSpec {
                segment_index: segment_index as u64,
                frame_range: start..end,
                ciphertext_len: cipher_end - start * CIPHER_FRAME_BYTES,
            });
            start = end;
        }
        Ok(Self {
            segments,
            total_encrypted_size,
            growth,
        })
    }
    /// How this layout's segments grow.
    pub fn growth(&self) -> Growth {
        self.growth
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
    /// Reconstruct the only possible layout from an envelope's public fields, refusing an
    /// envelope version this client does not know.
    pub fn for_envelope(envelope: &Envelope) -> Result<Self, LayoutError> {
        let growth =
            Growth::of_envelope(envelope.protocol_version).ok_or(LayoutError::UnknownVersion)?;
        Self::from_wire_with(
            envelope.total_encrypted_size,
            envelope.segment_size_mib,
            envelope.segment_count,
            growth,
        )
    }
    /// Reconstruct the only possible even layout from the public create request.
    pub fn from_wire(cipher_bytes: u64, size_mib: u16, count: u16) -> Result<Self, LayoutError> {
        Self::from_wire_with(cipher_bytes, size_mib, count, Growth::Even)
    }
    /// Reconstruct the only possible layout of the given form from the public create request.
    pub fn from_wire_with(
        cipher_bytes: u64,
        size_mib: u16,
        count: u16,
        growth: Growth,
    ) -> Result<Self, LayoutError> {
        let frames = cipher_bytes.div_ceil(CIPHER_FRAME_BYTES);
        let plain = cipher_bytes
            .checked_sub(frames * TAG_BYTES)
            .ok_or(LayoutError::InvalidCiphertextLength)?;
        if frame_count(plain) != frames {
            return Err(LayoutError::InvalidCiphertextLength);
        }
        let layout = Self::with_growth(plain, size_mib, count.min(MAX_PROTOCOL_SEGMENTS), growth)?;
        if layout.segments.len() != usize::from(count) {
            return Err(LayoutError::SegmentCount);
        }
        Ok(layout)
    }
}

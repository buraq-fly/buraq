// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
#![forbid(unsafe_code)]

mod client;
mod inbox;
mod layout;
mod wire;
pub use client::*;
pub use inbox::*;
pub use layout::*;
pub use wire::*;

pub const PROTOCOL_VERSION: u8 = 1;
pub const FRAME_BYTES: u64 = 1 << 20;
pub const TAG_BYTES: u64 = 16;
pub const CIPHER_FRAME_BYTES: u64 = FRAME_BYTES + TAG_BYTES;
pub const SMALL_FILE_THRESHOLD: u64 = 16 * FRAME_BYTES;
pub const FIRST_SEGMENT_FRAMES: u64 = 4;
pub const SEGMENT_SIZES_MIB: [u16; 5] = [16, 32, 64, 128, 256];
pub const MAX_PROTOCOL_SEGMENTS: u16 = i16::MAX as u16;
pub const MAX_ENCRYPTED_METADATA_BYTES: usize = 16 * 1024;
pub const WEB_SEGMENT_MIB: u16 = 32;
/// The download count that means a link has no limit. It is the largest count a server stores,
/// so older clients that compare counts still see a link that never runs out.
pub const UNLIMITED_DOWNLOADS: u16 = i16::MAX as u16;
/// Downloads a link has left, or `None` when it has no limit.
pub fn downloads_left(max_downloads: u16, download_count: u32) -> Option<u32> {
    (max_downloads != UNLIMITED_DOWNLOADS)
        .then(|| u32::from(max_downloads).saturating_sub(download_count))
}
pub fn web_segment_mib(bytes: u64) -> u16 {
    if bytes <= 512 * FRAME_BYTES {
        16
    } else if bytes <= 50_000_000_000 {
        32
    } else {
        64
    }
}
pub fn native_segment_mib(bytes: u64) -> u16 {
    if bytes <= 512 * FRAME_BYTES {
        16
    } else if bytes <= 2_000_000_000 {
        32
    } else if bytes <= 10_000_000_000 {
        64
    } else if bytes <= 50_000_000_000 {
        128
    } else {
        256
    }
}

/// Largest payload that can fit in a v1 layout.
pub const MAX_TRANSFER_BYTES: u64 = (FIRST_SEGMENT_FRAMES
    + (MAX_PROTOCOL_SEGMENTS as u64 - 1) * SEGMENT_SIZES_MIB[SEGMENT_SIZES_MIB.len() - 1] as u64)
    * FRAME_BYTES;

/// Choose the preferred size, or the smallest retry unit on a slow connection,
/// while fitting the segment budget provided by the receiving server.
pub fn upload_segment_mib(
    bytes: u64,
    preferred: u16,
    slow: bool,
    cap: u16,
) -> Result<u16, LayoutError> {
    if cap == 0 {
        return Err(LayoutError::SegmentCap);
    }
    let frames = frame_count(bytes);
    let fits = |mib| {
        bytes <= SMALL_FILE_THRESHOLD
            || frames
                .saturating_sub(FIRST_SEGMENT_FRAMES)
                .div_ceil(u64::from(mib))
                < u64::from(cap)
    };
    SEGMENT_SIZES_MIB
        .into_iter()
        .find(|&mib| (slow || mib >= preferred) && fits(mib))
        .ok_or(LayoutError::SegmentCap)
}

pub fn sanitize_filename(input: &str) -> String {
    let leaf = input.rsplit(['/', '\\']).next().unwrap_or("");
    let mut name = String::new();
    for c in leaf.chars().filter(|c| {
        !c.is_control()
            && !matches!(
                c,
                '\u{061c}'
                    | '\u{200e}'..='\u{200f}'
                    | '\u{2028}'..='\u{202e}'
                    | '\u{2066}'..='\u{206f}'
                    | '\u{feff}'
            )
    }) {
        if name.len() + c.len_utf8() > 255 {
            break;
        }
        name.push(if "<>:\"|?*".contains(c) { '_' } else { c });
    }
    let name = name.trim_end_matches([' ', '.']);
    if name.is_empty() {
        return "download".into();
    }
    let stem = name
        .split('.')
        .next()
        .unwrap()
        .trim_end()
        .to_ascii_uppercase();
    let reserved = matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) || ["COM", "LPT"].iter().any(|p| {
        stem.strip_prefix(p).is_some_and(|n| {
            matches!(
                n,
                "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
            )
        })
    });
    if reserved {
        let mut safe = format!("_{name}");
        while safe.len() > 255 {
            safe.pop();
        }
        safe.trim_end_matches([' ', '.']).into()
    } else {
        name.into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn unlimited_links_never_run_out() {
        assert_eq!(downloads_left(5, 2), Some(3));
        assert_eq!(downloads_left(5, 9), Some(0));
        assert_eq!(downloads_left(UNLIMITED_DOWNLOADS, 1_000_000), None);
        // Servers store the count in a signed 16-bit column.
        assert_eq!(i16::try_from(UNLIMITED_DOWNLOADS), Ok(i16::MAX));
    }
    #[test]
    fn dangerous_filenames() {
        for (input, expected) in [
            ("../../evil", "evil"),
            ("c:\\folder\\CON.txt", "_CON.txt"),
            ("CON .txt", "_CON .txt"),
            ("PRN", "_PRN"),
            ("AUX.log", "_AUX.log"),
            ("NUL.  ", "_NUL"),
            ("COM1", "_COM1"),
            ("COM9.bin", "_COM9.bin"),
            ("lpt1", "_lpt1"),
            ("lpt9.txt", "_lpt9.txt"),
            ("COM¹.txt", "_COM¹.txt"),
            ("a\0\u{202e}\u{2066}\u{2028}\u{feff}b", "ab"),
            ("..", "download"),
            (".", "download"),
            ("...  ", "download"),
            ("dir/", "download"),
            ("", "download"),
            ("name:stream", "name_stream"),
        ] {
            assert_eq!(sanitize_filename(input), expected, "input={input:?}");
        }
        let name = sanitize_filename(&"界".repeat(200));
        assert_eq!(name.len(), 255);
        let long_reserved = format!("CON.{}", "a".repeat(260));
        let sanitized_reserved = sanitize_filename(&long_reserved);
        assert!(sanitized_reserved.starts_with("_CON."));
        assert!(sanitized_reserved.len() <= 255);
    }
    #[test]
    fn sizes_and_limits() {
        let max = Layout::new(MAX_TRANSFER_BYTES, 256, MAX_PROTOCOL_SEGMENTS).unwrap();
        assert_eq!(max.segments().len(), usize::from(MAX_PROTOCOL_SEGMENTS));
        assert_eq!(max.frame_to_segment_offset(0), Some((0, 0)));
        assert_eq!(
            max.frame_to_segment_offset(3),
            Some((0, 3 * CIPHER_FRAME_BYTES))
        );
        assert_eq!(max.frame_to_segment_offset(4), Some((1, 0)));
        assert_eq!(
            max.frame_to_segment_offset(4 + 255),
            Some((1, 255 * CIPHER_FRAME_BYTES))
        );
        assert_eq!(max.frame_to_segment_offset(4 + 256), Some((2, 0)));
        let last_frame = frame_count(MAX_TRANSFER_BYTES) - 1;
        let (last_seg, _) = max.frame_to_segment_offset(last_frame).unwrap();
        assert_eq!(last_seg, u64::from(MAX_PROTOCOL_SEGMENTS - 1));
        assert!(Layout::new(MAX_TRANSFER_BYTES, 16, MAX_PROTOCOL_SEGMENTS).is_err());
        assert!(Layout::new(MAX_TRANSFER_BYTES + 1, 256, MAX_PROTOCOL_SEGMENTS).is_err());
        for n in [
            0,
            1,
            16 * FRAME_BYTES,
            16 * FRAME_BYTES + 1,
            MAX_TRANSFER_BYTES,
        ] {
            let l = Layout::new(n, 256, MAX_PROTOCOL_SEGMENTS).unwrap();
            let s = l.segments();
            assert_eq!(
                s[0].frame_range.end,
                if n > SMALL_FILE_THRESHOLD {
                    4
                } else {
                    frame_count(n)
                }
            );
            assert!(l.frame_to_segment_offset(frame_count(n)).is_none());
            assert_eq!(
                s.iter().map(|s| s.ciphertext_len).sum::<u64>(),
                l.total_encrypted_size()
            );
        }
        for invalid in [
            0,
            1,
            15,
            CIPHER_FRAME_BYTES + 1,
            CIPHER_FRAME_BYTES + 16,
            u64::MAX,
        ] {
            assert!(Layout::from_wire(invalid, 32, 1).is_err());
        }
    }
}

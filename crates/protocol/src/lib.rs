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

/// The version of the encryption and of the authenticated data around every frame. It stays 1
/// while the envelope gains forms: those change how data is cut into segments, never how it is
/// sealed.
pub const PROTOCOL_VERSION: u8 = 1;
/// Envelope version with even segments after the first.
pub const ENVELOPE_EVEN: u8 = 1;
/// Envelope version whose segments grow after the first: see `Growth::Doubling`.
pub const ENVELOPE_GROWING: u8 = 2;
/// How long one segment should take to upload, so a receiver following along gets a new piece
/// about this often. Sizes are picked from the sender's measured speed to fit it.
pub const SEGMENT_TARGET_SECONDS: u64 = 10;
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
/// while fitting the segment budget provided by the receiving server. Even segments.
pub fn upload_segment_mib(
    bytes: u64,
    preferred: u16,
    slow: bool,
    cap: u16,
) -> Result<u16, LayoutError> {
    upload_segment_mib_with(bytes, preferred, slow, cap, layout::Growth::Even)
}

/// The same choice for segments of the given form: the smallest allowed size at or above
/// `preferred` (any size when `slow`) that keeps the transfer within `cap` segments.
pub fn upload_segment_mib_with(
    bytes: u64,
    preferred: u16,
    slow: bool,
    cap: u16,
    growth: layout::Growth,
) -> Result<u16, LayoutError> {
    if cap == 0 {
        return Err(LayoutError::SegmentCap);
    }
    SEGMENT_SIZES_MIB
        .into_iter()
        .find(|&mib| (slow || mib >= preferred) && segment_count(bytes, mib, cap, growth).is_ok())
        .ok_or(LayoutError::SegmentCap)
}

/// The segment size to prefer for a sender measured at `bytes_per_second`: the largest allowed
/// size one segment of which uploads within `SEGMENT_TARGET_SECONDS`, never above what the file
/// size alone suggests (`by_size`). Unknown or implausible speeds keep `by_size`.
pub fn segment_mib_for_speed(by_size: u16, bytes_per_second: Option<u64>) -> u16 {
    let Some(bps) = bytes_per_second.filter(|&bps| bps > 0) else {
        return by_size;
    };
    let budget = bps.saturating_mul(SEGMENT_TARGET_SECONDS);
    let by_speed = SEGMENT_SIZES_MIB
        .into_iter()
        .rev()
        .find(|&mib| u64::from(mib) * FRAME_BYTES <= budget)
        .unwrap_or(SEGMENT_SIZES_MIB[0]);
    by_speed.min(by_size)
}

pub fn sanitize_filename(input: &str) -> String {
    let leaf = input.rsplit(['/', '\\']).next().unwrap_or("");
    let mut name = String::new();
    for c in leaf.chars().filter(|c| {
        !c.is_control()
            && !matches!(
                c,
                '\u{061c}'
                    | '\u{200b}'
                    | '\u{200e}'..='\u{200f}'
                    | '\u{2028}'..='\u{202e}'
                    | '\u{2060}'..='\u{2065}'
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

/// The name to save a received file under. The sender picks it, and a name such as `.zshenv` or
/// `.bash_profile` saved in a home folder would run as a script and stay out of sight, so a
/// leading dot gets a visible `_` before it. Senders keep using [`sanitize_filename`].
pub fn received_filename(input: &str) -> String {
    let name = sanitize_filename(input);
    if !name.starts_with('.') {
        return name;
    }
    let mut visible = format!("_{name}");
    while visible.len() > 255 {
        visible.pop();
    }
    visible.trim_end_matches([' ', '.']).into()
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
            ("in\u{200b}voice\u{2060}.pdf\u{2063}", "invoice.pdf"),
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
    fn received_files_are_never_hidden() {
        for (input, expected) in [
            (".zshenv", "_.zshenv"),
            ("../.bash_profile", "_.bash_profile"),
            ("a\\.profile", "_.profile"),
            ("\u{200b}.zshrc", "_.zshrc"),
            ("..hidden", "_..hidden"),
            (".", "download"),
            ("photo.jpg", "photo.jpg"),
            ("CON", "_CON"),
        ] {
            assert_eq!(received_filename(input), expected, "input={input:?}");
        }
        for long in [
            format!(".{}", "a".repeat(300)),
            format!(".{}", "界".repeat(200)),
        ] {
            let name = received_filename(&long);
            assert!(name.starts_with("_.") && name.len() <= 255);
        }
    }
    #[test]
    fn growing_segments_double_up_to_the_transfer_size() {
        let mib = |n: u64| n * FRAME_BYTES;
        let frames = |l: &Layout| -> Vec<u64> {
            l.segments()
                .iter()
                .map(|s| s.frame_range.end - s.frame_range.start)
                .collect()
        };
        let l = Layout::with_growth(mib(300), 64, 1000, Growth::Doubling).unwrap();
        assert_eq!(frames(&l), [4, 8, 16, 32, 64, 64, 64, 48]);
        assert_eq!(l.growth(), Growth::Doubling);
        // Smaller than the ramp: the last piece is short.
        let l = Layout::with_growth(mib(20), 256, 1000, Growth::Doubling).unwrap();
        assert_eq!(frames(&l), [4, 8, 8]);
        // A 16 MiB size grows once, from 8 to 16.
        let l = Layout::with_growth(mib(100), 16, 1000, Growth::Doubling).unwrap();
        assert_eq!(frames(&l), [4, 8, 16, 16, 16, 16, 16, 8]);
        // Small files stay one piece in either form.
        for growth in [Growth::Even, Growth::Doubling] {
            for n in [0, 1, mib(16)] {
                assert_eq!(
                    Layout::with_growth(n, 64, 1, growth)
                        .unwrap()
                        .segments()
                        .len(),
                    1
                );
            }
        }
        // Every frame lands in exactly one segment, and lengths add up.
        for n in [mib(16) + 1, mib(17), mib(28), mib(29), mib(5000) + 7] {
            for size in SEGMENT_SIZES_MIB {
                let l =
                    Layout::with_growth(n, size, MAX_PROTOCOL_SEGMENTS, Growth::Doubling).unwrap();
                let s = l.segments();
                assert_eq!(s.last().unwrap().frame_range.end, frame_count(n));
                assert!(
                    s.windows(2)
                        .all(|w| w[0].frame_range.end == w[1].frame_range.start)
                );
                assert_eq!(
                    s.iter().map(|s| s.ciphertext_len).sum::<u64>(),
                    l.total_encrypted_size()
                );
                assert_eq!(
                    segment_count(n, size, MAX_PROTOCOL_SEGMENTS, Growth::Doubling).unwrap()
                        as usize,
                    s.len()
                );
                let wire = Layout::from_wire_with(
                    l.total_encrypted_size(),
                    size,
                    s.len() as u16,
                    Growth::Doubling,
                )
                .unwrap();
                assert_eq!(wire.segments().len(), s.len());
                // The other form never accepts the same public fields by accident.
                if let Ok(even) = Layout::from_wire(l.total_encrypted_size(), size, s.len() as u16)
                {
                    assert_ne!(frames(&even), frames(&l));
                }
            }
        }
    }

    #[test]
    fn envelope_versions_name_their_form_and_unknown_ones_are_refused() {
        assert_eq!(Growth::of_envelope(1), Some(Growth::Even));
        assert_eq!(Growth::of_envelope(2), Some(Growth::Doubling));
        for v in [0, 3, 255] {
            assert_eq!(Growth::of_envelope(v), None);
        }
        assert_eq!(Growth::Doubling.envelope_version(), ENVELOPE_GROWING);
        let l = Layout::with_growth(100 * FRAME_BYTES, 32, 1000, Growth::Doubling).unwrap();
        let mut envelope = Envelope {
            protocol_version: ENVELOPE_GROWING,
            passphrase_params: None,
            key_commitment: [0; 32],
            encrypted_metadata: vec![0; 40],
            segment_size_mib: 32,
            segment_count: l.segments().len() as u16,
            total_encrypted_size: l.total_encrypted_size(),
        };
        assert!(Layout::for_envelope(&envelope).is_ok());
        envelope.protocol_version = 3;
        assert_eq!(
            Layout::for_envelope(&envelope).unwrap_err(),
            LayoutError::UnknownVersion
        );
        envelope.protocol_version = ENVELOPE_GROWING;
        for (size, count) in [
            (31, envelope.segment_count),
            (32, 0),
            (32, envelope.segment_count + 1),
            (32, u16::MAX),
        ] {
            envelope.segment_size_mib = size;
            envelope.segment_count = count;
            assert!(Layout::for_envelope(&envelope).is_err());
        }
    }

    #[test]
    fn segment_sizes_follow_the_senders_speed() {
        let mbps = |n: u64| Some(n * 1_000_000);
        assert_eq!(segment_mib_for_speed(64, None), 64);
        assert_eq!(segment_mib_for_speed(64, Some(0)), 64);
        assert_eq!(segment_mib_for_speed(64, mbps(1)), 16);
        assert_eq!(segment_mib_for_speed(64, mbps(2)), 16);
        assert_eq!(segment_mib_for_speed(64, mbps(4)), 32);
        assert_eq!(segment_mib_for_speed(64, mbps(8)), 64);
        assert_eq!(segment_mib_for_speed(64, mbps(100)), 64);
        assert_eq!(segment_mib_for_speed(256, mbps(100)), 256);
        assert_eq!(segment_mib_for_speed(256, Some(u64::MAX)), 256);
        // The cap still wins: a huge file on a slow link takes larger pieces to fit.
        let huge = 2_000 * 16 * FRAME_BYTES;
        assert_eq!(
            upload_segment_mib_with(huge, 16, false, 1000, Growth::Doubling).unwrap(),
            64
        );
        assert!(upload_segment_mib_with(huge, 16, false, 0, Growth::Doubling).is_err());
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

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! Everything read from a server, a link or another device before any key is involved.
#![no_main]
#![forbid(unsafe_code)]
use buraq_crypto_core::{MasterKey, inbox, nearby};
use buraq_protocol::{
    CIPHER_FRAME_BYTES, ClientId, CreateTransfer, Envelope, Layout, TransferCreated, TransferId,
    TransferInfo, UploadStatus, received_filename, sanitize_device_label, sanitize_filename,
};
use libfuzzer_sys::fuzz_target;

fuzz_target!(|bytes: &[u8]| {
    if let Ok(envelope) = serde_json::from_slice::<Envelope>(bytes) {
        check_layout(&envelope);
    }
    let _ = serde_json::from_slice::<CreateTransfer>(bytes);
    let _ = serde_json::from_slice::<TransferCreated>(bytes);
    let _ = serde_json::from_slice::<TransferInfo>(bytes);
    let _ = serde_json::from_slice::<UploadStatus>(bytes);

    // The same fields without the JSON around them, so sizes are explored quickly.
    if let Some((head, _)) = bytes.split_first_chunk::<13>() {
        check_layout(&Envelope {
            protocol_version: head[0] % 4,
            passphrase_params: None,
            key_commitment: [0; 32],
            encrypted_metadata: Vec::new(),
            segment_size_mib: u16::from_be_bytes([head[1], head[2]]),
            segment_count: u16::from_be_bytes([head[3], head[4]]),
            total_encrypted_size: u64::from_be_bytes(head[5..].try_into().unwrap()),
        });
    }

    let Ok(text) = std::str::from_utf8(bytes) else {
        return;
    };
    let _ = ClientId::parse(text);
    let _ = TransferId::try_from(text.to_owned());
    let _ = MasterKey::from_fragment(text);
    let _ = inbox::parse_root_key_fragment(text);
    let _ = inbox::decode_public_key(text);
    let _ = nearby::looks_like_code(text);
    let _ = nearby::Code::parse(text);
    let _ = sanitize_device_label(text);
    let name = sanitize_filename(text);
    assert!(!name.is_empty() && name != "." && name != "..");
    assert!(!name.contains(['/', '\\', '\0']));
    let saved = received_filename(text);
    assert!(!saved.is_empty() && !saved.starts_with('.') && saved.len() <= 255);
    assert!(!saved.contains(['/', '\\', '\0']));
});

/// A layout that is accepted covers every byte exactly once, in order.
fn check_layout(envelope: &Envelope) {
    let Ok(layout) = Layout::for_envelope(envelope) else {
        return;
    };
    assert_eq!(layout.segments().len(), usize::from(envelope.segment_count));
    let (mut frame, mut bytes) = (0, 0);
    for segment in layout.segments() {
        assert_eq!(segment.frame_range.start, frame);
        assert!(segment.frame_range.end > frame);
        frame = segment.frame_range.end;
        bytes += segment.ciphertext_len;
    }
    assert_eq!(bytes, envelope.total_encrypted_size);
    assert_eq!(frame, bytes.div_ceil(CIPHER_FRAME_BYTES));
}

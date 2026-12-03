// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
#![no_main]
#![forbid(unsafe_code)]
use buraq_crypto_core::{MasterKey, OpenedTransfer, open_transfer};
use buraq_protocol::{CIPHER_FRAME_BYTES, Envelope, TransferId};
use libfuzzer_sys::fuzz_target;
use std::sync::LazyLock;

static FIXTURE: LazyLock<(MasterKey, TransferId, OpenedTransfer)> = LazyLock::new(|| {
    let v: serde_json::Value =
        serde_json::from_str(include_str!("../../test-vectors/v1.json")).unwrap();
    let key = MasterKey::from_fragment(v["master_fragment"].as_str().unwrap()).unwrap();
    let id = TransferId(
        hex::decode(v["transfer_id_hex"].as_str().unwrap())
            .unwrap()
            .try_into()
            .unwrap(),
    );
    let case = &v["cases"][0];
    let envelope = Envelope {
        protocol_version: 1,
        passphrase_params: None,
        key_commitment: hex::decode(case["subkeys_hex"]["commit"].as_str().unwrap())
            .unwrap()
            .try_into()
            .unwrap(),
        encrypted_metadata: hex::decode(case["encrypted_metadata_hex"].as_str().unwrap()).unwrap(),
        segment_size_mib: 32,
        segment_count: 1,
        total_encrypted_size: CIPHER_FRAME_BYTES + 19,
    };
    let opened = open_transfer(&key, id, &envelope, None).unwrap();
    (key, id, opened)
});
fuzz_target!(|bytes: &[u8]| {
    let (key, id, opened) = &*FIXTURE;
    if let Ok(envelope) = serde_json::from_slice::<Envelope>(bytes) {
        let _ = open_transfer(key, *id, &envelope, None);
    }
    // Resume at the short final frame so small mutated inputs reach tag verification.
    let mut stream = opened.decryptor(1).unwrap();
    for part in bytes.chunks(11) {
        if stream.push(part, |_| Ok(())).is_err() {
            break;
        }
    }
    let _ = stream.finish();
});

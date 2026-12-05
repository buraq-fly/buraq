// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
#![forbid(unsafe_code)]

use buraq_crypto_core::*;
use buraq_protocol::*;
use proptest::prelude::*;
use rand_core::{CryptoRng, RngCore};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

struct VectorNonce;
impl CryptoRng for VectorNonce {}
impl RngCore for VectorNonce {
    fn next_u32(&mut self) -> u32 {
        unreachable!()
    }
    fn next_u64(&mut self) -> u64 {
        unreachable!()
    }
    fn fill_bytes(&mut self, out: &mut [u8]) {
        for (i, b) in out.iter_mut().enumerate() {
            *b = i as u8;
        }
    }
    fn try_fill_bytes(&mut self, out: &mut [u8]) -> Result<(), rand_core::Error> {
        self.fill_bytes(out);
        Ok(())
    }
}
fn fixture(n: u64, id: TransferId) -> (PreparedUpload, OpenedTransfer) {
    let master = MasterKey::generate(&mut VectorNonce).unwrap();
    let metadata = Metadata {
        schema_version: 1,
        payload_type: PayloadType::SingleFile,
        display_name: "test".into(),
        mime_type: "text/plain".into(),
        total_plaintext_size: n,
        manifest: None,
        nearby_sender: None,
    };
    let upload = prepare_upload(
        &master,
        id,
        &metadata,
        None,
        16,
        Growth::Even,
        &mut VectorNonce,
    )
    .unwrap();
    let opened = open_transfer(&master, id, &upload.envelope, None).unwrap();
    (upload, opened)
}
fn encode(mut stream: StreamEncryptor, input: &[u8], chunk: usize) -> Vec<u8> {
    let mut out = Vec::new();
    let mut sink = |bytes: &[u8]| {
        out.extend(bytes);
        Ok(())
    };
    for block in input.chunks(chunk) {
        stream.push(block, &mut sink).unwrap();
    }
    stream.finish(sink).unwrap();
    out
}

#[test]
fn independent_v1_vectors() {
    let vectors: serde_json::Value =
        serde_json::from_str(include_str!("../../../test-vectors/v1.json")).unwrap();
    let master = MasterKey::from_fragment(vectors["master_fragment"].as_str().unwrap()).unwrap();
    assert_eq!(master.fragment().as_str(), vectors["master_fragment"]);
    let id = TransferId(
        hex::decode(vectors["transfer_id_hex"].as_str().unwrap())
            .unwrap()
            .try_into()
            .unwrap(),
    );
    let metadata: Metadata =
        serde_json::from_str(vectors["metadata_utf8"].as_str().unwrap()).unwrap();
    for case in vectors["cases"].as_array().unwrap() {
        let pass = case["passphrase"]
            .as_str()
            .map(|s| Zeroizing::new(s.as_bytes().to_vec()));
        let p = PassphraseParams::with_salt(std::array::from_fn(|i| 16 + i as u8));
        let mut upload = prepare_upload(
            &master,
            id,
            &metadata,
            pass.as_ref().map(|s| (&p, s)),
            32,
            Growth::Even,
            &mut VectorNonce,
        )
        .unwrap();
        assert_eq!(
            hex::encode(&upload.envelope.encrypted_metadata),
            case["encrypted_metadata_hex"]
        );
        assert_eq!(
            hex::encode(upload.envelope.key_commitment),
            case["subkeys_hex"]["commit"]
        );
        assert_eq!(
            hex::encode(upload.access_verifier),
            case["access_verifier_hex"]
        );
        let opened = open_transfer(&master, id, &upload.envelope, pass.as_ref()).unwrap();
        assert_eq!(
            hex::encode(opened.access_key()),
            case["subkeys_hex"]["access"]
        );
        assert!(verify_access(opened.access_key(), &upload.access_verifier));
        assert!(!verify_access(&[0; 32], &upload.access_verifier));
        let bytes = encode(
            upload.stream,
            &vec![b'A'; metadata.total_plaintext_size as usize],
            7001,
        );
        for (i, frame) in bytes.chunks(CIPHER_FRAME_BYTES as usize).enumerate() {
            assert_eq!(hex::encode(Sha256::digest(frame)), case["frame_sha256"][i]);
            assert_eq!(
                hex::encode(&frame[frame.len() - 16..]),
                case["frame_tags_hex"][i]
            );
        }
        if pass.is_some() {
            let wrong = Zeroizing::new(b"incorrect".to_vec());
            assert!(matches!(
                open_transfer(&master, id, &upload.envelope, Some(&wrong)),
                Err(Error::Authentication)
            ));
        }
        upload.envelope.key_commitment[0] ^= 1;
        assert!(matches!(
            open_transfer(&master, id, &upload.envelope, pass.as_ref()),
            Err(Error::Authentication)
        ));
    }
}

#[test]
fn growing_segments_round_trip_and_cannot_pose_as_even() {
    let master = MasterKey::generate(&mut VectorNonce).unwrap();
    let id = TransferId([7; 16]);
    let n = 100 * FRAME_BYTES + 5;
    let metadata = Metadata {
        schema_version: 1,
        payload_type: PayloadType::SingleFile,
        display_name: "grow".into(),
        mime_type: "application/octet-stream".into(),
        total_plaintext_size: n,
        manifest: None,
        nearby_sender: None,
    };
    let upload = prepare_upload(
        &master,
        id,
        &metadata,
        None,
        32,
        Growth::Doubling,
        &mut VectorNonce,
    )
    .unwrap();
    assert_eq!(upload.envelope.protocol_version, ENVELOPE_GROWING);
    let layout = Layout::for_envelope(&upload.envelope).unwrap();
    let lengths: Vec<u64> = layout
        .segments()
        .iter()
        .map(|s| s.frame_range.end - s.frame_range.start)
        .collect();
    assert_eq!(lengths, [4, 8, 16, 32, 32, 9]);
    let opened = open_transfer(&master, id, &upload.envelope, None).unwrap();
    assert_eq!(opened.metadata.total_plaintext_size, n);
    // Encrypt, then decrypt piece by piece along the growing layout.
    let input: Vec<u8> = (0..n).map(|i| (i % 253) as u8).collect();
    let bytes = encode(upload.stream, &input, 1 << 20);
    assert_eq!(bytes.len() as u64, layout.total_encrypted_size());
    let cipher = opened.frame_cipher();
    let mut plain = Vec::new();
    let mut offset = 0usize;
    for seg in layout.segments() {
        for frame in seg.frame_range.clone() {
            let len = frame_cipher_len(n, frame).unwrap() as usize;
            plain.extend(
                cipher
                    .decrypt_frame(frame, &bytes[offset..offset + len])
                    .unwrap(),
            );
            offset += len;
        }
    }
    assert_eq!(plain, input);
    // The same public fields read as even segments do not line up, and an unknown version is
    // refused as newer rather than as damaged.
    let mut as_even = upload.envelope;
    as_even.protocol_version = ENVELOPE_EVEN;
    assert!(open_transfer(&master, id, &as_even, None).is_err());
    as_even.protocol_version = 3;
    assert!(matches!(
        open_transfer(&master, id, &as_even, None),
        Err(Error::NewerFormat)
    ));
}

fn check_stream(n: usize, write: usize, read: usize, start: u64) {
    let (upload, opened) = fixture(n as u64, TransferId([42; 16]));
    let input: Vec<_> = (0..n).map(|i| (i % 251) as u8).collect();
    let bytes = encode(upload.stream, &input, write);
    let layout = Layout::from_wire(bytes.len() as u64, 16, upload.envelope.segment_count).unwrap();
    assert_eq!(
        layout
            .segments()
            .iter()
            .map(|s| s.ciphertext_len)
            .sum::<u64>(),
        bytes.len() as u64
    );
    let start = start % frame_count(n as u64);
    let (seg, off) = layout.frame_to_segment_offset(start).unwrap();
    let offset = layout.segments()[..seg as usize]
        .iter()
        .map(|s| s.ciphertext_len)
        .sum::<u64>()
        + off;
    let mut decoder = opened.decryptor(start).unwrap();
    let mut out = Vec::new();
    for chunk in bytes[offset as usize..].chunks(read) {
        decoder
            .push(chunk, |p| {
                out.extend_from_slice(p);
                Ok(())
            })
            .unwrap();
    }
    decoder.finish().unwrap();
    assert_eq!(out, input[(start * FRAME_BYTES) as usize..]);
}
proptest! {
    #![proptest_config(ProptestConfig::with_cases(12))]
    #[test]
    fn irregular_io(n in 0..(19usize<<20), write in 1024..300000usize, read in 1024..300000usize, start in 0..20u64) {
        check_stream(n,write,read,start);
    }
}
#[test]
fn edge_lengths() {
    for n in [0, 1, 1 << 20, 2 << 20, (1 << 20) + 1] {
        check_stream(n, 951, 38041, 0);
    }
}
#[test]
fn damaged_streams_fail_closed() {
    let id = TransferId([1; 16]);
    let (upload, opened) = fixture(2 * FRAME_BYTES, id);
    let mut bytes = encode(upload.stream, &vec![3; 2 * FRAME_BYTES as usize], 65536);
    let mut decoder = opened.decryptor(0).unwrap();
    decoder.push(&bytes[..bytes.len() - 1], |_| Ok(())).unwrap();
    assert_eq!(decoder.finish(), Err(Error::StreamLength));
    let mut d = opened.decryptor(0).unwrap();
    d.push(&bytes, |_| Ok(())).unwrap();
    assert!(d.push(&[0], |_| Ok(())).is_err());
    assert!(d.finish().is_err());
    let (_, other) = fixture(2 * FRAME_BYTES, TransferId([2; 16]));
    for mut d in [opened.decryptor(1).unwrap(), other.decryptor(0).unwrap()] {
        assert_eq!(
            d.push(&bytes[..CIPHER_FRAME_BYTES as usize], |_| panic!()),
            Err(Error::Authentication)
        );
        assert!(d.finish().is_err());
    }
    bytes[0] ^= 1;
    assert_eq!(
        opened.decryptor(0).unwrap().push(&bytes, |_| panic!()),
        Err(Error::Authentication)
    );
}
#[test]
fn rejects_metadata_and_kdf_tampering() {
    let id = TransferId([1; 16]);
    let (mut u, _) = fixture(1, id);
    let master = MasterKey::generate(&mut VectorNonce).unwrap();
    u.envelope.encrypted_metadata[0] ^= 1;
    assert!(matches!(
        open_transfer(&master, id, &u.envelope, None),
        Err(Error::Authentication)
    ));
    let pass = Zeroizing::new(vec![1]);
    for (m, t, p) in [
        (65535, 3, 1),
        (262145, 3, 1),
        (65536, 2, 1),
        (65536, 7, 1),
        (65536, 3, 0),
        (65536, 3, 5),
    ] {
        u.envelope.passphrase_params = Some(PassphraseParams {
            m_kib: m,
            t,
            p,
            ..PassphraseParams::with_salt([1; 16])
        });
        assert!(matches!(
            open_transfer(&master, id, &u.envelope, Some(&pass)),
            Err(Error::Parameters)
        ));
    }
}

#[test]
fn wire_roundtrip_and_size_limits() {
    let id = TransferId([255; 16]);
    let (upload, _) = fixture(0, id);
    let encoded = serde_json::to_vec(&upload.envelope).unwrap();
    let envelope: Envelope = serde_json::from_slice(&encoded).unwrap();
    let master = MasterKey::generate(&mut VectorNonce).unwrap();
    assert!(open_transfer(&master, id, &envelope, None).is_ok());
    let mut json: serde_json::Value = serde_json::from_slice(&encoded).unwrap();
    json["encrypted_metadata"] = "A".repeat(MAX_ENCRYPTED_METADATA_BYTES * 2).into();
    assert!(serde_json::from_value::<Envelope>(json).is_err());
    assert_eq!(TransferId::try_from(String::from(id)).unwrap(), id);
    assert!(TransferId::try_from(format!("{}=", String::from(id))).is_err());
    assert!(MasterKey::from_fragment("invalid").is_err());
}

#[test]
fn stream_failures_are_terminal() {
    let id = TransferId([1; 16]);
    let (upload, opened) = fixture(1, id);
    assert!(opened.decryptor(1).is_err());
    assert!(upload.stream.finish(|_| panic!()).is_err());
    let (mut upload, _) = fixture(0, id);
    assert!(upload.stream.push(&[0], |_| panic!()).is_err());
    assert!(upload.stream.finish(|_| panic!()).is_err());
    let (mut upload, _) = fixture(1, id);
    assert_eq!(
        upload.stream.push(&[0], |_| Err(Error::Sink)),
        Err(Error::Sink)
    );
    assert!(upload.stream.finish(|_| panic!()).is_err());
}

#[test]
fn master_key_can_be_wiped() {
    use zeroize::{Zeroize, ZeroizeOnDrop};
    fn wipes_on_drop<T: ZeroizeOnDrop>(_: &T) {}
    let mut master = MasterKey::generate(&mut VectorNonce).unwrap();
    wipes_on_drop(&master);
    master.zeroize();
    assert_eq!(master.fragment().as_str(), "A".repeat(43));
}

#[test]
fn rejects_passphrase_mismatch_cross_transfer_replay_and_truncation() {
    let id_a = TransferId([10; 16]);
    let id_b = TransferId([11; 16]);
    let master = MasterKey::generate(&mut VectorNonce).unwrap();
    let pass = Zeroizing::new(b"secret-pass".to_vec());
    let params = PassphraseParams::with_salt([7; 16]);
    let metadata = Metadata {
        schema_version: 1,
        payload_type: PayloadType::SingleFile,
        display_name: "file.bin".into(),
        mime_type: "application/octet-stream".into(),
        total_plaintext_size: 2 * FRAME_BYTES,
        manifest: None,
        nearby_sender: None,
    };

    // Passphrase presence mismatch fails with Error::Parameters.
    let protected = prepare_upload(
        &master,
        id_a,
        &metadata,
        Some((&params, &pass)),
        16,
        Growth::Even,
        &mut VectorNonce,
    )
    .unwrap();
    assert!(matches!(
        open_transfer(&master, id_a, &protected.envelope, None),
        Err(Error::Parameters)
    ));
    let (plain_upload, _) = fixture(FRAME_BYTES, id_a);
    assert!(matches!(
        open_transfer(&master, id_a, &plain_upload.envelope, Some(&pass)),
        Err(Error::Parameters)
    ));

    // Cross-transfer envelope replay fails commitment/authentication.
    assert!(matches!(
        open_transfer(&master, id_b, &plain_upload.envelope, None),
        Err(Error::Authentication)
    ));

    // Tampering total_encrypted_size in envelope causes layout/metadata rejection.
    let mut tampered = plain_upload.envelope;
    tampered.total_encrypted_size += 1;
    assert!(matches!(
        open_transfer(&master, id_a, &tampered, None),
        Err(Error::Layout | Error::Metadata)
    ));

    // Frame 0 from a 2-frame transfer cannot authenticate as the sole final frame of a 1-frame transfer.
    let (two_frame, _) = fixture(2 * FRAME_BYTES, id_a);
    let (_, one_frame_opened) = fixture(FRAME_BYTES, id_a);
    let two_frame_bytes = encode(
        two_frame.stream,
        &vec![0x55; 2 * FRAME_BYTES as usize],
        65536,
    );
    let mut dec = one_frame_opened.decryptor(0).unwrap();
    assert_eq!(
        dec.push(
            &two_frame_bytes[..CIPHER_FRAME_BYTES as usize],
            |_| panic!()
        ),
        Err(Error::Authentication)
    );
    assert!(dec.finish().is_err());
}

#[test]
fn frame_cipher_out_of_order_and_encrypt_resume() {
    let id = TransferId([9u8; 16]);
    let total = 3 * FRAME_BYTES + 1234;
    let plain: Vec<u8> = (0..total as usize).map(|i| (i * 31 % 251) as u8).collect();
    let (upload, opened) = fixture(total, id);
    let stream_key = *upload.stream_key();
    let cipher_stream = encode(upload.stream, &plain, 77777);

    // Decrypt frames out of order via FrameCipher and confirm exact plaintext.
    let fc = opened.frame_cipher();
    let frames: Vec<&[u8]> = cipher_stream.chunks(CIPHER_FRAME_BYTES as usize).collect();
    assert_eq!(frames.len(), 4);
    for idx in [3usize, 1, 0, 2] {
        let dec = fc.decrypt_frame(idx as u64, frames[idx]).unwrap();
        let start = idx * FRAME_BYTES as usize;
        let end = (start + FRAME_BYTES as usize).min(plain.len());
        assert_eq!(dec, &plain[start..end]);
    }
    // Wrong frame index or wrong length fails authentication/length checks.
    assert_eq!(fc.decrypt_frame(0, frames[1]), Err(Error::Authentication));
    assert_eq!(fc.decrypt_frame(2, frames[3]), Err(Error::StreamLength));

    // Resuming encryption at frame 2 produces identical ciphertext bytes to the original stream.
    let resumed = StreamEncryptor::from_frame(&stream_key, id, total, 2).unwrap();
    let tail = encode(resumed, &plain[2 * FRAME_BYTES as usize..], 4096);
    assert_eq!(tail, &cipher_stream[2 * CIPHER_FRAME_BYTES as usize..]);

    // Empty file (0 bytes) works via FrameCipher too.
    let (empty_up, empty_open) = fixture(0, id);
    let empty_key = *empty_up.stream_key();
    let empty_ct = encode(empty_up.stream, &[], 16);
    assert_eq!(empty_ct.len(), TAG_BYTES as usize);
    assert!(
        empty_open
            .frame_cipher()
            .decrypt_frame(0, &empty_ct)
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        FrameCipher::from_stream_key(&empty_key, id, 0)
            .encrypt_frame(0, &[])
            .unwrap(),
        empty_ct
    );
}

#[test]
fn inbox_root_unlocks_a_protected_transfer_without_changing_external_link_security() {
    use buraq_crypto_core::inbox::{
        DeviceKeyPair, EnvelopeContext, InboxKey, open_inbox_key, seal_inbox_key,
    };
    let id = TransferId([63; 16]);
    let master = MasterKey::generate(&mut VectorNonce).unwrap();
    let metadata = Metadata {
        schema_version: 1,
        payload_type: PayloadType::SingleFile,
        display_name: "private.txt".into(),
        mime_type: "text/plain".into(),
        total_plaintext_size: 0,
        manifest: None,
        nearby_sender: None,
    };
    let pass = Zeroizing::new(b"a separate channel".to_vec());
    let params = PassphraseParams::with_salt([9; 16]);
    let upload = prepare_upload(
        &master,
        id,
        &metadata,
        Some((&params, &pass)),
        16,
        Growth::Even,
        &mut VectorNonce,
    )
    .unwrap();
    assert!(open_transfer(&master, id, &upload.envelope, None).is_err());
    let device = DeviceKeyPair::generate(&mut VectorNonce).unwrap();
    let context = EnvelopeContext {
        transfer_id: id,
        sender_account_id: [1; 16],
        recipient_account_id: [2; 16],
        recipient_device_id: [3; 16],
    };
    let sealed = seal_inbox_key(
        &InboxKey::Root(Zeroizing::new(*upload.root_key())),
        device.public(),
        &context,
        &mut VectorNonce,
    )
    .unwrap();
    let InboxKey::Root(root) = open_inbox_key(device.secret(), &sealed, &context).unwrap() else {
        panic!("wrong key kind")
    };
    assert_eq!(
        open_transfer_with_root_key(&root, id, &upload.envelope)
            .unwrap()
            .metadata
            .display_name,
        "private.txt"
    );
    let mut wrong = *root;
    wrong[0] ^= 1;
    assert!(open_transfer_with_root_key(&wrong, id, &upload.envelope).is_err());
    let mut swapped: Envelope =
        serde_json::from_value(serde_json::to_value(&upload.envelope).unwrap()).unwrap();
    swapped.passphrase_params.as_mut().unwrap().salt[0] ^= 1;
    assert!(open_transfer_with_root_key(&root, id, &swapped).is_err());
}

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! The nearby handshake and the messages after it, against someone on the same network.
#![no_main]
#![forbid(unsafe_code)]
use buraq_crypto_core::nearby::{
    self, CONFIRM_BYTES, Code, HELLO_BYTES, NearbyKey, Party, REPLY_BYTES,
};
use libfuzzer_sys::fuzz_target;
use rand_core::OsRng;
use std::sync::LazyLock;

static KEY: LazyLock<NearbyKey> =
    LazyLock::new(|| Code::generate(&mut OsRng).unwrap().key().unwrap());

fn at<const N: usize>(bytes: &[u8]) -> [u8; N] {
    let mut out = [0; N];
    let n = bytes.len().min(N);
    out[..n].copy_from_slice(&bytes[..n]);
    out
}

/// `good` with the bytes the fuzzer picked flipped. Unchanged when it picked none.
fn bend<const N: usize>(good: [u8; N], bytes: &[u8]) -> [u8; N] {
    let flips = at::<N>(bytes);
    std::array::from_fn(|i| good[i] ^ flips[i])
}

fuzz_target!(|bytes: &[u8]| {
    let Some((&which, bytes)) = bytes.split_first() else {
        return;
    };
    let sender = Party::sender(KEY.clone(), None);
    let receiver = Party::receiver(KEY.clone(), None);
    let (dialing, answering) = if which & 1 == 0 {
        (&receiver, &sender)
    } else {
        (&sender, &receiver)
    };
    // Raw bytes where a hello belongs.
    let _ = nearby::accept(answering, &at::<HELLO_BYTES>(bytes), &mut OsRng);

    // A real exchange with one message changed: only an unchanged one may succeed.
    let changed = |n: usize| bytes.iter().take(n).any(|b| *b != 0);
    let (connecting, hello) = nearby::connect(dialing.clone(), &mut OsRng).unwrap();
    match which >> 1 & 3 {
        0 => {
            let bent = bend::<HELLO_BYTES>(hello, bytes);
            if let Ok((_, reply)) = nearby::accept(answering, &bent, &mut OsRng) {
                assert_eq!(connecting.finish(&reply).is_ok(), !changed(HELLO_BYTES));
            }
        }
        1 => {
            let (_, reply) = nearby::accept(answering, &hello, &mut OsRng).unwrap();
            let bent = bend::<REPLY_BYTES>(reply, bytes);
            assert_eq!(connecting.finish(&bent).is_ok(), !changed(REPLY_BYTES));
        }
        2 => {
            let (accepting, reply) = nearby::accept(answering, &hello, &mut OsRng).unwrap();
            let (_, confirm) = connecting.finish(&reply).unwrap();
            let bent = bend::<CONFIRM_BYTES>(confirm, bytes);
            assert_eq!(accepting.finish(&bent).is_ok(), !changed(CONFIRM_BYTES));
        }
        _ => {
            let (accepting, reply) = nearby::accept(answering, &hello, &mut OsRng).unwrap();
            let (mut ours, confirm) = connecting.finish(&reply).unwrap();
            let mut theirs = accepting.finish(&confirm).unwrap();
            // Made-up bytes never open, and refusing them does not lose the place.
            assert!(theirs.open(bytes).is_err());
            let sealed = ours.seal(bytes).unwrap();
            assert_eq!(&**theirs.open(&sealed).unwrap(), bytes);
        }
    }
});

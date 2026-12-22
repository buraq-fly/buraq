// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! Inbox envelopes: what a sender, or the server in between, can put in front of a device.
#![no_main]
#![forbid(unsafe_code)]
use buraq_crypto_core::{
    MasterKey,
    inbox::{self, DeviceKeyPair, ENVELOPE_BYTES, EnvelopeContext, InboxKey},
};
use buraq_protocol::TransferId;
use libfuzzer_sys::fuzz_target;
use rand_core::OsRng;
use std::sync::LazyLock;

struct Fixture {
    device: DeviceKeyPair,
    context: EnvelopeContext,
    sealed: [u8; ENVELOPE_BYTES],
}
static FIXTURE: LazyLock<Fixture> = LazyLock::new(|| {
    let device = DeviceKeyPair::generate(&mut OsRng).unwrap();
    let context = EnvelopeContext {
        transfer_id: TransferId([1; 16]),
        sender_account_id: [2; 16],
        recipient_account_id: [3; 16],
        recipient_device_id: [4; 16],
    };
    let key = InboxKey::Master(MasterKey::generate(&mut OsRng).unwrap());
    let sealed = inbox::seal_inbox_key(&key, device.public(), &context, &mut OsRng).unwrap();
    Fixture { device, context, sealed }
});

fuzz_target!(|bytes: &[u8]| {
    let f = &*FIXTURE;
    let _ = inbox::open_inbox_key_any(
        f.device.secret(),
        bytes,
        &f.context,
        Some(f.device.public()),
    );
    // A real envelope with some bytes changed, each given as a place and what to flip there.
    let mut bent = f.sealed;
    for change in bytes.chunks_exact(3) {
        let place = usize::from(u16::from_be_bytes([change[0], change[1]])) % ENVELOPE_BYTES;
        bent[place] ^= change[2];
    }
    let opened = inbox::open_inbox_key(f.device.secret(), &bent, &f.context);
    assert_eq!(opened.is_ok(), bent == f.sealed);
});

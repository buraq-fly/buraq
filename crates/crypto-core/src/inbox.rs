// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! End-to-end encrypted Direct Delivery / Inbox envelope cryptography.
//!
//! Each envelope seals strictly one 33-byte key payload (`key_kind || key_bytes`)
//! to one recipient device X25519 public key using ephemeral X25519, HKDF-SHA256,
//! and XChaCha20-Poly1305, producing an exact 81-byte wire blob:
//! `ephemeral_pubkey (32) || ciphertext (33) || poly1305_tag (16)`.
//!
//! A sender that has its own inbox device seals in authenticated mode: the key also mixes
//! `X25519(sender_device_secret, recipient_pub)`, so only that sender device (or the recipient
//! itself) can produce an envelope that opens. The size and layout stay the same.

use crate::{Error, MasterKey};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use buraq_protocol::{PROTOCOL_VERSION, TransferId};
use chacha20poly1305::{
    KeyInit, XChaCha20Poly1305, XNonce,
    aead::{Aead, Payload},
};
use hkdf::Hkdf;
use rand_core::CryptoRngCore;
use sha2::{Digest, Sha256};
use x25519_dalek::{PublicKey, StaticSecret};
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

/// Exact wire byte length of an inbox key envelope:
/// 32-byte ephemeral X25519 public key + 33-byte ciphertext + 16-byte Poly1305 tag.
pub const ENVELOPE_BYTES: usize = 32 + 33 + 16;

const KIND_MASTER_KEY: u8 = 0x01;
const KIND_ROOT_KEY: u8 = 0x02;

/// Cryptographic key material sealed inside an inbox envelope.
pub enum InboxKey {
    /// Raw 32-byte transfer master key (equivalent to `#<fragment>`).
    Master(MasterKey),
    /// Pre-derived 32-byte root key (used only for passphrase-protected transfers
    /// when the sender explicitly opts in to let inbox recipients unlock automatically).
    Root(Zeroizing<[u8; 32]>),
}

impl InboxKey {
    pub fn as_bytes(&self) -> &[u8; 32] {
        match self {
            Self::Master(m) => m.as_bytes(),
            Self::Root(r) => r,
        }
    }
}

/// Per-device X25519 keypair. Private key never leaves the device.
#[derive(Zeroize, ZeroizeOnDrop)]
pub struct DeviceKeyPair {
    secret: [u8; 32],
    public: [u8; 32],
}

impl DeviceKeyPair {
    pub fn generate(rng: &mut impl CryptoRngCore) -> Result<Self, Error> {
        let mut secret = [0u8; 32];
        rng.try_fill_bytes(&mut secret)
            .map_err(|_| Error::Randomness)?;
        let public = public_key(&secret);
        Ok(Self { secret, public })
    }

    pub fn from_secret(secret: [u8; 32]) -> Self {
        let public = public_key(&secret);
        Self { secret, public }
    }

    pub fn secret(&self) -> &[u8; 32] {
        &self.secret
    }

    pub fn public(&self) -> &[u8; 32] {
        &self.public
    }
}

pub fn public_key(secret: &[u8; 32]) -> [u8; 32] {
    PublicKey::from(&StaticSecret::from(*secret)).to_bytes()
}

/// Rejects all-zero and all small-order Curve25519 points.
pub fn validate_public_key(public: &[u8; 32]) -> bool {
    if public.iter().all(|&b| b == 0) {
        return false;
    }
    // Any clamped non-zero scalar yields an all-zero shared secret iff `public`
    // is a low-order Curve25519 point (order dividing 8).
    let probe = StaticSecret::from([9u8; 32]);
    probe
        .diffie_hellman(&PublicKey::from(*public))
        .was_contributory()
}

/// Short human-readable device key fingerprint (64 bits, 4 grouped hex blocks).
pub fn device_fingerprint(public: &[u8; 32]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"buraq/v1/inbox/fingerprint");
    hasher.update(public);
    let digest = hasher.finalize();
    format!(
        "{:02X}{:02X}-{:02X}{:02X}-{:02X}{:02X}-{:02X}{:02X}",
        digest[0], digest[1], digest[2], digest[3], digest[4], digest[5], digest[6], digest[7]
    )
}

/// Canonical context bound into AEAD AAD so an envelope cannot be replayed or
/// swapped across transfers, accounts, or devices.
#[derive(Clone, Copy, Debug)]
pub struct EnvelopeContext {
    pub transfer_id: TransferId,
    pub sender_account_id: [u8; 16],
    pub recipient_account_id: [u8; 16],
    pub recipient_device_id: [u8; 16],
}

type EnvelopeSecrets = (Zeroizing<[u8; 32]>, Zeroizing<[u8; 24]>);

/// The sender device's half of an authenticated envelope: its public key and the static
/// Diffie-Hellman value shared with the recipient device.
struct SenderBinding<'a> {
    public: &'a [u8; 32],
    shared: &'a [u8; 32],
}

fn derive_key_and_nonce(
    shared: &[u8; 32],
    transfer_id: TransferId,
    ephemeral_pub: &[u8; 32],
    recipient_pub: &[u8; 32],
    sender: Option<&SenderBinding>,
) -> Result<EnvelopeSecrets, Error> {
    let label: &[u8] = if sender.is_some() {
        b"buraq/v1/inbox/key-auth"
    } else {
        b"buraq/v1/inbox/key"
    };
    let mut info = Vec::with_capacity(label.len() + 96);
    info.extend_from_slice(label);
    info.extend_from_slice(ephemeral_pub);
    info.extend_from_slice(recipient_pub);
    let mut ikm = Zeroizing::new(Vec::with_capacity(64));
    ikm.extend_from_slice(shared);
    if let Some(sender) = sender {
        info.extend_from_slice(sender.public);
        ikm.extend_from_slice(sender.shared);
    }

    let mut okm = Zeroizing::new([0u8; 56]);
    Hkdf::<Sha256>::new(Some(&transfer_id.0), &ikm)
        .expand(&info, okm.as_mut())
        .map_err(|_| Error::Parameters)?;

    let mut key = Zeroizing::new([0u8; 32]);
    let mut nonce = Zeroizing::new([0u8; 24]);
    key.copy_from_slice(&okm[..32]);
    nonce.copy_from_slice(&okm[32..56]);
    Ok((key, nonce))
}

fn envelope_aad(
    ctx: &EnvelopeContext,
    ephemeral_pub: &[u8; 32],
    recipient_pub: &[u8; 32],
    sender_pub: Option<&[u8; 32]>,
) -> Vec<u8> {
    let label: &[u8] = if sender_pub.is_some() {
        b"buraq/v1/inbox/aad-auth"
    } else {
        b"buraq/v1/inbox/aad"
    };
    let mut aad = Vec::with_capacity(label.len() + 1 + 16 * 4 + 32 * 3);
    aad.extend_from_slice(label);
    aad.push(PROTOCOL_VERSION);
    aad.extend_from_slice(&ctx.transfer_id.0);
    aad.extend_from_slice(&ctx.sender_account_id);
    aad.extend_from_slice(&ctx.recipient_account_id);
    aad.extend_from_slice(&ctx.recipient_device_id);
    aad.extend_from_slice(ephemeral_pub);
    aad.extend_from_slice(recipient_pub);
    if let Some(sender) = sender_pub {
        aad.extend_from_slice(sender);
    }
    aad
}

/// Seals a transfer `MasterKey` or `RootKey` to a single recipient device public key. Anyone can
/// produce such an envelope; prefer [`seal_inbox_key_from`] when the sender has a device key.
pub fn seal_inbox_key(
    key: &InboxKey,
    recipient_pubkey: &[u8; 32],
    ctx: &EnvelopeContext,
    rng: &mut impl CryptoRngCore,
) -> Result<[u8; ENVELOPE_BYTES], Error> {
    seal(key, recipient_pubkey, ctx, None, rng)
}

/// Seals in authenticated mode: the recipient can confirm it came from `sender`'s device.
pub fn seal_inbox_key_from(
    key: &InboxKey,
    recipient_pubkey: &[u8; 32],
    ctx: &EnvelopeContext,
    sender: &DeviceKeyPair,
    rng: &mut impl CryptoRngCore,
) -> Result<[u8; ENVELOPE_BYTES], Error> {
    seal(key, recipient_pubkey, ctx, Some(sender), rng)
}

fn seal(
    key: &InboxKey,
    recipient_pubkey: &[u8; 32],
    ctx: &EnvelopeContext,
    sender: Option<&DeviceKeyPair>,
    rng: &mut impl CryptoRngCore,
) -> Result<[u8; ENVELOPE_BYTES], Error> {
    if !validate_public_key(recipient_pubkey) {
        return Err(Error::Authentication);
    }
    let sender_shared = match sender {
        Some(pair) => {
            let shared = StaticSecret::from(*pair.secret())
                .diffie_hellman(&PublicKey::from(*recipient_pubkey));
            if !shared.was_contributory() {
                return Err(Error::Authentication);
            }
            Some(Zeroizing::new(shared.to_bytes()))
        }
        None => None,
    };
    let binding = sender
        .zip(sender_shared.as_ref())
        .map(|(pair, shared)| SenderBinding {
            public: pair.public(),
            shared,
        });
    let mut eph_bytes = Zeroizing::new([0u8; 32]);
    rng.try_fill_bytes(eph_bytes.as_mut())
        .map_err(|_| Error::Randomness)?;
    let eph_secret = StaticSecret::from(*eph_bytes);
    let eph_pub = PublicKey::from(&eph_secret).to_bytes();

    let shared = eph_secret.diffie_hellman(&PublicKey::from(*recipient_pubkey));
    if !shared.was_contributory() {
        return Err(Error::Authentication);
    }
    let (aead_key, nonce) = derive_key_and_nonce(
        shared.as_bytes(),
        ctx.transfer_id,
        &eph_pub,
        recipient_pubkey,
        binding.as_ref(),
    )?;

    let mut plain = Zeroizing::new([0u8; 33]);
    match key {
        InboxKey::Master(m) => {
            plain[0] = KIND_MASTER_KEY;
            plain[1..33].copy_from_slice(m.as_bytes());
        }
        InboxKey::Root(r) => {
            plain[0] = KIND_ROOT_KEY;
            plain[1..33].copy_from_slice(r.as_slice());
        }
    }

    let aad = envelope_aad(
        ctx,
        &eph_pub,
        recipient_pubkey,
        sender.map(DeviceKeyPair::public),
    );
    let ct = XChaCha20Poly1305::new(aead_key.as_ref().into())
        .encrypt(
            XNonce::from_slice(nonce.as_ref()),
            Payload {
                msg: plain.as_slice(),
                aad: &aad,
            },
        )
        .map_err(|_| Error::Authentication)?;

    if ct.len() != 33 + 16 {
        return Err(Error::Authentication);
    }
    let mut out = [0u8; ENVELOPE_BYTES];
    out[..32].copy_from_slice(&eph_pub);
    out[32..].copy_from_slice(&ct);
    Ok(out)
}

/// Opens an 81-byte inbox envelope using this device's private X25519 key.
pub fn open_inbox_key(
    device_secret: &[u8; 32],
    sealed: &[u8],
    ctx: &EnvelopeContext,
) -> Result<InboxKey, Error> {
    open(device_secret, sealed, ctx, None)
}

/// Opens an envelope sealed by the device whose public key is `sender_pub`. Success proves it
/// came from that device (or from this one).
pub fn open_inbox_key_from(
    device_secret: &[u8; 32],
    sealed: &[u8],
    ctx: &EnvelopeContext,
    sender_pub: &[u8; 32],
) -> Result<InboxKey, Error> {
    open(device_secret, sealed, ctx, Some(sender_pub))
}

/// Opens an envelope either way. The flag is true only when it opened in authenticated mode
/// for `sender_pub`, which callers show as a confirmed sender device.
pub fn open_inbox_key_any(
    device_secret: &[u8; 32],
    sealed: &[u8],
    ctx: &EnvelopeContext,
    sender_pub: Option<&[u8; 32]>,
) -> Result<(InboxKey, bool), Error> {
    if let Some(sender) = sender_pub
        && let Ok(key) = open(device_secret, sealed, ctx, Some(sender))
    {
        return Ok((key, true));
    }
    open(device_secret, sealed, ctx, None).map(|key| (key, false))
}

fn open(
    device_secret: &[u8; 32],
    sealed: &[u8],
    ctx: &EnvelopeContext,
    sender_pub: Option<&[u8; 32]>,
) -> Result<InboxKey, Error> {
    if sealed.len() != ENVELOPE_BYTES {
        return Err(Error::Parameters);
    }
    let mut eph_pub = [0u8; 32];
    eph_pub.copy_from_slice(&sealed[..32]);
    if !validate_public_key(&eph_pub) {
        return Err(Error::Authentication);
    }

    let secret = StaticSecret::from(*device_secret);
    let recipient_pub = PublicKey::from(&secret).to_bytes();
    let shared = secret.diffie_hellman(&PublicKey::from(eph_pub));
    if !shared.was_contributory() {
        return Err(Error::Authentication);
    }

    let sender_shared = match sender_pub {
        Some(sender) => {
            if !validate_public_key(sender) {
                return Err(Error::Authentication);
            }
            let shared = secret.diffie_hellman(&PublicKey::from(*sender));
            if !shared.was_contributory() {
                return Err(Error::Authentication);
            }
            Some(Zeroizing::new(shared.to_bytes()))
        }
        None => None,
    };
    let binding = sender_pub
        .zip(sender_shared.as_ref())
        .map(|(public, shared)| SenderBinding { public, shared });
    let (aead_key, nonce) = derive_key_and_nonce(
        shared.as_bytes(),
        ctx.transfer_id,
        &eph_pub,
        &recipient_pub,
        binding.as_ref(),
    )?;
    let aad = envelope_aad(ctx, &eph_pub, &recipient_pub, sender_pub);
    let plain = Zeroizing::new(
        XChaCha20Poly1305::new(aead_key.as_ref().into())
            .decrypt(
                XNonce::from_slice(nonce.as_ref()),
                Payload {
                    msg: &sealed[32..],
                    aad: &aad,
                },
            )
            .map_err(|_| Error::Authentication)?,
    );
    if plain.len() != 33 {
        return Err(Error::Authentication);
    }
    let mut raw = Zeroizing::new([0u8; 32]);
    raw.copy_from_slice(&plain[1..33]);
    match plain[0] {
        KIND_MASTER_KEY => Ok(InboxKey::Master(MasterKey::from_bytes(*raw))),
        KIND_ROOT_KEY => Ok(InboxKey::Root(raw)),
        _ => Err(Error::Authentication),
    }
}

/// Encodes a pre-derived root key as a URL fragment (`r.<43-char-base64url>`).
/// Strictly distinct from a 43-char raw `MasterKey` fragment.
pub fn root_key_fragment(root: &[u8; 32]) -> Zeroizing<String> {
    let mut s = String::with_capacity(45);
    s.push_str("r.");
    s.push_str(&URL_SAFE_NO_PAD.encode(root));
    Zeroizing::new(s)
}

/// Decodes a `r.<43-char-base64url>` root-key URL fragment.
pub fn parse_root_key_fragment(fragment: &str) -> Result<Zeroizing<[u8; 32]>, Error> {
    let encoded = fragment.strip_prefix("r.").ok_or(Error::InvalidFragment)?;
    let mut out = Zeroizing::new([0u8; 32]);
    if encoded.len() != 43 || URL_SAFE_NO_PAD.decode_slice(encoded, out.as_mut()).ok() != Some(32) {
        return Err(Error::InvalidFragment);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rand_core::{CryptoRng, RngCore};

    struct Counter(u8);
    impl CryptoRng for Counter {}
    impl RngCore for Counter {
        fn next_u32(&mut self) -> u32 {
            unreachable!()
        }
        fn next_u64(&mut self) -> u64 {
            unreachable!()
        }
        fn fill_bytes(&mut self, out: &mut [u8]) {
            for b in out {
                self.0 = self.0.wrapping_add(13);
                *b = self.0;
            }
        }
        fn try_fill_bytes(&mut self, out: &mut [u8]) -> Result<(), rand_core::Error> {
            self.fill_bytes(out);
            Ok(())
        }
    }

    fn sample_ctx() -> EnvelopeContext {
        EnvelopeContext {
            transfer_id: TransferId([0x11; 16]),
            sender_account_id: [0x22; 16],
            recipient_account_id: [0x33; 16],
            recipient_device_id: [0x44; 16],
        }
    }

    #[test]
    fn roundtrip_master_and_root_keys() {
        let mut rng = Counter(1);
        let device = DeviceKeyPair::generate(&mut rng).unwrap();
        let master = MasterKey::generate(&mut rng).unwrap();
        let ctx = sample_ctx();

        let sealed_master = seal_inbox_key(
            &InboxKey::Master(MasterKey::from_bytes(*master.as_bytes())),
            device.public(),
            &ctx,
            &mut rng,
        )
        .unwrap();
        assert_eq!(sealed_master.len(), ENVELOPE_BYTES);
        match open_inbox_key(device.secret(), &sealed_master, &ctx).unwrap() {
            InboxKey::Master(opened) => assert_eq!(opened.as_bytes(), master.as_bytes()),
            InboxKey::Root(_) => panic!("expected Master"),
        }

        let root = Zeroizing::new([0x7Au8; 32]);
        let sealed_root = seal_inbox_key(
            &InboxKey::Root(root.clone()),
            device.public(),
            &ctx,
            &mut rng,
        )
        .unwrap();
        assert_eq!(sealed_root.len(), ENVELOPE_BYTES);
        match open_inbox_key(device.secret(), &sealed_root, &ctx).unwrap() {
            InboxKey::Root(opened) => assert_eq!(opened.as_slice(), root.as_slice()),
            InboxKey::Master(_) => panic!("expected Root"),
        }
    }

    #[test]
    fn rejects_aad_substitution_and_tampering() {
        let mut rng = Counter(5);
        let device = DeviceKeyPair::generate(&mut rng).unwrap();
        let other_device = DeviceKeyPair::generate(&mut rng).unwrap();
        let master = MasterKey::generate(&mut rng).unwrap();
        let ctx = sample_ctx();
        let sealed =
            seal_inbox_key(&InboxKey::Master(master), device.public(), &ctx, &mut rng).unwrap();

        // Wrong device key
        assert_eq!(
            open_inbox_key(other_device.secret(), &sealed, &ctx).err(),
            Some(Error::Authentication)
        );
        // Swapped transfer_id
        let mut bad = ctx;
        bad.transfer_id = TransferId([0x99; 16]);
        assert_eq!(
            open_inbox_key(device.secret(), &sealed, &bad).err(),
            Some(Error::Authentication)
        );
        // Swapped sender_account_id
        let mut bad = ctx;
        bad.sender_account_id[0] ^= 1;
        assert_eq!(
            open_inbox_key(device.secret(), &sealed, &bad).err(),
            Some(Error::Authentication)
        );
        // Swapped recipient_account_id
        let mut bad = ctx;
        bad.recipient_account_id[0] ^= 1;
        assert_eq!(
            open_inbox_key(device.secret(), &sealed, &bad).err(),
            Some(Error::Authentication)
        );
        // Swapped recipient_device_id
        let mut bad = ctx;
        bad.recipient_device_id[0] ^= 1;
        assert_eq!(
            open_inbox_key(device.secret(), &sealed, &bad).err(),
            Some(Error::Authentication)
        );
        // Bit flip anywhere in sealed envelope
        for idx in [0, 31, 32, 64, ENVELOPE_BYTES - 1] {
            let mut tampered = sealed;
            tampered[idx] ^= 1;
            assert_eq!(
                open_inbox_key(device.secret(), &tampered, &ctx).err(),
                Some(Error::Authentication)
            );
        }
        // Wrong length
        assert_eq!(
            open_inbox_key(device.secret(), &sealed[..ENVELOPE_BYTES - 1], &ctx).err(),
            Some(Error::Parameters)
        );
    }

    #[test]
    fn authenticated_envelopes_prove_the_sender_device() {
        let recipient = DeviceKeyPair::from_secret([5; 32]);
        let sender = DeviceKeyPair::from_secret([6; 32]);
        let other = DeviceKeyPair::from_secret([7; 32]);
        let ctx = sample_ctx();
        let key = InboxKey::Master(MasterKey::from_bytes([9; 32]));

        let sealed =
            seal_inbox_key_from(&key, recipient.public(), &ctx, &sender, &mut Counter(1)).unwrap();
        assert_eq!(sealed.len(), ENVELOPE_BYTES);
        let opened =
            open_inbox_key_from(recipient.secret(), &sealed, &ctx, sender.public()).unwrap();
        assert_eq!(opened.as_bytes(), &[9; 32]);
        let (_, authenticated) =
            open_inbox_key_any(recipient.secret(), &sealed, &ctx, Some(sender.public())).unwrap();
        assert!(authenticated);

        // Another claimed sender, or no sender at all, cannot open it.
        assert!(open_inbox_key_from(recipient.secret(), &sealed, &ctx, other.public()).is_err());
        assert!(open_inbox_key(recipient.secret(), &sealed, &ctx).is_err());
        assert!(
            open_inbox_key_any(recipient.secret(), &sealed, &ctx, Some(other.public())).is_err()
        );

        // An anonymous envelope still opens, but never counts as from the claimed sender.
        let plain = seal_inbox_key(&key, recipient.public(), &ctx, &mut Counter(2)).unwrap();
        let (_, authenticated) =
            open_inbox_key_any(recipient.secret(), &plain, &ctx, Some(sender.public())).unwrap();
        assert!(!authenticated);
        assert!(open_inbox_key_from(recipient.secret(), &plain, &ctx, sender.public()).is_err());

        // The context is still bound.
        let mut moved = ctx;
        moved.recipient_device_id = [0x45; 16];
        assert!(open_inbox_key_from(recipient.secret(), &sealed, &moved, sender.public()).is_err());
    }

    #[test]
    fn rejects_all_zero_and_low_order_curve25519_points() {
        // Canonical Curve25519 low-order points (RFC 7748 / NaCl test vectors)
        let low_order: [[u8; 32]; 7] = [
            [0x00; 32],
            {
                let mut p = [0u8; 32];
                p[0] = 1;
                p
            },
            [
                0xe0, 0xeb, 0x7a, 0x7c, 0x3b, 0x41, 0xb8, 0xae, 0x16, 0x56, 0xe3, 0xfa, 0xf1, 0x9f,
                0xc4, 0x6a, 0xda, 0x09, 0x8d, 0xeb, 0x9c, 0x32, 0xb1, 0xfd, 0x86, 0x62, 0x05, 0x16,
                0x5f, 0x49, 0xb8, 0x00,
            ],
            [
                0x5f, 0x9c, 0x95, 0xbc, 0xa3, 0x50, 0x8c, 0x24, 0xb1, 0xd0, 0xb1, 0x55, 0x9c, 0x83,
                0xef, 0x5b, 0x04, 0x44, 0x5c, 0xc4, 0x58, 0x1c, 0x8e, 0x86, 0xd8, 0x22, 0x4e, 0xdd,
                0xd0, 0x9f, 0x11, 0x57,
            ],
            [
                0xec, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
                0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
                0xff, 0xff, 0xff, 0x7f,
            ],
            [
                0xed, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
                0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
                0xff, 0xff, 0xff, 0x7f,
            ],
            [
                0xee, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
                0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
                0xff, 0xff, 0xff, 0x7f,
            ],
        ];
        let mut rng = Counter(9);
        let ctx = sample_ctx();
        let master = MasterKey::generate(&mut rng).unwrap();
        for bad_pk in low_order {
            assert!(!validate_public_key(&bad_pk));
            assert_eq!(
                seal_inbox_key(
                    &InboxKey::Master(MasterKey::from_bytes(*master.as_bytes())),
                    &bad_pk,
                    &ctx,
                    &mut rng
                ),
                Err(Error::Authentication)
            );
        }
    }

    #[test]
    fn x25519_matches_rfc7748_section_6_1() {
        let alice = DeviceKeyPair::from_secret(
            hex::decode("77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a")
                .unwrap()
                .try_into()
                .unwrap(),
        );
        let bob = DeviceKeyPair::from_secret(
            hex::decode("5dab087e624a8a4b79e17f8b83800ee66f3bb1292618b6fd1c2f8b27ff88e0eb")
                .unwrap()
                .try_into()
                .unwrap(),
        );
        assert_eq!(
            hex::encode(alice.public()),
            "8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a"
        );
        assert_eq!(
            hex::encode(bob.public()),
            "de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f"
        );
        assert!(validate_public_key(alice.public()));
        assert!(validate_public_key(bob.public()));
        for (private, public) in [
            (alice.secret(), bob.public()),
            (bob.secret(), alice.public()),
        ] {
            let shared = StaticSecret::from(*private).diffie_hellman(&PublicKey::from(*public));
            assert!(shared.was_contributory());
            assert_eq!(
                hex::encode(shared.as_bytes()),
                "4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742"
            );
        }
    }

    #[test]
    fn root_fragment_encoding_distinct_from_master() {
        let root = [0x42u8; 32];
        let frag = root_key_fragment(&root);
        assert!(frag.starts_with("r."));
        assert!(MasterKey::from_fragment(&frag).is_err());
        assert_eq!(parse_root_key_fragment(&frag).unwrap().as_slice(), &root);
    }
}

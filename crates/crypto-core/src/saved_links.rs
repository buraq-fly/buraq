// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! Local saved-link encryption. Each entry uses a fresh X25519 key agreement, so a
//! client can add or forget an entry while the private key is locked in the vault.

use crate::Error;
use chacha20poly1305::{
    KeyInit, XChaCha20Poly1305, XNonce,
    aead::{Aead, Payload},
};
use hkdf::Hkdf;
use rand_core::CryptoRngCore;
use sha2::Sha256;
use x25519_dalek::{PublicKey, StaticSecret};
use zeroize::Zeroizing;

const NONCE: usize = 24;

pub fn public_key(private: &[u8; 32]) -> [u8; 32] {
    PublicKey::from(&StaticSecret::from(*private)).to_bytes()
}

pub fn wrap(
    key: &[u8; 32],
    plain: &[u8],
    aad: &[u8],
    rng: &mut impl CryptoRngCore,
) -> Result<Vec<u8>, Error> {
    let mut nonce = [0; NONCE];
    rng.try_fill_bytes(&mut nonce)
        .map_err(|_| Error::Randomness)?;
    let cipher = XChaCha20Poly1305::new(key.into());
    let encrypted = cipher
        .encrypt(XNonce::from_slice(&nonce), Payload { msg: plain, aad })
        .map_err(|_| Error::Authentication)?;
    let mut sealed = nonce.to_vec();
    sealed.extend(encrypted);
    Ok(sealed)
}

pub fn unwrap(key: &[u8; 32], sealed: &[u8], aad: &[u8]) -> Result<Zeroizing<Vec<u8>>, Error> {
    let (nonce, msg) = sealed.split_at_checked(NONCE).ok_or(Error::Parameters)?;
    XChaCha20Poly1305::new(key.into())
        .decrypt(XNonce::from_slice(nonce), Payload { msg, aad })
        .map(Zeroizing::new)
        .map_err(|_| Error::Authentication)
}

fn entry_key(
    private: &StaticSecret,
    peer: [u8; 32],
    ephemeral: &[u8; 32],
    recipient: &[u8; 32],
) -> Result<Zeroizing<[u8; 32]>, Error> {
    let secret = private.diffie_hellman(&PublicKey::from(peer));
    if !secret.was_contributory() {
        return Err(Error::Authentication);
    }
    let label = b"buraq/v1/saved-links/entry";
    let mut info = Vec::with_capacity(label.len() + 64);
    info.extend(label);
    info.extend(ephemeral);
    info.extend(recipient);
    let mut key = Zeroizing::new([0; 32]);
    Hkdf::<Sha256>::new(None, secret.as_bytes())
        .expand(&info, key.as_mut())
        .map_err(|_| Error::Parameters)?;
    Ok(key)
}

pub fn seal(
    recipient: &[u8; 32],
    plain: &[u8],
    aad: &[u8],
    rng: &mut impl CryptoRngCore,
) -> Result<Vec<u8>, Error> {
    let mut bytes = Zeroizing::new([0; 32]);
    rng.try_fill_bytes(bytes.as_mut())
        .map_err(|_| Error::Randomness)?;
    let private = StaticSecret::from(*bytes);
    let ephemeral = PublicKey::from(&private).to_bytes();
    let key = entry_key(&private, *recipient, &ephemeral, recipient)?;
    let mut sealed = ephemeral.to_vec();
    sealed.extend(wrap(&key, plain, aad, rng)?);
    Ok(sealed)
}

pub fn open(private: &[u8; 32], sealed: &[u8], aad: &[u8]) -> Result<Zeroizing<Vec<u8>>, Error> {
    let (ephemeral, body) = sealed.split_first_chunk::<32>().ok_or(Error::Parameters)?;
    let private = StaticSecret::from(*private);
    let recipient = PublicKey::from(&private).to_bytes();
    let key = entry_key(&private, *ephemeral, ephemeral, &recipient)?;
    unwrap(&key, body, aad)
}

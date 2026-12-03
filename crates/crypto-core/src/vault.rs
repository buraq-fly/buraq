// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! Sealing small secrets with a passphrase the person chooses, such as a backup of a browser's
//! links. The same primitives as a transfer's passphrase: Argon2id (v1 parameters, bound into
//! the authenticated data) into HKDF-SHA-256 with its own label, then XChaCha20-Poly1305 with a
//! random nonce.
//!
//! Layout: `BRQV` | version 1 | m_kib, t, p (u32 big endian) | salt (16) | nonce (24) | ciphertext
//! and tag. Everything before the ciphertext is the authenticated data.

use crate::Error;
use argon2::{Algorithm, Argon2, Block, Params, Version};
use buraq_protocol::PassphraseParams;
use chacha20poly1305::{KeyInit, XChaCha20Poly1305, XNonce, aead::Aead, aead::Payload};
use hkdf::Hkdf;
use rand_core::CryptoRngCore;
use sha2::Sha256;
use zeroize::Zeroizing;

const MAGIC: &[u8; 4] = b"BRQV";
const VERSION: u8 = 1;
const HEADER: usize = 4 + 1 + 12 + 16 + 24;
/// Backups are small; anything larger is not one.
const MAX_SEALED: usize = 4 * 1024 * 1024;

fn key(passphrase: &[u8], params: &PassphraseParams) -> Result<Zeroizing<[u8; 32]>, Error> {
    if passphrase.is_empty() || !params.within_v1_bounds() {
        return Err(Error::Parameters);
    }
    let argon_params =
        Params::new(params.m_kib, params.t, params.p, Some(32)).map_err(|_| Error::Parameters)?;
    let mut memory = Zeroizing::new(vec![Block::default(); argon_params.block_count()]);
    let mut stretched = Zeroizing::new([0u8; 32]);
    Argon2::new(Algorithm::Argon2id, Version::V0x13, argon_params)
        .hash_password_into_with_memory(
            passphrase,
            &params.salt,
            stretched.as_mut(),
            memory.as_mut_slice(),
        )
        .map_err(|_| Error::Parameters)?;
    let mut out = Zeroizing::new([0u8; 32]);
    Hkdf::<Sha256>::new(Some(&params.salt), stretched.as_ref())
        .expand(b"buraq/v1/vault", out.as_mut())
        .map_err(|_| Error::Parameters)?;
    Ok(out)
}

fn header(params: &PassphraseParams, nonce: &[u8; 24]) -> Vec<u8> {
    let mut out = Vec::with_capacity(HEADER);
    out.extend(MAGIC);
    out.push(VERSION);
    for n in [params.m_kib, params.t, params.p] {
        out.extend(n.to_be_bytes());
    }
    out.extend(params.salt);
    out.extend(nonce);
    out
}

/// Seals `plain` under `passphrase`.
pub fn seal(
    plain: &[u8],
    passphrase: &[u8],
    rng: &mut impl CryptoRngCore,
) -> Result<Vec<u8>, Error> {
    let mut salt = [0u8; 16];
    let mut nonce = [0u8; 24];
    rng.try_fill_bytes(&mut salt)
        .map_err(|_| Error::Randomness)?;
    rng.try_fill_bytes(&mut nonce)
        .map_err(|_| Error::Randomness)?;
    let params = PassphraseParams::with_salt(salt);
    let key = key(passphrase, &params)?;
    let aad = header(&params, &nonce);
    let sealed = XChaCha20Poly1305::new(key.as_ref().into())
        .encrypt(
            XNonce::from_slice(&nonce),
            Payload {
                msg: plain,
                aad: &aad,
            },
        )
        .map_err(|_| Error::Authentication)?;
    let mut out = aad;
    out.extend(sealed);
    Ok(out)
}

/// Opens what [`seal`] made. A wrong passphrase or any change to the bytes fails with
/// [`Error::Authentication`]; something that is not a vault at all fails with
/// [`Error::Parameters`].
pub fn open(sealed: &[u8], passphrase: &[u8]) -> Result<Zeroizing<Vec<u8>>, Error> {
    if sealed.len() < HEADER + 16
        || sealed.len() > MAX_SEALED
        || &sealed[..4] != MAGIC
        || sealed[4] != VERSION
    {
        return Err(Error::Parameters);
    }
    let number = |at: usize| u32::from_be_bytes(sealed[at..at + 4].try_into().expect("four bytes"));
    let mut params = PassphraseParams::with_salt(sealed[17..33].try_into().expect("sixteen bytes"));
    params.m_kib = number(5);
    params.t = number(9);
    params.p = number(13);
    let key = key(passphrase, &params)?;
    let (aad, body) = sealed.split_at(HEADER);
    XChaCha20Poly1305::new(key.as_ref().into())
        .decrypt(
            XNonce::from_slice(&sealed[33..57]),
            Payload { msg: body, aad },
        )
        .map(Zeroizing::new)
        .map_err(|_| Error::Authentication)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rand_core::{CryptoRng, RngCore};

    /// Counts up, so each salt and nonce differs; tests need no real randomness.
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
                self.0 = self.0.wrapping_add(1);
                *b = self.0;
            }
        }
        fn try_fill_bytes(&mut self, out: &mut [u8]) -> Result<(), rand_core::Error> {
            self.fill_bytes(out);
            Ok(())
        }
    }
    fn rng() -> Counter {
        Counter(7)
    }

    #[test]
    fn seals_and_opens() {
        let sealed = seal(b"links", b"correct horse", &mut rng()).unwrap();
        assert_eq!(
            open(&sealed, b"correct horse").unwrap().as_slice(),
            b"links"
        );
        assert!(!sealed.windows(5).any(|w| w == b"links"));
    }

    #[test]
    fn wrong_passphrase_and_tampering_fail() {
        let sealed = seal(b"links", b"correct horse", &mut rng()).unwrap();
        assert_eq!(open(&sealed, b"battery staple"), Err(Error::Authentication));
        // Every byte is covered: the parameters, salt and nonce through the AAD or the key.
        for at in [5, 17, 33, HEADER, sealed.len() - 1] {
            let mut bad = sealed.clone();
            bad[at] ^= 1;
            assert!(
                open(&bad, b"correct horse").is_err(),
                "byte {at} was not covered"
            );
        }
    }

    #[test]
    fn rejects_what_is_not_a_vault() {
        assert_eq!(open(b"{}", b"x"), Err(Error::Parameters));
        let mut sealed = seal(b"links", b"pw", &mut rng()).unwrap();
        // Parameters outside v1 bounds are refused before any work is done.
        sealed[5..9].copy_from_slice(&u32::MAX.to_be_bytes());
        assert_eq!(open(&sealed, b"pw"), Err(Error::Parameters));
    }
}

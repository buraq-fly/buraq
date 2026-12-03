// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
use super::{Error, Secret, expand};
use buraq_protocol::*;
use chacha20poly1305::{KeyInit, XChaCha20Poly1305, aead::AeadInPlace};
use hkdf::Hkdf;
use zeroize::{Zeroize, Zeroizing};

fn derive_prefix(key: &Secret, id: TransferId) -> Zeroizing<[u8; 16]> {
    expand(
        &Hkdf::new(Some(&id.0), key.as_slice()),
        b"buraq/v1/nonce-prefix",
    )
}

// Nonce = HKDF prefix (16 bytes) || unsigned big-endian absolute frame index.
fn frame_context(
    prefix: &[u8; 16],
    id: TransferId,
    total: u64,
    index: u64,
) -> ([u8; 24], [u8; 26]) {
    let index_bytes = index.to_be_bytes();
    let mut nonce = [0; 24];
    nonce[..16].copy_from_slice(prefix);
    nonce[16..].copy_from_slice(&index_bytes);
    let mut aad = [0; 26];
    aad[0] = PROTOCOL_VERSION;
    aad[1..17].copy_from_slice(&id.0);
    aad[17..25].copy_from_slice(&index_bytes);
    aad[25] = u8::from(index + 1 == frame_count(total));
    (nonce, aad)
}

struct Frames {
    cipher: XChaCha20Poly1305,
    prefix: Zeroizing<[u8; 16]>,
    id: TransferId,
    total: u64,
    index: u64,
    buffer: Zeroizing<Vec<u8>>,
    failed: bool,
}
impl Frames {
    fn new(key: Secret, id: TransferId, total: u64, index: u64) -> Self {
        let prefix = derive_prefix(&key, id);
        let frame_capacity = (total - index * FRAME_BYTES).min(FRAME_BYTES) + TAG_BYTES;
        Self {
            cipher: XChaCha20Poly1305::new((&*key).into()),
            prefix,
            id,
            total,
            index,
            buffer: Zeroizing::new(Vec::with_capacity(frame_capacity as usize)),
            failed: false,
        }
    }
    fn complete(&self) -> bool {
        self.index == frame_count(self.total)
    }
    fn plain_len(&self) -> usize {
        (self.total - self.index * FRAME_BYTES).min(FRAME_BYTES) as usize
    }

    fn context(&self) -> ([u8; 24], [u8; 26]) {
        frame_context(&self.prefix, self.id, self.total, self.index)
    }

    fn emit(
        &mut self,
        decrypt: bool,
        sink: &mut impl FnMut(&[u8]) -> Result<(), Error>,
    ) -> Result<(), Error> {
        self.failed = true;
        let (nonce, aad) = self.context();
        if decrypt {
            self.cipher
                .decrypt_in_place((&nonce).into(), &aad, &mut *self.buffer)
                .map_err(|_| Error::Authentication)?;
        } else {
            self.cipher
                .encrypt_in_place((&nonce).into(), &aad, &mut *self.buffer)
                .map_err(|_| Error::Authentication)?;
        }
        let result = sink(&self.buffer);
        self.buffer.zeroize();
        result?;
        self.index += 1;
        self.failed = false;
        Ok(())
    }

    fn push(
        &mut self,
        mut bytes: &[u8],
        decrypt: bool,
        sink: &mut impl FnMut(&[u8]) -> Result<(), Error>,
    ) -> Result<(), Error> {
        if self.failed {
            return Err(Error::StreamLength);
        }
        while !bytes.is_empty() {
            if self.complete() || (!decrypt && self.total == 0) {
                self.failed = true;
                return Err(Error::StreamLength);
            }
            let target = self.plain_len() + if decrypt { TAG_BYTES as usize } else { 0 };
            let take = (target - self.buffer.len()).min(bytes.len());
            self.buffer.extend_from_slice(&bytes[..take]);
            bytes = &bytes[take..];
            if self.buffer.len() == target {
                self.emit(decrypt, sink)?;
            }
        }
        Ok(())
    }
    fn finish(self) -> Result<(), Error> {
        if self.complete() && !self.failed {
            Ok(())
        } else {
            Err(Error::StreamLength)
        }
    }
}

/// Stateless per-frame AEAD cipher for parallel out-of-order decryption and verified upload resume.
/// Callers must never encrypt different plaintext under a previously emitted frame index.
#[derive(Clone)]
pub struct FrameCipher {
    key: Secret,
    prefix: Zeroizing<[u8; 16]>,
    id: TransferId,
    total: u64,
}
impl FrameCipher {
    pub(crate) fn new(key: Secret, id: TransferId, total: u64) -> Self {
        let prefix = derive_prefix(&key, id);
        Self {
            key,
            prefix,
            id,
            total,
        }
    }
    pub fn from_stream_key(key: &[u8; 32], id: TransferId, total: u64) -> Self {
        Self::new(Zeroizing::new(*key), id, total)
    }
    pub fn encrypt_frame(&self, frame_index: u64, plaintext: &[u8]) -> Result<Vec<u8>, Error> {
        self.check_plain_len(frame_index, plaintext.len())?;
        let mut out = Vec::with_capacity(plaintext.len() + TAG_BYTES as usize);
        out.extend_from_slice(plaintext);
        self.seal_frame(frame_index, &mut out)?;
        Ok(out)
    }

    /// Encrypts a complete frame using the caller's reusable buffer.
    pub fn encrypt_frame_in_place(
        &self,
        frame_index: u64,
        frame: &mut Vec<u8>,
    ) -> Result<(), Error> {
        self.check_plain_len(frame_index, frame.len())?;
        self.seal_frame(frame_index, frame)
    }

    fn check_plain_len(&self, frame_index: u64, len: usize) -> Result<(), Error> {
        if frame_plain_len(self.total, frame_index) != Some(len as u64) {
            return Err(Error::StreamLength);
        }
        Ok(())
    }

    fn seal_frame(&self, frame_index: u64, frame: &mut Vec<u8>) -> Result<(), Error> {
        let (nonce, aad) = frame_context(&self.prefix, self.id, self.total, frame_index);
        XChaCha20Poly1305::new((&*self.key).into())
            .encrypt_in_place((&nonce).into(), &aad, frame)
            .map_err(|_| Error::Authentication)
    }

    pub fn decrypt_frame(&self, frame_index: u64, ciphertext: &[u8]) -> Result<Vec<u8>, Error> {
        let expected = frame_cipher_len(self.total, frame_index).ok_or(Error::StreamLength)?;
        if ciphertext.len() as u64 != expected {
            return Err(Error::StreamLength);
        }
        let (nonce, aad) = frame_context(&self.prefix, self.id, self.total, frame_index);
        let cipher = XChaCha20Poly1305::new((&*self.key).into());
        let mut out = Zeroizing::new(ciphertext.to_vec());
        cipher
            .decrypt_in_place((&nonce).into(), &aad, &mut *out)
            .map_err(|_| Error::Authentication)?;
        Ok(std::mem::take(&mut *out))
    }
}

/// The sink receives one complete ciphertext frame per invocation.
pub struct StreamEncryptor(Frames);
impl StreamEncryptor {
    pub(crate) fn new(key: Secret, id: TransferId, total: u64) -> Self {
        Self(Frames::new(key, id, total, 0))
    }
    /// Resumes encryption at `start` using a transfer's derived stream key.
    /// Callers must guarantee that any previously emitted frame index receives identical plaintext.
    pub fn from_frame(
        stream_key: &[u8; 32],
        id: TransferId,
        total: u64,
        start: u64,
    ) -> Result<Self, Error> {
        if start >= frame_count(total) {
            return Err(Error::StreamLength);
        }
        Ok(Self(Frames::new(
            Zeroizing::new(*stream_key),
            id,
            total,
            start,
        )))
    }
    pub fn push(
        &mut self,
        bytes: &[u8],
        mut sink: impl FnMut(&[u8]) -> Result<(), Error>,
    ) -> Result<(), Error> {
        self.0.push(bytes, false, &mut sink)
    }
    pub fn finish(mut self, mut sink: impl FnMut(&[u8]) -> Result<(), Error>) -> Result<(), Error> {
        if self.0.total == 0 && !self.0.failed {
            self.0.emit(false, &mut sink)?;
        }
        self.0.finish()
    }
}

/// Construct through OpenedTransfer so size and commitment have already authenticated.
pub struct StreamDecryptor(Frames);
impl StreamDecryptor {
    pub(crate) fn new(key: Secret, id: TransferId, total: u64, start: u64) -> Result<Self, Error> {
        if start >= frame_count(total) {
            return Err(Error::StreamLength);
        }
        Ok(Self(Frames::new(key, id, total, start)))
    }
    pub fn push(
        &mut self,
        bytes: &[u8],
        mut sink: impl FnMut(&[u8]) -> Result<(), Error>,
    ) -> Result<(), Error> {
        self.0.push(bytes, true, &mut sink)
    }
    pub fn finish(self) -> Result<(), Error> {
        self.0.finish()
    }
}

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
#![forbid(unsafe_code)]

pub mod inbox;
pub mod nearby;
mod nearby_words;
pub mod saved_links;
mod stream;
pub mod vault;
pub mod verify;
pub use stream::{FrameCipher, StreamDecryptor, StreamEncryptor};

use argon2::{Algorithm, Argon2, Block, Params, Version};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use buraq_protocol::*;
use chacha20poly1305::{KeyInit, XChaCha20Poly1305, aead::AeadInPlace};
use hkdf::Hkdf;
use rand_core::CryptoRngCore;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

#[derive(Debug, PartialEq, Eq)]
pub enum Error {
    Randomness,
    InvalidFragment,
    Parameters,
    Authentication,
    Metadata,
    Layout,
    StreamLength,
    Sink,
    /// The link uses a form newer than this client knows: updating opens it.
    NewerFormat,
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{self:?}")
    }
}
impl std::error::Error for Error {}

type Secret = Zeroizing<[u8; 32]>;
#[derive(Zeroize, ZeroizeOnDrop)]
pub struct MasterKey([u8; 32]);
impl MasterKey {
    pub fn generate(rng: &mut impl CryptoRngCore) -> Result<Self, Error> {
        let mut key = Self([0; 32]);
        rng.try_fill_bytes(&mut key.0)
            .map_err(|_| Error::Randomness)?;
        Ok(key)
    }
    pub fn from_bytes(bytes: [u8; 32]) -> Self {
        Self(bytes)
    }
    pub fn as_bytes(&self) -> &[u8; 32] {
        &self.0
    }
    pub fn from_fragment(fragment: &str) -> Result<Self, Error> {
        let mut key = Self([0; 32]);
        if fragment.len() != 43
            || URL_SAFE_NO_PAD.decode_slice(fragment, &mut key.0).ok() != Some(32)
        {
            return Err(Error::InvalidFragment);
        }
        Ok(key)
    }
    pub fn fragment(&self) -> Zeroizing<String> {
        Zeroizing::new(URL_SAFE_NO_PAD.encode(self.0.as_slice()))
    }
}
fn random<const N: usize>(rng: &mut impl CryptoRngCore) -> Result<[u8; N], Error> {
    let mut bytes = [0; N];
    rng.try_fill_bytes(&mut bytes)
        .map_err(|_| Error::Randomness)?;
    Ok(bytes)
}
pub fn new_transfer_id(rng: &mut impl CryptoRngCore) -> Result<TransferId, Error> {
    Ok(TransferId(random(rng)?))
}
pub fn new_passphrase_params(rng: &mut impl CryptoRngCore) -> Result<PassphraseParams, Error> {
    Ok(PassphraseParams::with_salt(random(rng)?))
}

fn expand<const N: usize>(hk: &Hkdf<Sha256>, info: &[u8]) -> Zeroizing<[u8; N]> {
    let mut out = Zeroizing::new([0; N]);
    hk.expand(info, out.as_mut()).expect("fixed v1 output size");
    out
}

struct Keys {
    root: Secret,
    metadata: Secret,
    stream: Secret,
    access: Secret,
    nearby: Secret,
    commitment: [u8; 32],
}
fn derive_from_root(root: Secret, id: TransferId) -> Keys {
    let hk = Hkdf::new(Some(&id.0), root.as_slice());
    Keys {
        root,
        metadata: expand(&hk, b"buraq/v1/metadata"),
        stream: expand(&hk, b"buraq/v1/stream"),
        access: expand(&hk, b"buraq/v1/access"),
        nearby: expand(&hk, b"buraq/v1/nearby"),
        commitment: *expand(&hk, b"buraq/v1/commit"),
    }
}
fn derive(
    master: &MasterKey,
    id: TransferId,
    params: Option<&PassphraseParams>,
    pass: Option<&Zeroizing<Vec<u8>>>,
) -> Result<Keys, Error> {
    let root = match (params, pass) {
        (None, None) => Zeroizing::new(master.0),
        (Some(p), Some(password)) => {
            if !p.within_v1_bounds() {
                return Err(Error::Parameters);
            }
            let params = Params::new(p.m_kib, p.t, p.p, Some(32)).map_err(|_| Error::Parameters)?;
            let mut memory = Zeroizing::new(vec![Block::default(); params.block_count()]);
            let argon = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);
            let mut ikm = Zeroizing::new([0; 64]);
            ikm[..32].copy_from_slice(&master.0);
            argon
                .hash_password_into_with_memory(
                    password,
                    &p.salt,
                    &mut ikm[32..],
                    memory.as_mut_slice(),
                )
                .map_err(|_| Error::Parameters)?;
            expand(&Hkdf::new(Some(&p.salt), ikm.as_slice()), b"buraq/v1/root")
        }
        _ => return Err(Error::Parameters),
    };
    Ok(derive_from_root(root, id))
}

fn metadata_aad(id: TransferId, params: Option<&PassphraseParams>) -> Vec<u8> {
    let mut aad = vec![PROTOCOL_VERSION];
    aad.extend(id.0);
    aad.push(u8::from(params.is_some()));
    if let Some(p) = params {
        aad.extend(b"argon2id");
        for n in [p.m_kib, p.t, p.p] {
            aad.extend(n.to_be_bytes());
        }
        aad.extend(p.salt);
    }
    aad
}

pub fn verify_access(proof: &[u8; 32], verifier: &[u8; 32]) -> bool {
    Sha256::digest(proof).as_slice().ct_eq(verifier).into()
}

pub struct PreparedUpload {
    pub envelope: Envelope,
    pub access_verifier: [u8; 32],
    pub stream: StreamEncryptor,
    stream_key: Secret,
    root_key: Secret,
    nearby: Secret,
}
impl PreparedUpload {
    /// What a receiver of this link uses to fetch it from this computer on the same network.
    pub fn nearby_key(&self) -> nearby::NearbyKey {
        nearby::NearbyKey::from_secret(self.nearby.clone())
    }
    pub fn stream_key(&self) -> &[u8; 32] {
        &self.stream_key
    }
    pub fn root_key(&self) -> &[u8; 32] {
        &self.root_key
    }
}

/// Use a fresh master key and ID for each new upload. Retries replay identical ciphertext.
pub fn prepare_upload(
    master: &MasterKey,
    id: TransferId,
    metadata: &Metadata,
    protection: Option<(&PassphraseParams, &Zeroizing<Vec<u8>>)>,
    segment_size_mib: u16,
    growth: Growth,
    rng: &mut impl CryptoRngCore,
) -> Result<PreparedUpload, Error> {
    let (params, pass) = protection.unzip();
    if metadata.schema_version != 1 {
        return Err(Error::Metadata);
    }
    let layout = Layout::with_growth(
        metadata.total_plaintext_size,
        segment_size_mib,
        MAX_PROTOCOL_SEGMENTS,
        growth,
    )
    .map_err(|_| Error::Layout)?;
    let mut body = Zeroizing::new(serde_json::to_vec(metadata).map_err(|_| Error::Metadata)?);
    if body.len() > MAX_ENCRYPTED_METADATA_BYTES - 40 {
        return Err(Error::Metadata);
    }
    let keys = derive(master, id, params, pass)?;
    let nonce = random::<24>(rng)?;
    let cipher = XChaCha20Poly1305::new((&*keys.metadata).into());
    let tag = cipher
        .encrypt_in_place_detached((&nonce).into(), &metadata_aad(id, params), &mut body)
        .map_err(|_| Error::Metadata)?;
    let mut encrypted_metadata = nonce.to_vec();
    encrypted_metadata.extend_from_slice(&body);
    encrypted_metadata.extend(tag);
    let stream_key = keys.stream.clone();
    let root_key = keys.root.clone();
    Ok(PreparedUpload {
        envelope: Envelope {
            protocol_version: growth.envelope_version(),
            encrypted_metadata,
            passphrase_params: params.copied(),
            key_commitment: keys.commitment,
            segment_size_mib,
            segment_count: layout.segments().len() as u16,
            total_encrypted_size: layout.total_encrypted_size(),
        },
        access_verifier: Sha256::digest(keys.access.as_slice()).into(),
        stream: StreamEncryptor::new(keys.stream, id, metadata.total_plaintext_size),
        stream_key,
        root_key,
        nearby: keys.nearby,
    })
}

pub struct OpenedTransfer {
    pub metadata: Metadata,
    access: Secret,
    stream: Secret,
    nearby: Secret,
    id: TransferId,
    authenticated_size: u64,
}
impl OpenedTransfer {
    /// Finds the sender's computer when it is on the same network (see [`nearby`]).
    pub fn nearby_key(&self) -> nearby::NearbyKey {
        nearby::NearbyKey::from_secret(self.nearby.clone())
    }
    pub fn access_key(&self) -> &[u8; 32] {
        &self.access
    }
    pub fn decryptor(&self, start_frame: u64) -> Result<StreamDecryptor, Error> {
        StreamDecryptor::new(
            self.stream.clone(),
            self.id,
            self.authenticated_size,
            start_frame,
        )
    }
    pub fn frame_cipher(&self) -> FrameCipher {
        FrameCipher::new(self.stream.clone(), self.id, self.authenticated_size)
    }
}

fn open_transfer_with_keys(
    keys: Keys,
    id: TransferId,
    envelope: &Envelope,
) -> Result<OpenedTransfer, Error> {
    let blob = &envelope.encrypted_metadata;
    if Growth::of_envelope(envelope.protocol_version).is_none() {
        return Err(Error::NewerFormat);
    }
    if !(40..=MAX_ENCRYPTED_METADATA_BYTES).contains(&blob.len()) {
        return Err(Error::Metadata);
    }
    let layout = Layout::for_envelope(envelope).map_err(|_| Error::Layout)?;
    let params = envelope.passphrase_params.as_ref();
    if !bool::from(keys.commitment.ct_eq(&envelope.key_commitment)) {
        return Err(Error::Authentication);
    }
    let cipher = XChaCha20Poly1305::new((&*keys.metadata).into());
    let mut body = Zeroizing::new(blob[24..blob.len() - 16].to_vec());
    cipher
        .decrypt_in_place_detached(
            (&blob[..24]).into(),
            &metadata_aad(id, params),
            &mut body,
            (&blob[blob.len() - 16..]).into(),
        )
        .map_err(|_| Error::Authentication)?;
    let metadata: Metadata = serde_json::from_slice(&body).map_err(|_| Error::Metadata)?;
    let size = metadata.total_plaintext_size;
    if metadata.schema_version != 1
        || size > MAX_TRANSFER_BYTES
        || size + frame_count(size) * TAG_BYTES != layout.total_encrypted_size()
    {
        return Err(Error::Metadata);
    }
    Ok(OpenedTransfer {
        metadata,
        access: keys.access,
        stream: keys.stream,
        nearby: keys.nearby,
        id,
        authenticated_size: size,
    })
}

pub fn open_transfer(
    master: &MasterKey,
    id: TransferId,
    envelope: &Envelope,
    pass: Option<&Zeroizing<Vec<u8>>>,
) -> Result<OpenedTransfer, Error> {
    let params = envelope.passphrase_params.as_ref();
    let keys = derive(master, id, params, pass)?;
    open_transfer_with_keys(keys, id, envelope)
}

/// Opens a transfer using a pre-derived 32-byte `root_key` (for inbox auto-unlock
/// of passphrase-protected transfers). Verifies `key_commitment` in constant time
/// and authenticates `passphrase_params` via metadata AAD.
pub fn open_transfer_with_root_key(
    root: &[u8; 32],
    id: TransferId,
    envelope: &Envelope,
) -> Result<OpenedTransfer, Error> {
    if let Some(p) = envelope.passphrase_params.as_ref()
        && !p.within_v1_bounds()
    {
        return Err(Error::Parameters);
    }
    let keys = derive_from_root(Zeroizing::new(*root), id);
    open_transfer_with_keys(keys, id, envelope)
}

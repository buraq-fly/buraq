// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! Nearby: two Buraq apps on the same network, with no server between them.
//!
//! Both sides hold the same 32-byte [`NearbyKey`], either from a link (derived from the
//! transfer's root key, so whoever can open the link can fetch it nearby) or from a six-word
//! [`Code`] stretched with Argon2id. Everything else comes from that key:
//!
//! - a [`NearbyKey::tag`] that finds the other side on the network. It is random to anyone
//!   without the key, and testing a guessed code against it costs a full Argon2id run;
//! - a three-message handshake in which each side proves it holds the key, over fresh random
//!   nonces from both, so no message can be replayed into another session. For a link, anyone
//!   who has the link holds the key too, so the sender also proves it holds its own X25519 key,
//!   whose public half is sealed in the link's details: another receiver of the same link on
//!   the network cannot pose as the sender;
//! - per-session keys for sealed messages and the file's frames, so a code that serves several
//!   receivers never reuses a nonce.
//!
//! Six words from 1,296 give 62 bits. Every guess costs an Argon2id run with 64 MiB, so an
//! eavesdropper who records a session cannot try enough of them, and a guess made online costs
//! a connection each. No new primitive: Argon2id, HKDF-SHA-256 and XChaCha20-Poly1305 are the
//! ones links already use.

use crate::{Error, StreamDecryptor, StreamEncryptor, expand, random};
use argon2::{Algorithm, Argon2, Block, Params, Version};
use buraq_protocol::TransferId;
use chacha20poly1305::{KeyInit, XChaCha20Poly1305, aead::AeadInPlace};
use hkdf::Hkdf;
use rand_core::CryptoRngCore;
use sha2::{Digest, Sha256};
use std::sync::Arc;
use subtle::ConstantTimeEq;
use x25519_dalek::{PublicKey, StaticSecret};
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

use crate::nearby_words::WORDS;

/// How many words a code has.
pub const CODE_WORDS: usize = 6;
/// Opens every handshake, so other traffic on the port is turned away at the first bytes.
pub const MAGIC: [u8; 4] = *b"BRQN";
pub const VERSION: u8 = 1;
/// Connector to acceptor: magic, version, tag, role, nonce, and the receiver's one-time
/// X25519 key when the connector receives (zeros from a sender).
pub const HELLO_BYTES: usize = 4 + 1 + 16 + 1 + 32 + 32;
/// Acceptor to connector: nonce, the receiver's one-time key when the acceptor receives, proof.
pub const REPLY_BYTES: usize = 32 + 32 + 32;
/// Connector to acceptor: proof.
pub const CONFIRM_BYTES: usize = 32;
/// Bytes a sealed message adds to its contents.
pub const SEAL_OVERHEAD: usize = 16;

// Argon2id at the cost of a passphrase: 64 MiB, three passes. A fixed salt is safe here
// because the words are random: there is no list of likely codes to precompute.
const ARGON_M_KIB: u32 = 65536;
const ARGON_T: u32 = 3;
const ARGON_P: u32 = 1;
const CODE_SALT: &[u8; 16] = b"buraq/nearby/v1.";

/// Which side of a transfer this is. Fixed by the transfer, not by who connected.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Role {
    Sender,
    Receiver,
}
impl Role {
    pub fn byte(self) -> u8 {
        match self {
            Role::Sender => 1,
            Role::Receiver => 2,
        }
    }
    pub fn from_byte(byte: u8) -> Option<Self> {
        match byte {
            1 => Some(Role::Sender),
            2 => Some(Role::Receiver),
            _ => None,
        }
    }
    pub fn other(self) -> Self {
        match self {
            Role::Sender => Role::Receiver,
            Role::Receiver => Role::Sender,
        }
    }
}

/// A word in a code was not one of the list, or there were too few or too many.
#[derive(Debug, PartialEq, Eq)]
pub enum CodeError {
    /// How many words were given.
    Count(usize),
    /// The first word that is not on the list, as typed.
    Unknown(String),
}
impl std::fmt::Display for CodeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            CodeError::Count(n) => write!(f, "a nearby code has {CODE_WORDS} words, not {n}"),
            CodeError::Unknown(word) => write!(f, "“{word}” is not a word nearby codes use"),
        }
    }
}
impl std::error::Error for CodeError {}

/// Six words someone can read out or type, such as `orbit-salad-…`.
#[derive(Clone, Zeroize, ZeroizeOnDrop)]
pub struct Code([u16; CODE_WORDS]);
impl Code {
    pub fn generate(rng: &mut impl CryptoRngCore) -> Result<Self, Error> {
        let mut words = [0u16; CODE_WORDS];
        for word in &mut words {
            // 1296 divides 64,800 evenly; above that would favour the first words.
            *word = loop {
                let n = u16::from_le_bytes(random::<2>(rng)?);
                if n < 64_800 {
                    break n % WORDS.len() as u16;
                }
            };
        }
        Ok(Self(words))
    }

    /// Reads a code as people type it: any case, words split by spaces, hyphens, dots or
    /// commas, and any word shortened to its first three letters or more.
    pub fn parse(text: &str) -> Result<Self, CodeError> {
        let tokens: Vec<&str> = text
            .split(|c: char| c.is_whitespace() || matches!(c, '-' | '.' | ',' | '_' | '/'))
            .filter(|t| !t.is_empty())
            .collect();
        if tokens.len() != CODE_WORDS {
            return Err(CodeError::Count(tokens.len()));
        }
        let mut words = [0u16; CODE_WORDS];
        for (slot, token) in words.iter_mut().zip(&tokens) {
            *slot = word_index(token).ok_or_else(|| CodeError::Unknown((*token).to_owned()))?;
        }
        Ok(Self(words))
    }

    /// The words joined with hyphens, as the apps show it.
    pub fn words(&self) -> Zeroizing<String> {
        let mut out = Zeroizing::new(String::new());
        for (i, &n) in self.0.iter().enumerate() {
            if i > 0 {
                out.push('-');
            }
            out.push_str(WORDS[n as usize]);
        }
        out
    }

    /// Stretches the code into the key both sides use. Takes about as long as unlocking a
    /// passphrase, so run it off the interface thread.
    pub fn key(&self) -> Result<NearbyKey, Error> {
        let mut text = Zeroizing::new(String::from("buraq nearby v1:"));
        text.push_str(&self.words());
        let params =
            Params::new(ARGON_M_KIB, ARGON_T, ARGON_P, Some(32)).map_err(|_| Error::Parameters)?;
        let mut memory = Zeroizing::new(vec![Block::default(); params.block_count()]);
        let mut stretched = Zeroizing::new([0u8; 32]);
        Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
            .hash_password_into_with_memory(
                text.as_bytes(),
                CODE_SALT,
                stretched.as_mut(),
                memory.as_mut_slice(),
            )
            .map_err(|_| Error::Parameters)?;
        let hk = Hkdf::<Sha256>::new(Some(b"buraq/v1/nearby/code"), stretched.as_slice());
        Ok(NearbyKey(expand(&hk, b"buraq/v1/nearby/key")))
    }
}

fn word_index(token: &str) -> Option<u16> {
    let token = token.to_ascii_lowercase();
    if token.len() < 3 || !token.bytes().all(|b| b.is_ascii_lowercase()) {
        return None;
    }
    // Every word has its own first three letters, so a prefix of three or more letters
    // names at most one word.
    WORDS
        .iter()
        .position(|w| w.starts_with(token.as_str()))
        .map(|i| i as u16)
}

/// Whether text is shaped like a nearby code: six words from the list. For telling a code
/// apart from a link before anything else happens.
pub fn looks_like_code(text: &str) -> bool {
    Code::parse(text).is_ok()
}

/// The secret both sides of a nearby transfer hold.
#[derive(Clone, Zeroize, ZeroizeOnDrop)]
pub struct NearbyKey(Zeroizing<[u8; 32]>);
impl NearbyKey {
    /// From a transfer's derived nearby secret (see `PreparedUpload::nearby_key`).
    pub(crate) fn from_secret(secret: Zeroizing<[u8; 32]>) -> Self {
        Self(secret)
    }
    fn hkdf(&self) -> Hkdf<Sha256> {
        Hkdf::<Sha256>::new(Some(b"buraq/v1/nearby"), self.0.as_slice())
    }
    /// What the two sides look for on the network.
    pub fn tag(&self) -> [u8; 16] {
        *expand(&self.hkdf(), b"buraq/v1/nearby/tag")
    }
}

/// A sender's own key for one link: the public half travels sealed in the link's details, so
/// receivers can tell the real sender from anyone else who has the link.
pub struct SenderSecret(StaticSecret);
impl SenderSecret {
    pub fn generate(rng: &mut impl CryptoRngCore) -> Result<Self, Error> {
        Ok(Self(StaticSecret::from(*Zeroizing::new(random::<32>(
            rng,
        )?))))
    }
    pub fn public(&self) -> [u8; 32] {
        PublicKey::from(&self.0).to_bytes()
    }
}

/// One side of a handshake: the key, the role, and for a link, the sender's own key.
#[derive(Clone)]
pub struct Party {
    key: NearbyKey,
    role: Role,
    /// The sender's secret, on the sending side of a link.
    secret: Option<Arc<SenderSecret>>,
    /// The sender's public key, on the receiving side of a link, from its sealed details.
    sender: Option<[u8; 32]>,
}
impl Party {
    /// A sender. `secret` for a link; a code has none.
    pub fn sender(key: NearbyKey, secret: Option<Arc<SenderSecret>>) -> Self {
        Self {
            key,
            role: Role::Sender,
            secret,
            sender: None,
        }
    }
    /// A receiver. `sender` is the public key from a link's details; a code has none.
    pub fn receiver(key: NearbyKey, sender: Option<[u8; 32]>) -> Self {
        Self {
            key,
            role: Role::Receiver,
            secret: None,
            sender,
        }
    }
    pub fn tag(&self) -> [u8; 16] {
        self.key.tag()
    }
    pub fn role(&self) -> Role {
        self.role
    }

    /// The key both sides prove and derive from. For a link, it mixes in an X25519 exchange
    /// between the receiver's one-time key and the sender's own, which only the real sender can
    /// complete.
    fn mixed(
        &self,
        receiver_share: &[u8; 32],
        ephemeral: Option<&StaticSecret>,
    ) -> Result<Zeroizing<[u8; 32]>, Error> {
        let mut ikm = Zeroizing::new(Vec::with_capacity(64));
        ikm.extend_from_slice(self.key.0.as_slice());
        let shared = match (self.role, &self.secret, &self.sender, ephemeral) {
            (Role::Sender, Some(secret), _, _) => {
                Some(secret.0.diffie_hellman(&PublicKey::from(*receiver_share)))
            }
            (Role::Receiver, _, Some(sender), Some(ephemeral)) => {
                Some(ephemeral.diffie_hellman(&PublicKey::from(*sender)))
            }
            _ => None,
        };
        if let Some(shared) = shared {
            if !shared.was_contributory() {
                return Err(Error::Authentication);
            }
            ikm.extend_from_slice(shared.as_bytes());
        }
        let hk = Hkdf::<Sha256>::new(Some(b"buraq/v1/nearby/mix"), &ikm);
        Ok(expand(&hk, b"buraq/v1/nearby/mixed"))
    }
}

/// The tag a hello is for, to pick which of several shared keys answers it.
pub fn hello_tag(hello: &[u8; HELLO_BYTES]) -> [u8; 16] {
    hello[5..21].try_into().expect("16 bytes")
}

/// A one-time X25519 key for the receiving side, and what it sends of it.
fn receiver_share(
    role: Role,
    rng: &mut impl CryptoRngCore,
) -> Result<(Option<StaticSecret>, [u8; 32]), Error> {
    if role != Role::Receiver {
        return Ok((None, [0; 32]));
    }
    let secret = StaticSecret::from(*Zeroizing::new(random::<32>(rng)?));
    let public = PublicKey::from(&secret).to_bytes();
    Ok((Some(secret), public))
}

/// A proof that the side `who` holds the key, bound to everything said so far.
fn proof(mixed: &[u8; 32], who: &[u8], transcript: &[u8]) -> [u8; 32] {
    let hk = Hkdf::<Sha256>::new(Some(b"buraq/v1/nearby/confirm"), mixed);
    let mut info = Vec::with_capacity(24 + transcript.len());
    info.extend_from_slice(b"buraq/v1/nearby/");
    info.extend_from_slice(who);
    info.extend_from_slice(transcript);
    let mut out = [0; 32];
    hk.expand(&info, &mut out).expect("32-byte output");
    out
}

/// Hello and reply without the reply's proof: what both proofs and the session cover.
fn transcript(hello: &[u8; HELLO_BYTES], reply: &[u8; REPLY_BYTES]) -> Vec<u8> {
    let mut t = hello.to_vec();
    t.extend_from_slice(&reply[..64]);
    t
}

/// The side that opened the connection, after its hello.
pub struct Connecting {
    party: Party,
    ephemeral: Option<StaticSecret>,
    hello: [u8; HELLO_BYTES],
}

/// Opens a handshake. Send the returned bytes first.
pub fn connect(
    party: Party,
    rng: &mut impl CryptoRngCore,
) -> Result<(Connecting, [u8; HELLO_BYTES]), Error> {
    let (ephemeral, share) = receiver_share(party.role, rng)?;
    let mut hello = [0; HELLO_BYTES];
    hello[..4].copy_from_slice(&MAGIC);
    hello[4] = VERSION;
    hello[5..21].copy_from_slice(&party.tag());
    hello[21] = party.role.byte();
    hello[22..54].copy_from_slice(&random::<32>(rng)?);
    hello[54..].copy_from_slice(&share);
    Ok((
        Connecting {
            party,
            ephemeral,
            hello,
        },
        hello,
    ))
}

impl Connecting {
    /// Checks the other side's proof. Returns the session and the confirmation to send back.
    pub fn finish(
        self,
        reply: &[u8; REPLY_BYTES],
    ) -> Result<(Session, [u8; CONFIRM_BYTES]), Error> {
        let share: [u8; 32] = match self.party.role {
            Role::Receiver => self.hello[54..].try_into().expect("32 bytes"),
            Role::Sender => reply[32..64].try_into().expect("32 bytes"),
        };
        let mixed = self.party.mixed(&share, self.ephemeral.as_ref())?;
        let transcript = transcript(&self.hello, reply);
        if !bool::from(proof(&mixed, b"accept", &transcript).ct_eq(&reply[64..])) {
            return Err(Error::Authentication);
        }
        let confirm = proof(&mixed, b"connect", &transcript);
        Ok((Session::new(&mixed, self.party.role, &transcript), confirm))
    }
}

/// The side that accepted the connection, after answering the hello.
pub struct Accepting {
    role: Role,
    mixed: Zeroizing<[u8; 32]>,
    transcript: Vec<u8>,
}

/// Answers the other side's hello. Fails, before anything is sent back, when the hello is not
/// for this key or comes from the same role.
pub fn accept(
    party: &Party,
    hello: &[u8; HELLO_BYTES],
    rng: &mut impl CryptoRngCore,
) -> Result<(Accepting, [u8; REPLY_BYTES]), Error> {
    if hello[..4] != MAGIC || hello[4] != VERSION {
        return Err(Error::NewerFormat);
    }
    if !bool::from(hello[5..21].ct_eq(&party.tag()))
        || Role::from_byte(hello[21]) != Some(party.role.other())
    {
        return Err(Error::Authentication);
    }
    let (ephemeral, own_share) = receiver_share(party.role, rng)?;
    let share: [u8; 32] = match party.role {
        Role::Sender => hello[54..].try_into().expect("32 bytes"),
        Role::Receiver => own_share,
    };
    let mixed = party.mixed(&share, ephemeral.as_ref())?;
    let mut reply = [0; REPLY_BYTES];
    reply[..32].copy_from_slice(&random::<32>(rng)?);
    reply[32..64].copy_from_slice(&own_share);
    let transcript = transcript(hello, &reply);
    reply[64..].copy_from_slice(&proof(&mixed, b"accept", &transcript));
    Ok((
        Accepting {
            role: party.role,
            mixed,
            transcript,
        },
        reply,
    ))
}

impl Accepting {
    pub fn finish(self, confirm: &[u8; CONFIRM_BYTES]) -> Result<Session, Error> {
        if !bool::from(proof(&self.mixed, b"connect", &self.transcript).ct_eq(confirm)) {
            return Err(Error::Authentication);
        }
        Ok(Session::new(&self.mixed, self.role, &self.transcript))
    }
}

/// One direction of sealed messages: its own key and a counter for the nonce.
struct Direction {
    cipher: XChaCha20Poly1305,
    counter: u64,
}
impl Direction {
    fn nonce(&self) -> [u8; 24] {
        let mut nonce = [0; 24];
        nonce[16..].copy_from_slice(&self.counter.to_be_bytes());
        nonce
    }
}

/// An authenticated session between one sender and one receiver.
pub struct Session {
    role: Role,
    out: Direction,
    incoming: Direction,
    frames: Zeroizing<[u8; 32]>,
    id: TransferId,
}
impl Session {
    fn new(mixed: &[u8; 32], role: Role, transcript: &[u8]) -> Self {
        let transcript = Sha256::digest(transcript);
        let hk = Hkdf::<Sha256>::new(Some(&transcript), mixed);
        let to_receiver = expand::<32>(&hk, b"buraq/v1/nearby/to-receiver");
        let to_sender = expand::<32>(&hk, b"buraq/v1/nearby/to-sender");
        let (out, incoming) = match role {
            Role::Sender => (to_receiver, to_sender),
            Role::Receiver => (to_sender, to_receiver),
        };
        Self {
            role,
            out: Direction {
                cipher: XChaCha20Poly1305::new((&*out).into()),
                counter: 0,
            },
            incoming: Direction {
                cipher: XChaCha20Poly1305::new((&*incoming).into()),
                counter: 0,
            },
            frames: expand(&hk, b"buraq/v1/nearby/frames"),
            id: TransferId(*expand(&hk, b"buraq/v1/nearby/id")),
        }
    }

    pub fn role(&self) -> Role {
        self.role
    }

    /// Seals the next message to the other side. Messages must arrive in order.
    pub fn seal(&mut self, message: &[u8]) -> Result<Vec<u8>, Error> {
        let mut out = message.to_vec();
        let nonce = self.out.nonce();
        self.out
            .cipher
            .encrypt_in_place((&nonce).into(), b"buraq/v1/nearby/message", &mut out)
            .map_err(|_| Error::Authentication)?;
        self.out.counter += 1;
        Ok(out)
    }

    /// Opens the next message from the other side.
    pub fn open(&mut self, sealed: &[u8]) -> Result<Zeroizing<Vec<u8>>, Error> {
        let mut out = Zeroizing::new(sealed.to_vec());
        let nonce = self.incoming.nonce();
        self.incoming
            .cipher
            .decrypt_in_place((&nonce).into(), b"buraq/v1/nearby/message", &mut *out)
            .map_err(|_| Error::Authentication)?;
        self.incoming.counter += 1;
        Ok(out)
    }

    /// Encrypts the file the sender streams, `total` bytes, in the frames links use.
    pub fn encryptor(&self, total: u64) -> Result<StreamEncryptor, Error> {
        if self.role != Role::Sender {
            return Err(Error::Parameters);
        }
        Ok(StreamEncryptor::new(self.frames.clone(), self.id, total))
    }

    /// Decrypts and checks the file as it arrives. A cut-short file fails at `finish`.
    pub fn decryptor(&self, total: u64) -> Result<StreamDecryptor, Error> {
        if self.role != Role::Receiver {
            return Err(Error::Parameters);
        }
        StreamDecryptor::new(self.frames.clone(), self.id, total, 0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rand_core::{CryptoRng, RngCore};

    /// Test-only randomness: xorshift64*, seeded from the clock so runs differ.
    struct Rng(u64);
    impl CryptoRng for Rng {}
    impl RngCore for Rng {
        fn next_u32(&mut self) -> u32 {
            self.next_u64() as u32
        }
        fn next_u64(&mut self) -> u64 {
            self.0 ^= self.0 >> 12;
            self.0 ^= self.0 << 25;
            self.0 ^= self.0 >> 27;
            self.0.wrapping_mul(0x2545_f491_4f6c_dd1d)
        }
        fn fill_bytes(&mut self, dest: &mut [u8]) {
            for chunk in dest.chunks_mut(8) {
                let n = self.next_u64().to_le_bytes();
                chunk.copy_from_slice(&n[..chunk.len()]);
            }
        }
        fn try_fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), rand_core::Error> {
            self.fill_bytes(dest);
            Ok(())
        }
    }
    static SEED: std::sync::Mutex<Option<u64>> = std::sync::Mutex::new(None);
    fn rng() -> Rng {
        let mut seed = SEED.lock().unwrap();
        let next = seed.unwrap_or_else(|| {
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos() as u64
                | 1
        });
        let mut r = Rng(next);
        *seed = Some(r.next_u64() | 1);
        r
    }

    fn quick_key(byte: u8) -> NearbyKey {
        NearbyKey::from_secret(Zeroizing::new([byte; 32]))
    }

    /// Runs a handshake. Who connects does not change who sends.
    fn pair(
        sender: Party,
        receiver: Party,
        receiver_connects: bool,
    ) -> Result<(Session, Session), Error> {
        let (connector, acceptor) = if receiver_connects {
            (receiver, sender)
        } else {
            (sender, receiver)
        };
        let (connecting, hello) = connect(connector, &mut rng())?;
        let (accepting, reply) = accept(&acceptor, &hello, &mut rng())?;
        let (c, confirm) = connecting.finish(&reply)?;
        let a = accepting.finish(&confirm)?;
        Ok(if receiver_connects { (a, c) } else { (c, a) })
    }

    fn handshake(sender: &NearbyKey, receiver: &NearbyKey) -> Result<(Session, Session), Error> {
        pair(
            Party::sender(sender.clone(), None),
            Party::receiver(receiver.clone(), None),
            true,
        )
    }

    #[test]
    fn words_cover_the_list_and_have_unique_prefixes() {
        let mut prefixes = std::collections::HashSet::new();
        for w in WORDS {
            assert!(
                w.len() >= 3 && w.bytes().all(|b| b.is_ascii_lowercase()),
                "{w}"
            );
            assert!(prefixes.insert(&w[..3]), "{w}");
        }
        assert_eq!(WORDS.len(), 1296);
    }

    #[test]
    fn code_round_trips_and_forgives_typing() {
        let code = Code::generate(&mut rng()).unwrap();
        let words = code.words();
        assert_eq!(Code::parse(&words).unwrap().0, code.0);
        let shouted = words.to_uppercase().replace('-', "  ");
        assert_eq!(Code::parse(&shouted).unwrap().0, code.0);
        let short: Vec<&str> = words.split('-').map(|w| &w[..3]).collect();
        assert_eq!(Code::parse(&short.join(".")).unwrap().0, code.0);
        assert!(looks_like_code(&words));
    }

    #[test]
    fn bad_codes_say_what_is_wrong() {
        assert_eq!(Code::parse("zebra zodiac").err(), Some(CodeError::Count(2)));
        assert_eq!(
            Code::parse("zebra zodiac zombie zipping zealot qqq").err(),
            Some(CodeError::Unknown("qqq".into()))
        );
        assert_eq!(
            Code::parse("zebra zodiac zombie zipping zealot ze").err(),
            Some(CodeError::Unknown("ze".into()))
        );
        assert!(!looks_like_code("https://s.buraq.fly/t/abc#key"));
        assert!(!looks_like_code(
            "zebra zodiac zombie zipping zealot zebras"
        ));
    }

    #[test]
    fn generated_words_are_spread_across_the_list() {
        let mut seen = vec![0u32; WORDS.len()];
        for _ in 0..2000 {
            for n in Code::generate(&mut rng()).unwrap().0 {
                seen[n as usize] += 1;
            }
        }
        // 12,000 draws over 1,296 words: about 9 each. None missing from most of the list.
        assert!(seen.iter().filter(|&&n| n > 0).count() > 1200);
        assert!(seen.iter().all(|&n| n < 40));
    }

    #[test]
    fn same_code_gives_same_key_and_tag() {
        let code = Code::parse("zebra zodiac zombie zipping zealot zucchini").unwrap();
        let a = code.key().unwrap();
        let b = Code::parse("ZEB-zod-zom-zip-zea-zuc")
            .unwrap()
            .key()
            .unwrap();
        assert_eq!(*a.0, *b.0);
        assert_eq!(a.tag(), b.tag());
        let other = Code::parse("zebra zodiac zombie zipping zealot yoyo").unwrap();
        assert_ne!(other.key().unwrap().tag(), a.tag());
    }

    #[test]
    fn handshake_agrees_and_seals_both_ways() {
        let key = quick_key(7);
        let (mut s, mut r) = handshake(&key, &key).unwrap();
        let sealed = s.seal(b"offer").unwrap();
        assert_eq!(sealed.len(), 5 + SEAL_OVERHEAD);
        assert_eq!(&**r.open(&sealed).unwrap(), b"offer");
        let back = r.seal(b"accept").unwrap();
        assert_eq!(&**s.open(&back).unwrap(), b"accept");
        // The same message twice seals differently, and a replay fails.
        let again = s.seal(b"offer").unwrap();
        assert_ne!(again, sealed);
        assert!(r.open(&sealed).is_err());
    }

    #[test]
    fn frames_stream_and_catch_a_short_file() {
        let key = quick_key(9);
        let (s, r) = handshake(&key, &key).unwrap();
        let data = vec![42u8; 3 << 20];
        let mut wire = Vec::new();
        let mut enc = s.encryptor(data.len() as u64).unwrap();
        enc.push(&data, |f| {
            wire.extend_from_slice(f);
            Ok(())
        })
        .unwrap();
        enc.finish(|f| {
            wire.extend_from_slice(f);
            Ok(())
        })
        .unwrap();
        let mut out = Vec::new();
        let mut dec = r.decryptor(data.len() as u64).unwrap();
        dec.push(&wire, |p| {
            out.extend_from_slice(p);
            Ok(())
        })
        .unwrap();
        dec.finish().unwrap();
        assert_eq!(out, data);

        let mut short = r.decryptor(data.len() as u64).unwrap();
        short.push(&wire[..wire.len() - 100], |_| Ok(())).unwrap();
        assert!(short.finish().is_err());
        assert!(s.decryptor(1).is_err() && r.encryptor(1).is_err());
    }

    #[test]
    fn sessions_differ_each_time() {
        let key = quick_key(3);
        let (mut s1, _) = handshake(&key, &key).unwrap();
        let (mut s2, mut r2) = handshake(&key, &key).unwrap();
        let a = s1.seal(b"same").unwrap();
        let b = s2.seal(b"same").unwrap();
        assert_ne!(a, b);
        assert!(r2.open(&a).is_err());
        assert_eq!(&**r2.open(&b).unwrap(), b"same");
    }

    #[test]
    fn wrong_key_or_role_is_refused() {
        assert_eq!(
            handshake(&quick_key(1), &quick_key(2)).err(),
            Some(Error::Authentication)
        );
        let key = quick_key(4);
        let (_, hello) = connect(Party::sender(key.clone(), None), &mut rng()).unwrap();
        assert!(accept(&Party::sender(key.clone(), None), &hello, &mut rng()).is_err());
        let mut odd = hello;
        odd[0] = b'X';
        assert!(accept(&Party::receiver(key, None), &odd, &mut rng()).is_err());
    }

    #[test]
    fn tampered_reply_or_confirm_fails() {
        let key = quick_key(5);
        let (connecting, hello) = connect(Party::receiver(key.clone(), None), &mut rng()).unwrap();
        let (accepting, mut reply) = accept(&Party::sender(key, None), &hello, &mut rng()).unwrap();
        reply[70] ^= 1;
        assert!(connecting.finish(&reply).is_err());
        let mut bad = [0u8; CONFIRM_BYTES];
        bad[0] = 1;
        assert!(accepting.finish(&bad).is_err());
    }

    #[test]
    fn link_and_code_keys_are_separate() {
        use crate::{MasterKey, open_transfer, prepare_upload};
        use buraq_protocol::{Growth, Metadata, PayloadType};
        let master = MasterKey::generate(&mut rng()).unwrap();
        let id = crate::new_transfer_id(&mut rng()).unwrap();
        let metadata = Metadata {
            schema_version: 1,
            payload_type: PayloadType::SingleFile,
            display_name: "a.txt".into(),
            mime_type: "text/plain".into(),
            total_plaintext_size: 5,
            manifest: None,
            nearby_sender: None,
        };
        let up =
            prepare_upload(&master, id, &metadata, None, 16, Growth::Even, &mut rng()).unwrap();
        let opened = open_transfer(&master, id, &up.envelope, None).unwrap();
        // Sender and receiver of a link reach the same key.
        assert_eq!(up.nearby_key().tag(), opened.nearby_key().tag());
        assert_ne!(*up.nearby_key().0, *up.stream_key());
        let secret = Arc::new(SenderSecret::generate(&mut rng()).unwrap());
        let public = secret.public();
        for receiver_connects in [true, false] {
            let (mut s, mut r) = pair(
                Party::sender(up.nearby_key(), Some(secret.clone())),
                Party::receiver(opened.nearby_key(), Some(public)),
                receiver_connects,
            )
            .unwrap();
            assert_eq!(&**r.open(&s.seal(b"hi").unwrap()).unwrap(), b"hi");
        }
        // Someone else with the link cannot pose as its sender, whoever connects.
        let impostor = Arc::new(SenderSecret::generate(&mut rng()).unwrap());
        for receiver_connects in [true, false] {
            for secret in [None, Some(impostor.clone())] {
                assert!(
                    pair(
                        Party::sender(opened.nearby_key(), secret),
                        Party::receiver(opened.nearby_key(), Some(public)),
                        receiver_connects,
                    )
                    .is_err()
                );
            }
        }
        // A receiver that skips the check would still not match the real sender.
        assert!(
            pair(
                Party::sender(up.nearby_key(), Some(secret)),
                Party::receiver(opened.nearby_key(), None),
                true,
            )
            .is_err()
        );
    }
}

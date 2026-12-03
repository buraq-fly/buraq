// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! TLS for every connection the apps make, with a post-quantum key exchange.
//!
//! Connections offer `X25519MLKEM768` first: the hybrid of X25519 and ML-KEM-768 (FIPS 203) that
//! browsers and Cloudflare use, so recorded traffic stays private even against a future quantum
//! computer. ML-KEM comes from the formally verified libcrux implementation, X25519 from ring. A
//! server that does not offer the hybrid asks for plain X25519 and the connection goes on.

use libcrux_ml_kem::mlkem768;
use rand_core::{OsRng, RngCore};
use rustls::crypto::{ActiveKeyExchange, CryptoProvider, SharedSecret, SupportedKxGroup, ring};
use rustls::{ClientConfig, Error, NamedGroup, PeerMisbehaved, ProtocolVersion, RootCertStore};
use std::sync::{Arc, OnceLock};
use zeroize::Zeroizing;

const MLKEM_PUBLIC_BYTES: usize = 1184;
const MLKEM_CIPHERTEXT_BYTES: usize = 1088;
const X25519_BYTES: usize = 32;

/// The `X25519MLKEM768` group (draft-ietf-tls-ecdhe-mlkem): the client share is the ML-KEM
/// encapsulation key then the X25519 key, the server share the ML-KEM ciphertext then its X25519
/// key, and the secret is the ML-KEM secret then the X25519 secret.
#[derive(Debug)]
struct X25519MlKem768;

static HYBRID: X25519MlKem768 = X25519MlKem768;

impl SupportedKxGroup for X25519MlKem768 {
    fn start(&self) -> Result<Box<dyn ActiveKeyExchange>, Error> {
        let x25519 = ring::kx_group::X25519.start()?;
        let mut seed = Zeroizing::new([0u8; 64]);
        OsRng
            .try_fill_bytes(seed.as_mut())
            .map_err(|_| Error::FailedToGetRandomBytes)?;
        let (private, public) = mlkem768::generate_key_pair(*seed).into_parts();
        let mut share = Vec::with_capacity(MLKEM_PUBLIC_BYTES + X25519_BYTES);
        share.extend_from_slice(public.as_slice());
        share.extend_from_slice(x25519.pub_key());
        Ok(Box::new(Active {
            x25519: Some(x25519),
            mlkem: private,
            share,
        }))
    }

    fn name(&self) -> NamedGroup {
        NamedGroup::X25519MLKEM768
    }

    fn usable_for_version(&self, version: ProtocolVersion) -> bool {
        version == ProtocolVersion::TLSv1_3
    }
}

struct Active {
    x25519: Option<Box<dyn ActiveKeyExchange>>,
    mlkem: mlkem768::MlKem768PrivateKey,
    share: Vec<u8>,
}

impl Drop for Active {
    fn drop(&mut self) {
        use zeroize::Zeroize;
        self.mlkem[0..].zeroize();
    }
}

impl ActiveKeyExchange for Active {
    fn complete(mut self: Box<Self>, peer: &[u8]) -> Result<SharedSecret, Error> {
        let invalid = || Error::from(PeerMisbehaved::InvalidKeyShare);
        if peer.len() != MLKEM_CIPHERTEXT_BYTES + X25519_BYTES {
            return Err(invalid());
        }
        let (ciphertext, x25519_peer) = peer.split_at(MLKEM_CIPHERTEXT_BYTES);
        let ciphertext: [u8; MLKEM_CIPHERTEXT_BYTES] =
            ciphertext.try_into().map_err(|_| invalid())?;
        let mlkem = Zeroizing::new(mlkem768::decapsulate(&self.mlkem, &ciphertext.into()));
        let x25519 = self
            .x25519
            .take()
            .ok_or_else(invalid)?
            .complete(x25519_peer)?;
        let mut secret = Vec::with_capacity(64);
        secret.extend_from_slice(mlkem.as_ref());
        secret.extend_from_slice(x25519.secret_bytes());
        Ok(SharedSecret::from(secret))
    }

    fn pub_key(&self) -> &[u8] {
        &self.share
    }

    fn group(&self) -> NamedGroup {
        NamedGroup::X25519MLKEM768
    }
}

fn provider() -> Arc<CryptoProvider> {
    static PROVIDER: OnceLock<Arc<CryptoProvider>> = OnceLock::new();
    PROVIDER
        .get_or_init(|| {
            let mut provider = ring::default_provider();
            provider.kx_groups.insert(0, &HYBRID);
            Arc::new(provider)
        })
        .clone()
}

/// The TLS settings every HTTP client uses: the hybrid key exchange first, TLS 1.2 or later, and
/// the Mozilla root certificates the apps have always trusted.
pub fn config() -> ClientConfig {
    let roots = RootCertStore {
        roots: webpki_roots::TLS_SERVER_ROOTS.to_vec(),
    };
    ClientConfig::builder_with_provider(provider())
        .with_safe_default_protocol_versions()
        .expect("the ring provider supports TLS 1.2 and 1.3")
        .with_root_certificates(roots)
        .with_no_client_auth()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn offers_the_hybrid_first() {
        let provider = provider();
        assert_eq!(provider.kx_groups[0].name(), NamedGroup::X25519MLKEM768);
        assert!(
            provider
                .kx_groups
                .iter()
                .any(|g| g.name() == NamedGroup::X25519)
        );
    }

    #[test]
    fn hybrid_agrees_with_a_server_side_exchange() {
        // Plays the server: encapsulate to the client's ML-KEM key, run X25519 against its share.
        let client = HYBRID.start().unwrap();
        let share = client.pub_key().to_vec();
        assert_eq!(share.len(), MLKEM_PUBLIC_BYTES + X25519_BYTES);
        let public: [u8; MLKEM_PUBLIC_BYTES] = share[..MLKEM_PUBLIC_BYTES].try_into().unwrap();
        let (ciphertext, server_mlkem) = mlkem768::encapsulate(&public.into(), [7; 32]);
        let server_x25519 = ring::kx_group::X25519
            .start_and_complete(&share[MLKEM_PUBLIC_BYTES..])
            .unwrap();
        let mut reply = ciphertext.as_ref().to_vec();
        reply.extend_from_slice(&server_x25519.pub_key);
        let mut expected = server_mlkem.to_vec();
        expected.extend_from_slice(server_x25519.secret.secret_bytes());
        assert_eq!(client.complete(&reply).unwrap().secret_bytes(), expected);
    }

    /// Needs the network: `cargo test -p buraq-client tls -- --ignored`.
    #[test]
    #[ignore]
    fn cloudflare_negotiates_the_hybrid() {
        use std::io::{Read, Write};
        let host = "cloudflare.com";
        let name = rustls::pki_types::ServerName::try_from(host).unwrap();
        let mut conn = rustls::ClientConnection::new(Arc::new(config()), name).unwrap();
        let mut sock = std::net::TcpStream::connect((host, 443)).unwrap();
        let mut tls = rustls::Stream::new(&mut conn, &mut sock);
        tls.write_all(b"HEAD / HTTP/1.1\r\nHost: cloudflare.com\r\nConnection: close\r\n\r\n")
            .unwrap();
        let mut reply = Vec::new();
        let _ = tls.read_to_end(&mut reply);
        assert!(reply.starts_with(b"HTTP/1.1"));
        assert_eq!(
            conn.negotiated_key_exchange_group().map(|g| g.name()),
            Some(NamedGroup::X25519MLKEM768)
        );
    }

    #[test]
    fn refuses_a_malformed_server_share() {
        assert!(HYBRID.start().unwrap().complete(&[0; 64]).is_err());
    }
}

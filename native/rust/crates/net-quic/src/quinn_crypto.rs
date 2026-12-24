//! Pure-Rust bridge between `quinn_proto::crypto` traits and our pure-Rust
//! `rustls` `CryptoProvider`, replacing `quinn-proto`'s `ring`/`aws-lc-rs`
//! feature dependency with audited RustCrypto primitives.

use std::any::Any;
use std::io;
use std::sync::Arc;

use aes_gcm::aead::generic_array::GenericArray;
use aes_gcm::{AeadInPlace, Aes128Gcm, Aes256Gcm, KeyInit};
use bytes::BytesMut;
use hkdf::Hkdf;
use hmac::{Hmac, Mac};
use quinn_proto::crypto::{
    self, AeadKey, CryptoError, ExportKeyingMaterialError, HandshakeTokenKey, HeaderKey, HmacKey,
    KeyPair, Keys, PacketKey, Session, UnsupportedVersion,
};
use quinn_proto::transport_parameters::TransportParameters;
use quinn_proto::{ConnectError, ConnectionId, Side, TransportError, TransportErrorCode};
use rustls::pki_types::{CertificateDer, ServerName};
use rustls::quic::{
    ClientConnection, Connection, HeaderProtectionKey, KeyChange, PacketKey as RustlsPacketKey,
    Secrets, ServerConnection, Suite, Version,
};
use sha2::Sha256;
use subtle::ConstantTimeEq;
use zeroize::Zeroizing;

const RETRY_INTEGRITY_KEY_DRAFT: [u8; 16] = [
    0xcc, 0xce, 0x18, 0x7e, 0xd0, 0x9a, 0x09, 0xd0, 0x57, 0x28, 0x15, 0x5a, 0x6c, 0xb9, 0x6b, 0xe1,
];
const RETRY_INTEGRITY_NONCE_DRAFT: [u8; 12] = [
    0xe5, 0x49, 0x30, 0xf9, 0x7f, 0x21, 0x36, 0xf0, 0x53, 0x0a, 0x8c, 0x1c,
];

const RETRY_INTEGRITY_KEY_V1: [u8; 16] = [
    0xbe, 0x0c, 0x69, 0x0b, 0x9f, 0x66, 0x57, 0x5a, 0x1d, 0x76, 0x6b, 0x54, 0xe3, 0x68, 0xc8, 0x4e,
];
const RETRY_INTEGRITY_NONCE_V1: [u8; 12] = [
    0x46, 0x15, 0x99, 0xd3, 0x5d, 0x63, 0x2b, 0xf2, 0x23, 0x98, 0x25, 0xbb,
];

// ---------------------------------------------------------------------------
// Endpoint stateless reset HMAC key & Server handshake token key
// ---------------------------------------------------------------------------

pub struct PureHmacKey {
    key: Zeroizing<[u8; 64]>,
}

impl PureHmacKey {
    pub fn random() -> Result<Self, std::io::Error> {
        let mut key = Zeroizing::new([0u8; 64]);
        getrandom::getrandom(key.as_mut())
            .map_err(|e| std::io::Error::other(format!("OS CSPRNG failed: {e}")))?;
        Ok(Self { key })
    }
}

impl HmacKey for PureHmacKey {
    fn sign(&self, data: &[u8], signature_out: &mut [u8]) {
        let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(self.key.as_ref())
            .expect("HMAC-SHA256 accepts 64-byte key");
        mac.update(data);
        let tag = mac.finalize().into_bytes();
        signature_out.copy_from_slice(&tag[..signature_out.len()]);
    }

    fn signature_len(&self) -> usize {
        32
    }

    fn verify(&self, data: &[u8], signature: &[u8]) -> Result<(), CryptoError> {
        let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(self.key.as_ref())
            .expect("HMAC-SHA256 accepts 64-byte key");
        mac.update(data);
        let expected = mac.finalize().into_bytes();
        if signature.len() == expected.len() && bool::from(expected.as_slice().ct_eq(signature)) {
            Ok(())
        } else {
            Err(CryptoError)
        }
    }
}

pub struct PureHandshakeTokenKey {
    prk: Zeroizing<[u8; 32]>,
}

impl PureHandshakeTokenKey {
    pub fn random() -> Result<Self, std::io::Error> {
        let mut prk = Zeroizing::new([0u8; 32]);
        getrandom::getrandom(prk.as_mut())
            .map_err(|e| std::io::Error::other(format!("OS CSPRNG failed: {e}")))?;
        Ok(Self { prk })
    }
}

impl HandshakeTokenKey for PureHandshakeTokenKey {
    fn aead_from_hkdf(&self, random_bytes: &[u8]) -> Box<dyn AeadKey> {
        let hk =
            Hkdf::<Sha256>::from_prk(self.prk.as_ref()).expect("32-byte PRK valid for SHA-256");
        let mut okm = Zeroizing::new([0u8; 32]);
        hk.expand(random_bytes, okm.as_mut())
            .expect("32-byte HKDF expand valid");
        let aead = Aes256Gcm::new_from_slice(okm.as_ref()).expect("AES-256 key length");
        Box::new(PureAeadKey(aead))
    }
}

struct PureAeadKey(Aes256Gcm);

impl AeadKey for PureAeadKey {
    fn seal(&self, data: &mut Vec<u8>, additional_data: &[u8]) -> Result<(), CryptoError> {
        let zero_nonce = [0u8; 12];
        let tag = self
            .0
            .encrypt_in_place_detached(GenericArray::from_slice(&zero_nonce), additional_data, data)
            .map_err(|_| CryptoError)?;
        data.extend_from_slice(tag.as_slice());
        Ok(())
    }

    fn open<'a>(
        &self,
        data: &'a mut [u8],
        additional_data: &[u8],
    ) -> Result<&'a mut [u8], CryptoError> {
        if data.len() < 16 {
            return Err(CryptoError);
        }
        let msg_len = data.len() - 16;
        let (ct, tag) = data.split_at_mut(msg_len);
        let zero_nonce = [0u8; 12];
        self.0
            .decrypt_in_place_detached(
                GenericArray::from_slice(&zero_nonce),
                additional_data,
                ct,
                GenericArray::from_slice(tag),
            )
            .map_err(|_| CryptoError)?;
        Ok(&mut data[..msg_len])
    }
}

// ---------------------------------------------------------------------------
// Quinn <-> Rustls Session, ClientConfig, ServerConfig
// ---------------------------------------------------------------------------

struct HeaderKeyWrap(Box<dyn HeaderProtectionKey>);

impl HeaderKey for HeaderKeyWrap {
    fn decrypt(&self, pn_offset: usize, packet: &mut [u8]) {
        let (header, sample) = packet.split_at_mut(pn_offset + 4);
        let (first, rest) = header.split_at_mut(1);
        let pn_end = Ord::min(pn_offset + 3, rest.len());
        self.0
            .decrypt_in_place(
                &sample[..self.sample_size()],
                &mut first[0],
                &mut rest[pn_offset - 1..pn_end],
            )
            .expect("QUIC header decryption");
    }

    fn encrypt(&self, pn_offset: usize, packet: &mut [u8]) {
        let (header, sample) = packet.split_at_mut(pn_offset + 4);
        let (first, rest) = header.split_at_mut(1);
        let pn_end = Ord::min(pn_offset + 3, rest.len());
        self.0
            .encrypt_in_place(
                &sample[..self.sample_size()],
                &mut first[0],
                &mut rest[pn_offset - 1..pn_end],
            )
            .expect("QUIC header encryption");
    }

    fn sample_size(&self) -> usize {
        self.0.sample_len()
    }
}

struct PacketKeyWrap(Box<dyn RustlsPacketKey>);

impl PacketKey for PacketKeyWrap {
    fn encrypt(&self, packet: u64, buf: &mut [u8], header_len: usize) {
        let (header, payload_tag) = buf.split_at_mut(header_len);
        let (payload, tag_storage) = payload_tag.split_at_mut(payload_tag.len() - self.tag_len());
        let tag = self
            .0
            .encrypt_in_place(packet, header, payload)
            .expect("QUIC packet encryption");
        tag_storage.copy_from_slice(tag.as_ref());
    }

    fn decrypt(
        &self,
        packet: u64,
        header: &[u8],
        payload: &mut BytesMut,
    ) -> Result<(), CryptoError> {
        let plain = self
            .0
            .decrypt_in_place(packet, header, payload.as_mut())
            .map_err(|_| CryptoError)?;
        let plain_len = plain.len();
        payload.truncate(plain_len);
        Ok(())
    }

    fn tag_len(&self) -> usize {
        self.0.tag_len()
    }

    fn confidentiality_limit(&self) -> u64 {
        self.0.confidentiality_limit()
    }

    fn integrity_limit(&self) -> u64 {
        self.0.integrity_limit()
    }
}

pub struct HandshakeData {
    pub protocol: Option<Vec<u8>>,
    pub server_name: Option<String>,
}

struct PureTlsSession {
    version: Version,
    got_handshake_data: bool,
    next_secrets: Option<Secrets>,
    inner: Connection,
    suite: Suite,
}

impl PureTlsSession {
    fn side(&self) -> Side {
        match self.inner {
            Connection::Client(_) => Side::Client,
            Connection::Server(_) => Side::Server,
        }
    }
}

fn to_rustls_side(side: Side) -> rustls::Side {
    match side {
        Side::Client => rustls::Side::Client,
        Side::Server => rustls::Side::Server,
    }
}

impl Session for PureTlsSession {
    fn initial_keys(&self, dst_cid: &ConnectionId, side: Side) -> Keys {
        derive_initial_keys(self.version, *dst_cid, side, &self.suite)
    }

    fn handshake_data(&self) -> Option<Box<dyn Any>> {
        if !self.got_handshake_data {
            return None;
        }
        Some(Box::new(HandshakeData {
            protocol: self.inner.alpn_protocol().map(|x| x.into()),
            server_name: match self.inner {
                Connection::Client(_) => None,
                Connection::Server(ref session) => session.server_name().map(|x| x.into()),
            },
        }))
    }

    fn peer_identity(&self) -> Option<Box<dyn Any>> {
        self.inner.peer_certificates().map(|certs| -> Box<dyn Any> {
            Box::new(
                certs
                    .iter()
                    .map(|c| c.clone().into_owned())
                    .collect::<Vec<CertificateDer<'static>>>(),
            )
        })
    }

    fn early_crypto(&self) -> Option<(Box<dyn HeaderKey>, Box<dyn PacketKey>)> {
        let keys = self.inner.zero_rtt_keys()?;
        Some((
            Box::new(HeaderKeyWrap(keys.header)),
            Box::new(PacketKeyWrap(keys.packet)),
        ))
    }

    fn early_data_accepted(&self) -> Option<bool> {
        match self.inner {
            Connection::Client(ref session) => Some(session.is_early_data_accepted()),
            _ => None,
        }
    }

    fn is_handshaking(&self) -> bool {
        self.inner.is_handshaking()
    }

    fn read_handshake(&mut self, buf: &[u8]) -> Result<bool, TransportError> {
        #[allow(deprecated)]
        self.inner.read_hs(buf).map_err(|e| {
            if let Some(alert) = self.inner.alert() {
                TransportError {
                    code: TransportErrorCode::crypto(alert.into()),
                    frame: None,
                    reason: e.to_string(),
                }
            } else {
                TransportError {
                    code: TransportErrorCode::PROTOCOL_VIOLATION,
                    frame: None,
                    reason: format!("TLS error: {e}"),
                }
            }
        })?;
        if !self.got_handshake_data {
            let have_server_name = match self.inner {
                Connection::Client(_) => false,
                Connection::Server(ref session) => session.server_name().is_some(),
            };
            if self.inner.alpn_protocol().is_some() || have_server_name || !self.is_handshaking() {
                self.got_handshake_data = true;
                return Ok(true);
            }
        }
        Ok(false)
    }

    fn transport_parameters(&self) -> Result<Option<TransportParameters>, TransportError> {
        match self.inner.quic_transport_parameters() {
            None => Ok(None),
            Some(buf) => match TransportParameters::read(self.side(), &mut io::Cursor::new(buf)) {
                Ok(params) => Ok(Some(params)),
                Err(e) => Err(e.into()),
            },
        }
    }

    fn write_handshake(&mut self, buf: &mut Vec<u8>) -> Option<Keys> {
        let keys = match self.inner.write_hs(buf)? {
            KeyChange::Handshake { keys } => keys,
            KeyChange::OneRtt { keys, next } => {
                self.next_secrets = Some(next);
                keys
            }
        };

        Some(Keys {
            header: KeyPair {
                local: Box::new(HeaderKeyWrap(keys.local.header)),
                remote: Box::new(HeaderKeyWrap(keys.remote.header)),
            },
            packet: KeyPair {
                local: Box::new(PacketKeyWrap(keys.local.packet)),
                remote: Box::new(PacketKeyWrap(keys.remote.packet)),
            },
        })
    }

    fn next_1rtt_keys(&mut self) -> Option<KeyPair<Box<dyn PacketKey>>> {
        let secrets = self.next_secrets.as_mut()?;
        let keys = secrets.next_packet_keys();
        Some(KeyPair {
            local: Box::new(PacketKeyWrap(keys.local)),
            remote: Box::new(PacketKeyWrap(keys.remote)),
        })
    }

    fn is_valid_retry(&self, orig_dst_cid: &ConnectionId, header: &[u8], payload: &[u8]) -> bool {
        let Some(tag_start) = payload.len().checked_sub(16) else {
            return false;
        };
        let mut pseudo_packet =
            Vec::with_capacity(header.len() + payload.len() + orig_dst_cid.len() + 1);
        pseudo_packet.push(orig_dst_cid.len() as u8);
        pseudo_packet.extend_from_slice(orig_dst_cid);
        pseudo_packet.extend_from_slice(header);
        let tag_start = tag_start + pseudo_packet.len();
        pseudo_packet.extend_from_slice(payload);

        let (nonce, key) = match self.version {
            Version::V1 => (RETRY_INTEGRITY_NONCE_V1, RETRY_INTEGRITY_KEY_V1),
            Version::V1Draft => (RETRY_INTEGRITY_NONCE_DRAFT, RETRY_INTEGRITY_KEY_DRAFT),
            _ => return false,
        };

        let aead = Aes128Gcm::new_from_slice(&key).expect("AES-128 retry key");
        let (aad, tag) = pseudo_packet.split_at_mut(tag_start);
        aead.decrypt_in_place_detached(
            GenericArray::from_slice(&nonce),
            aad,
            &mut [],
            GenericArray::from_slice(tag),
        )
        .is_ok()
    }

    fn export_keying_material(
        &self,
        output: &mut [u8],
        label: &[u8],
        context: &[u8],
    ) -> Result<(), ExportKeyingMaterialError> {
        self.inner
            .export_keying_material(output, label, Some(context))
            .map_err(|_| ExportKeyingMaterialError)?;
        Ok(())
    }
}

pub struct PureQuicClientConfig {
    inner: Arc<rustls::ClientConfig>,
    initial: Suite,
}

impl PureQuicClientConfig {
    pub fn new(inner: Arc<rustls::ClientConfig>) -> Result<Self, &'static str> {
        let initial = initial_suite_from_provider(inner.crypto_provider())
            .ok_or("TLS13_AES_128_GCM_SHA256 initial QUIC suite missing")?;
        Ok(Self { inner, initial })
    }
}

impl crypto::ClientConfig for PureQuicClientConfig {
    fn start_session(
        self: Arc<Self>,
        version: u32,
        server_name: &str,
        params: &TransportParameters,
    ) -> Result<Box<dyn Session>, ConnectError> {
        let version = interpret_version(version)?;
        let sni = ServerName::try_from(server_name)
            .map_err(|_| ConnectError::InvalidServerName(server_name.into()))?
            .to_owned();
        let conn = ClientConnection::new(self.inner.clone(), version, sni, encode_params(params))
            .map_err(|_| ConnectError::InvalidServerName(server_name.into()))?;
        Ok(Box::new(PureTlsSession {
            version,
            got_handshake_data: false,
            next_secrets: None,
            inner: Connection::Client(conn),
            suite: self.initial,
        }))
    }
}

pub struct PureQuicServerConfig {
    inner: Arc<rustls::ServerConfig>,
    initial: Suite,
}

impl PureQuicServerConfig {
    pub fn new(inner: Arc<rustls::ServerConfig>) -> Result<Self, &'static str> {
        let initial = initial_suite_from_provider(inner.crypto_provider())
            .ok_or("TLS13_AES_128_GCM_SHA256 initial QUIC suite missing")?;
        Ok(Self { inner, initial })
    }
}

impl crypto::ServerConfig for PureQuicServerConfig {
    fn initial_keys(
        &self,
        version: u32,
        dst_cid: &ConnectionId,
    ) -> Result<Keys, UnsupportedVersion> {
        let version = interpret_version(version)?;
        Ok(derive_initial_keys(
            version,
            *dst_cid,
            Side::Server,
            &self.initial,
        ))
    }

    fn retry_tag(&self, version: u32, orig_dst_cid: &ConnectionId, packet: &[u8]) -> [u8; 16] {
        let version = interpret_version(version).expect("validated version");
        let (nonce, key) = match version {
            Version::V1 => (RETRY_INTEGRITY_NONCE_V1, RETRY_INTEGRITY_KEY_V1),
            Version::V1Draft => (RETRY_INTEGRITY_NONCE_DRAFT, RETRY_INTEGRITY_KEY_DRAFT),
            _ => unreachable!(),
        };

        let mut pseudo_packet = Vec::with_capacity(packet.len() + orig_dst_cid.len() + 1);
        pseudo_packet.push(orig_dst_cid.len() as u8);
        pseudo_packet.extend_from_slice(orig_dst_cid);
        pseudo_packet.extend_from_slice(packet);

        let aead = Aes128Gcm::new_from_slice(&key).expect("AES-128 retry key");
        let tag = aead
            .encrypt_in_place_detached(GenericArray::from_slice(&nonce), &pseudo_packet, &mut [])
            .expect("retry tag");
        let mut out = [0u8; 16];
        out.copy_from_slice(tag.as_slice());
        out
    }

    fn start_session(
        self: Arc<Self>,
        version: u32,
        params: &TransportParameters,
    ) -> Box<dyn Session> {
        let version = interpret_version(version).expect("validated version");
        let conn = ServerConnection::new(self.inner.clone(), version, encode_params(params))
            .expect("valid TLS 1.3 QUIC server config");
        Box::new(PureTlsSession {
            version,
            got_handshake_data: false,
            next_secrets: None,
            inner: Connection::Server(conn),
            suite: self.initial,
        })
    }
}

fn initial_suite_from_provider(provider: &Arc<rustls::crypto::CryptoProvider>) -> Option<Suite> {
    provider
        .cipher_suites
        .iter()
        .find_map(|cs| match (cs.suite(), cs.tls13()) {
            (rustls::CipherSuite::TLS13_AES_128_GCM_SHA256, Some(suite)) => suite.quic_suite(),
            _ => None,
        })
}

fn encode_params(params: &TransportParameters) -> Vec<u8> {
    let mut bytes = Vec::new();
    params.write(&mut bytes);
    bytes
}

fn derive_initial_keys(version: Version, dst_cid: ConnectionId, side: Side, suite: &Suite) -> Keys {
    let keys = suite.keys(&dst_cid, to_rustls_side(side), version);
    Keys {
        header: KeyPair {
            local: Box::new(HeaderKeyWrap(keys.local.header)),
            remote: Box::new(HeaderKeyWrap(keys.remote.header)),
        },
        packet: KeyPair {
            local: Box::new(PacketKeyWrap(keys.local.packet)),
            remote: Box::new(PacketKeyWrap(keys.remote.packet)),
        },
    }
}

fn interpret_version(version: u32) -> Result<Version, UnsupportedVersion> {
    match version {
        0xff00_001d..=0xff00_0020 => Ok(Version::V1Draft),
        0x0000_0001 | 0xff00_0021..=0xff00_0022 => Ok(Version::V1),
        _ => Err(UnsupportedVersion),
    }
}

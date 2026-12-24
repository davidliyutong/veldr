//! Pure-Rust `rustls` TLS 1.3 + RFC 9001 QUIC `CryptoProvider` built directly
//! on audited RustCrypto and dalek crates with zero C or native-toolchain code.
//!
//! Supported primitives:
//! - TLS 1.3 cipher suites with full QUIC packet & header protection:
//!   - `TLS13_AES_128_GCM_SHA256` (mandatory for QUIC Initial packets)
//!   - `TLS13_CHACHA20_POLY1305_SHA256`
//!   - `TLS13_AES_256_GCM_SHA384`
//! - Key exchange: X25519 (`x25519-dalek`, contributory check enforced)
//! - Signatures: Ed25519 (`ed25519-dalek`, strict verification)
//! - Randomness: OS CSPRNG via `getrandom`

use std::fmt;
use std::sync::Arc;

use aes::cipher::generic_array::GenericArray;
use aes::cipher::BlockEncrypt;
use aes::{Aes128, Aes256};
use aes_gcm::{AeadInPlace, Aes128Gcm, Aes256Gcm, KeyInit};
use chacha20::cipher::{KeyIvInit, StreamCipher, StreamCipherSeekCore};
use chacha20::{ChaCha20, ChaChaCore};
use chacha20poly1305::ChaCha20Poly1305;
use ed25519_dalek::pkcs8::DecodePrivateKey;
use ed25519_dalek::{Signature, Signer as _, SigningKey as DalekSigningKey, VerifyingKey};
use hmac::Mac;
use rustls::crypto::cipher::{
    make_tls13_aad, AeadKey, InboundOpaqueMessage, InboundPlainMessage, Iv, MessageDecrypter,
    MessageEncrypter, Nonce, OutboundOpaqueMessage, OutboundPlainMessage, PrefixedPayload,
    Tls13AeadAlgorithm, UnsupportedOperationError, NONCE_LEN,
};
use rustls::crypto::hash::{self, HashAlgorithm};
use rustls::crypto::hmac as rustls_hmac;
use rustls::crypto::tls13::HkdfUsingHmac;
use rustls::crypto::{
    ActiveKeyExchange, CryptoProvider, GetRandomFailed, KeyProvider, SecureRandom, SharedSecret,
    SupportedKxGroup, WebPkiSupportedAlgorithms,
};
use rustls::quic::{self, HeaderProtectionKey, PacketKey};
use rustls::sign::{Signer, SigningKey};
use rustls::{
    CipherSuite, CipherSuiteCommon, ConnectionTrafficSecrets, ContentType, Error, NamedGroup,
    ProtocolVersion, SignatureAlgorithm, SignatureScheme, SupportedCipherSuite, Tls13CipherSuite,
};
use rustls_pki_types::{
    alg_id, AlgorithmIdentifier, InvalidSignature, PrivateKeyDer, SignatureVerificationAlgorithm,
    SubjectPublicKeyInfoDer,
};
use sha2::{Digest, Sha256, Sha384};
use zeroize::Zeroizing;

const AEAD_TAG_LEN: usize = 16;
const QUIC_HP_SAMPLE_LEN: usize = 16;

static VERIFY_ALL: &[&dyn SignatureVerificationAlgorithm] = &[&ED25519_VERIFY];
static VERIFY_MAPPING: &[(SignatureScheme, &[&dyn SignatureVerificationAlgorithm])] =
    &[(SignatureScheme::ED25519, VERIFY_ALL)];

/// Returns a pure-Rust TLS 1.3 + QUIC [`CryptoProvider`].
pub fn pure_crypto_provider() -> Arc<CryptoProvider> {
    Arc::new(CryptoProvider {
        cipher_suites: vec![
            SupportedCipherSuite::Tls13(&TLS13_AES_128_GCM_SHA256),
            SupportedCipherSuite::Tls13(&TLS13_CHACHA20_POLY1305_SHA256),
            SupportedCipherSuite::Tls13(&TLS13_AES_256_GCM_SHA384),
        ],
        kx_groups: vec![&X25519],
        signature_verification_algorithms: WebPkiSupportedAlgorithms {
            all: VERIFY_ALL,
            mapping: VERIFY_MAPPING,
        },
        secure_random: &OS_RANDOM,
        key_provider: &ED25519_KEY_PROVIDER,
    })
}

// ---------------------------------------------------------------------------
// SecureRandom
// ---------------------------------------------------------------------------

#[derive(Debug)]
struct OsRandom;

static OS_RANDOM: OsRandom = OsRandom;

impl SecureRandom for OsRandom {
    fn fill(&self, buf: &mut [u8]) -> Result<(), GetRandomFailed> {
        getrandom::getrandom(buf).map_err(|_| GetRandomFailed)
    }
}

// ---------------------------------------------------------------------------
// Hash (SHA-256, SHA-384)
// ---------------------------------------------------------------------------

struct Sha256Hash;
struct Sha384Hash;

static SHA256_HASH: Sha256Hash = Sha256Hash;
static SHA384_HASH: Sha384Hash = Sha384Hash;

impl hash::Hash for Sha256Hash {
    fn start(&self) -> Box<dyn hash::Context> {
        Box::new(Sha256Context(Sha256::new()))
    }

    fn hash(&self, data: &[u8]) -> hash::Output {
        hash::Output::new(&Sha256::digest(data))
    }

    fn output_len(&self) -> usize {
        32
    }

    fn algorithm(&self) -> HashAlgorithm {
        HashAlgorithm::SHA256
    }
}

struct Sha256Context(Sha256);

impl hash::Context for Sha256Context {
    fn fork_finish(&self) -> hash::Output {
        hash::Output::new(&self.0.clone().finalize())
    }

    fn fork(&self) -> Box<dyn hash::Context> {
        Box::new(Self(self.0.clone()))
    }

    fn finish(self: Box<Self>) -> hash::Output {
        hash::Output::new(&self.0.finalize())
    }

    fn update(&mut self, data: &[u8]) {
        self.0.update(data);
    }
}

impl hash::Hash for Sha384Hash {
    fn start(&self) -> Box<dyn hash::Context> {
        Box::new(Sha384Context(Sha384::new()))
    }

    fn hash(&self, data: &[u8]) -> hash::Output {
        hash::Output::new(&Sha384::digest(data))
    }

    fn output_len(&self) -> usize {
        48
    }

    fn algorithm(&self) -> HashAlgorithm {
        HashAlgorithm::SHA384
    }
}

struct Sha384Context(Sha384);

impl hash::Context for Sha384Context {
    fn fork_finish(&self) -> hash::Output {
        hash::Output::new(&self.0.clone().finalize())
    }

    fn fork(&self) -> Box<dyn hash::Context> {
        Box::new(Self(self.0.clone()))
    }

    fn finish(self: Box<Self>) -> hash::Output {
        hash::Output::new(&self.0.finalize())
    }

    fn update(&mut self, data: &[u8]) {
        self.0.update(data);
    }
}

// ---------------------------------------------------------------------------
// HMAC (HMAC-SHA256, HMAC-SHA384)
// ---------------------------------------------------------------------------

struct HmacSha256;
struct HmacSha384;

static HMAC_SHA256: HmacSha256 = HmacSha256;
static HMAC_SHA384: HmacSha384 = HmacSha384;

struct HmacSha256Key(Zeroizing<Vec<u8>>);
struct HmacSha384Key(Zeroizing<Vec<u8>>);

impl rustls_hmac::Hmac for HmacSha256 {
    fn with_key(&self, key: &[u8]) -> Box<dyn rustls_hmac::Key> {
        Box::new(HmacSha256Key(Zeroizing::new(key.to_vec())))
    }

    fn hash_output_len(&self) -> usize {
        32
    }
}

impl rustls_hmac::Key for HmacSha256Key {
    fn sign_concat(&self, first: &[u8], middle: &[&[u8]], last: &[u8]) -> rustls_hmac::Tag {
        let mut mac =
            <hmac::Hmac<Sha256> as Mac>::new_from_slice(&self.0).expect("HMAC accepts any key");
        mac.update(first);
        for slice in middle {
            mac.update(slice);
        }
        mac.update(last);
        rustls_hmac::Tag::new(&mac.finalize().into_bytes())
    }

    fn tag_len(&self) -> usize {
        32
    }
}

impl rustls_hmac::Hmac for HmacSha384 {
    fn with_key(&self, key: &[u8]) -> Box<dyn rustls_hmac::Key> {
        Box::new(HmacSha384Key(Zeroizing::new(key.to_vec())))
    }

    fn hash_output_len(&self) -> usize {
        48
    }
}

impl rustls_hmac::Key for HmacSha384Key {
    fn sign_concat(&self, first: &[u8], middle: &[&[u8]], last: &[u8]) -> rustls_hmac::Tag {
        let mut mac =
            <hmac::Hmac<Sha384> as Mac>::new_from_slice(&self.0).expect("HMAC accepts any key");
        mac.update(first);
        for slice in middle {
            mac.update(slice);
        }
        mac.update(last);
        rustls_hmac::Tag::new(&mac.finalize().into_bytes())
    }

    fn tag_len(&self) -> usize {
        48
    }
}

// ---------------------------------------------------------------------------
// TLS 1.3 Cipher Suites + QUIC Packet & Header Protection (RFC 9001)
// ---------------------------------------------------------------------------

static TLS13_AES_128_GCM_SHA256: Tls13CipherSuite = Tls13CipherSuite {
    common: CipherSuiteCommon {
        suite: CipherSuite::TLS13_AES_128_GCM_SHA256,
        hash_provider: &SHA256_HASH,
        confidentiality_limit: 1 << 24,
    },
    hkdf_provider: &HkdfUsingHmac(&HMAC_SHA256),
    aead_alg: &AES_128_GCM_ALG,
    quic: Some(&QUIC_AES_128_GCM),
};

static TLS13_CHACHA20_POLY1305_SHA256: Tls13CipherSuite = Tls13CipherSuite {
    common: CipherSuiteCommon {
        suite: CipherSuite::TLS13_CHACHA20_POLY1305_SHA256,
        hash_provider: &SHA256_HASH,
        confidentiality_limit: u64::MAX,
    },
    hkdf_provider: &HkdfUsingHmac(&HMAC_SHA256),
    aead_alg: &CHACHA20_POLY1305_ALG,
    quic: Some(&QUIC_CHACHA20_POLY1305),
};

static TLS13_AES_256_GCM_SHA384: Tls13CipherSuite = Tls13CipherSuite {
    common: CipherSuiteCommon {
        suite: CipherSuite::TLS13_AES_256_GCM_SHA384,
        hash_provider: &SHA384_HASH,
        confidentiality_limit: 1 << 24,
    },
    hkdf_provider: &HkdfUsingHmac(&HMAC_SHA384),
    aead_alg: &AES_256_GCM_ALG,
    quic: Some(&QUIC_AES_256_GCM),
};

struct Aes128GcmAlg;
struct Aes256GcmAlg;
struct ChaCha20Poly1305Alg;

static AES_128_GCM_ALG: Aes128GcmAlg = Aes128GcmAlg;
static AES_256_GCM_ALG: Aes256GcmAlg = Aes256GcmAlg;
static CHACHA20_POLY1305_ALG: ChaCha20Poly1305Alg = ChaCha20Poly1305Alg;

struct Tls13Cipher<A> {
    aead: A,
    iv: Iv,
}

impl<A: AeadInPlace + Send + Sync + 'static> MessageEncrypter for Tls13Cipher<A> {
    fn encrypt(
        &mut self,
        msg: OutboundPlainMessage<'_>,
        seq: u64,
    ) -> Result<OutboundOpaqueMessage, Error> {
        let total_len = self.encrypted_payload_len(msg.payload.len());
        let mut payload = PrefixedPayload::with_capacity(total_len);
        payload.extend_from_chunks(&msg.payload);
        payload.extend_from_slice(&[msg.typ.into()]);

        let nonce = Nonce::new(&self.iv, seq);
        let aad = make_tls13_aad(total_len);
        let tag = self
            .aead
            .encrypt_in_place_detached(GenericArray::from_slice(&nonce.0), &aad, payload.as_mut())
            .map_err(|_| Error::EncryptError)?;
        payload.extend_from_slice(tag.as_slice());

        Ok(OutboundOpaqueMessage::new(
            ContentType::ApplicationData,
            ProtocolVersion::TLSv1_2,
            payload,
        ))
    }

    fn encrypted_payload_len(&self, payload_len: usize) -> usize {
        payload_len + 1 + AEAD_TAG_LEN
    }
}

impl<A: AeadInPlace + Send + Sync + 'static> MessageDecrypter for Tls13Cipher<A> {
    fn decrypt<'a>(
        &mut self,
        mut msg: InboundOpaqueMessage<'a>,
        seq: u64,
    ) -> Result<InboundPlainMessage<'a>, Error> {
        let payload = &mut msg.payload;
        if payload.len() < AEAD_TAG_LEN {
            return Err(Error::DecryptError);
        }
        let aad = make_tls13_aad(payload.len());
        let nonce = Nonce::new(&self.iv, seq);
        let msg_len = payload.len() - AEAD_TAG_LEN;
        let (ct, tag) = payload.split_at_mut(msg_len);
        self.aead
            .decrypt_in_place_detached(
                GenericArray::from_slice(&nonce.0),
                &aad,
                ct,
                GenericArray::from_slice(tag),
            )
            .map_err(|_| Error::DecryptError)?;
        payload.truncate(msg_len);
        msg.into_tls13_unpadded_message()
    }
}

impl Tls13AeadAlgorithm for Aes128GcmAlg {
    fn encrypter(&self, key: AeadKey, iv: Iv) -> Box<dyn MessageEncrypter> {
        let aead = Aes128Gcm::new_from_slice(key.as_ref()).expect("AES-128 key length");
        Box::new(Tls13Cipher { aead, iv })
    }

    fn decrypter(&self, key: AeadKey, iv: Iv) -> Box<dyn MessageDecrypter> {
        let aead = Aes128Gcm::new_from_slice(key.as_ref()).expect("AES-128 key length");
        Box::new(Tls13Cipher { aead, iv })
    }

    fn key_len(&self) -> usize {
        16
    }

    fn extract_keys(
        &self,
        key: AeadKey,
        iv: Iv,
    ) -> Result<ConnectionTrafficSecrets, UnsupportedOperationError> {
        Ok(ConnectionTrafficSecrets::Aes128Gcm { key, iv })
    }
}

impl Tls13AeadAlgorithm for Aes256GcmAlg {
    fn encrypter(&self, key: AeadKey, iv: Iv) -> Box<dyn MessageEncrypter> {
        let aead = Aes256Gcm::new_from_slice(key.as_ref()).expect("AES-256 key length");
        Box::new(Tls13Cipher { aead, iv })
    }

    fn decrypter(&self, key: AeadKey, iv: Iv) -> Box<dyn MessageDecrypter> {
        let aead = Aes256Gcm::new_from_slice(key.as_ref()).expect("AES-256 key length");
        Box::new(Tls13Cipher { aead, iv })
    }

    fn key_len(&self) -> usize {
        32
    }

    fn extract_keys(
        &self,
        key: AeadKey,
        iv: Iv,
    ) -> Result<ConnectionTrafficSecrets, UnsupportedOperationError> {
        Ok(ConnectionTrafficSecrets::Aes256Gcm { key, iv })
    }
}

impl Tls13AeadAlgorithm for ChaCha20Poly1305Alg {
    fn encrypter(&self, key: AeadKey, iv: Iv) -> Box<dyn MessageEncrypter> {
        let aead = ChaCha20Poly1305::new_from_slice(key.as_ref()).expect("ChaCha20 key length");
        Box::new(Tls13Cipher { aead, iv })
    }

    fn decrypter(&self, key: AeadKey, iv: Iv) -> Box<dyn MessageDecrypter> {
        let aead = ChaCha20Poly1305::new_from_slice(key.as_ref()).expect("ChaCha20 key length");
        Box::new(Tls13Cipher { aead, iv })
    }

    fn key_len(&self) -> usize {
        32
    }

    fn extract_keys(
        &self,
        key: AeadKey,
        iv: Iv,
    ) -> Result<ConnectionTrafficSecrets, UnsupportedOperationError> {
        Ok(ConnectionTrafficSecrets::Chacha20Poly1305 { key, iv })
    }
}

// --- QUIC RFC 9001 PacketKey & HeaderProtectionKey ---

struct QuicAes128Gcm;
struct QuicAes256Gcm;
struct QuicChaCha20Poly1305;

static QUIC_AES_128_GCM: QuicAes128Gcm = QuicAes128Gcm;
static QUIC_AES_256_GCM: QuicAes256Gcm = QuicAes256Gcm;
static QUIC_CHACHA20_POLY1305: QuicChaCha20Poly1305 = QuicChaCha20Poly1305;

struct QuicPacketKey<A> {
    aead: A,
    iv: Iv,
    confidentiality_limit: u64,
    integrity_limit: u64,
}

impl<A: AeadInPlace + Send + Sync> PacketKey for QuicPacketKey<A> {
    fn encrypt_in_place(
        &self,
        packet_number: u64,
        header: &[u8],
        payload: &mut [u8],
    ) -> Result<quic::Tag, Error> {
        let nonce = Nonce::new(&self.iv, packet_number);
        let tag = self
            .aead
            .encrypt_in_place_detached(GenericArray::from_slice(&nonce.0), header, payload)
            .map_err(|_| Error::EncryptError)?;
        Ok(quic::Tag::from(tag.as_slice()))
    }

    fn decrypt_in_place<'a>(
        &self,
        packet_number: u64,
        header: &[u8],
        payload: &'a mut [u8],
    ) -> Result<&'a [u8], Error> {
        if payload.len() < AEAD_TAG_LEN {
            return Err(Error::DecryptError);
        }
        let nonce = Nonce::new(&self.iv, packet_number);
        let msg_len = payload.len() - AEAD_TAG_LEN;
        let (ct, tag) = payload.split_at_mut(msg_len);
        self.aead
            .decrypt_in_place_detached(
                GenericArray::from_slice(&nonce.0),
                header,
                ct,
                GenericArray::from_slice(tag),
            )
            .map_err(|_| Error::DecryptError)?;
        Ok(&payload[..msg_len])
    }

    fn tag_len(&self) -> usize {
        AEAD_TAG_LEN
    }

    fn confidentiality_limit(&self) -> u64 {
        self.confidentiality_limit
    }

    fn integrity_limit(&self) -> u64 {
        self.integrity_limit
    }
}

enum HpCipher {
    Aes128(Box<Aes128>),
    Aes256(Box<Aes256>),
    ChaCha20(Zeroizing<[u8; 32]>),
}

struct QuicHpKey(HpCipher);

impl QuicHpKey {
    fn mask(&self, sample: &[u8]) -> Result<[u8; 5], Error> {
        if sample.len() != QUIC_HP_SAMPLE_LEN {
            return Err(Error::General(
                "invalid QUIC header protection sample length".into(),
            ));
        }
        match &self.0 {
            HpCipher::Aes128(cipher) => {
                let mut block = GenericArray::clone_from_slice(sample);
                cipher.encrypt_block(&mut block);
                let mut mask = [0u8; 5];
                mask.copy_from_slice(&block[..5]);
                Ok(mask)
            }
            HpCipher::Aes256(cipher) => {
                let mut block = GenericArray::clone_from_slice(sample);
                cipher.encrypt_block(&mut block);
                let mut mask = [0u8; 5];
                mask.copy_from_slice(&block[..5]);
                Ok(mask)
            }
            HpCipher::ChaCha20(key) => {
                // RFC 9001 §5.4.4: counter = sample[0..4] (LE u32), nonce = sample[4..16].
                let counter = u32::from_le_bytes([sample[0], sample[1], sample[2], sample[3]]);
                let mut core = ChaChaCore::new(
                    GenericArray::from_slice(key.as_ref()),
                    GenericArray::from_slice(&sample[4..16]),
                );
                core.set_block_pos(counter);
                let mut stream = ChaCha20::from_core(core);
                let mut mask = [0u8; 5];
                stream.apply_keystream(&mut mask);
                Ok(mask)
            }
        }
    }
}

impl HeaderProtectionKey for QuicHpKey {
    fn encrypt_in_place(
        &self,
        sample: &[u8],
        first: &mut u8,
        packet_number: &mut [u8],
    ) -> Result<(), Error> {
        let pn_len = usize::from(*first & 0x03) + 1;
        if pn_len > packet_number.len() || packet_number.len() > 4 {
            return Err(Error::General(
                "invalid QUIC packet number slice length".into(),
            ));
        }
        let mask = self.mask(sample)?;
        let first_mask = if (*first & 0x80) != 0 {
            mask[0] & 0x0f
        } else {
            mask[0] & 0x1f
        };
        *first ^= first_mask;
        for (dst, m) in packet_number[..pn_len].iter_mut().zip(&mask[1..1 + pn_len]) {
            *dst ^= *m;
        }
        Ok(())
    }

    fn decrypt_in_place(
        &self,
        sample: &[u8],
        first: &mut u8,
        packet_number: &mut [u8],
    ) -> Result<(), Error> {
        if packet_number.is_empty() || packet_number.len() > 4 {
            return Err(Error::General(
                "invalid QUIC packet number slice length".into(),
            ));
        }
        let mask = self.mask(sample)?;
        let first_mask = if (*first & 0x80) != 0 {
            mask[0] & 0x0f
        } else {
            mask[0] & 0x1f
        };
        *first ^= first_mask;
        let pn_len = usize::from(*first & 0x03) + 1;
        if pn_len > packet_number.len() {
            return Err(Error::General(
                "QUIC packet number shorter than decoded pn_len".into(),
            ));
        }
        for (dst, m) in packet_number[..pn_len].iter_mut().zip(&mask[1..1 + pn_len]) {
            *dst ^= *m;
        }
        Ok(())
    }

    fn sample_len(&self) -> usize {
        QUIC_HP_SAMPLE_LEN
    }
}

impl quic::Algorithm for QuicAes128Gcm {
    fn packet_key(&self, key: AeadKey, iv: Iv) -> Box<dyn PacketKey> {
        let aead = Aes128Gcm::new_from_slice(key.as_ref()).expect("AES-128 key length");
        Box::new(QuicPacketKey {
            aead,
            iv,
            // RFC 9001 §6.6 limits for AES-GCM.
            confidentiality_limit: 1 << 23,
            integrity_limit: 1 << 52,
        })
    }

    fn header_protection_key(&self, key: AeadKey) -> Box<dyn HeaderProtectionKey> {
        let cipher = Aes128::new_from_slice(key.as_ref()).expect("AES-128 key length");
        Box::new(QuicHpKey(HpCipher::Aes128(Box::new(cipher))))
    }

    fn aead_key_len(&self) -> usize {
        16
    }
}

impl quic::Algorithm for QuicAes256Gcm {
    fn packet_key(&self, key: AeadKey, iv: Iv) -> Box<dyn PacketKey> {
        let aead = Aes256Gcm::new_from_slice(key.as_ref()).expect("AES-256 key length");
        Box::new(QuicPacketKey {
            aead,
            iv,
            confidentiality_limit: 1 << 23,
            integrity_limit: 1 << 52,
        })
    }

    fn header_protection_key(&self, key: AeadKey) -> Box<dyn HeaderProtectionKey> {
        let cipher = Aes256::new_from_slice(key.as_ref()).expect("AES-256 key length");
        Box::new(QuicHpKey(HpCipher::Aes256(Box::new(cipher))))
    }

    fn aead_key_len(&self) -> usize {
        32
    }
}

impl quic::Algorithm for QuicChaCha20Poly1305 {
    fn packet_key(&self, key: AeadKey, iv: Iv) -> Box<dyn PacketKey> {
        let aead = ChaCha20Poly1305::new_from_slice(key.as_ref()).expect("ChaCha20 key length");
        Box::new(QuicPacketKey {
            aead,
            iv,
            // RFC 9001 §6.6 limits for ChaCha20-Poly1305.
            confidentiality_limit: u64::MAX,
            integrity_limit: 1 << 36,
        })
    }

    fn header_protection_key(&self, key: AeadKey) -> Box<dyn HeaderProtectionKey> {
        let mut raw = Zeroizing::new([0u8; 32]);
        raw.copy_from_slice(key.as_ref());
        Box::new(QuicHpKey(HpCipher::ChaCha20(raw)))
    }

    fn aead_key_len(&self) -> usize {
        32
    }
}

// ---------------------------------------------------------------------------
// X25519 Key Exchange
// ---------------------------------------------------------------------------

#[derive(Debug)]
struct X25519KxGroup;

static X25519: X25519KxGroup = X25519KxGroup;

struct X25519ActiveKx {
    secret: x25519_dalek::StaticSecret,
    public: [u8; 32],
}

impl SupportedKxGroup for X25519KxGroup {
    fn start(&self) -> Result<Box<dyn ActiveKeyExchange>, Error> {
        let mut seed = Zeroizing::new([0u8; 32]);
        getrandom::getrandom(seed.as_mut()).map_err(|_| Error::FailedToGetRandomBytes)?;
        let secret = x25519_dalek::StaticSecret::from(*seed);
        let public = x25519_dalek::PublicKey::from(&secret).to_bytes();
        Ok(Box::new(X25519ActiveKx { secret, public }))
    }

    fn name(&self) -> NamedGroup {
        NamedGroup::X25519
    }
}

impl ActiveKeyExchange for X25519ActiveKx {
    fn complete(self: Box<Self>, peer_pub_key: &[u8]) -> Result<SharedSecret, Error> {
        let peer_bytes: [u8; 32] = peer_pub_key
            .try_into()
            .map_err(|_| Error::from(rustls::PeerMisbehaved::InvalidKeyShare))?;
        let peer = x25519_dalek::PublicKey::from(peer_bytes);
        let shared = self.secret.diffie_hellman(&peer);
        if !shared.was_contributory() {
            return Err(Error::from(rustls::PeerMisbehaved::InvalidKeyShare));
        }
        Ok(SharedSecret::from(shared.as_bytes().as_slice()))
    }

    fn pub_key(&self) -> &[u8] {
        &self.public
    }

    fn group(&self) -> NamedGroup {
        NamedGroup::X25519
    }
}

// ---------------------------------------------------------------------------
// Ed25519 KeyProvider, SigningKey, Signer, and SignatureVerificationAlgorithm
// ---------------------------------------------------------------------------

#[derive(Debug)]
struct Ed25519KeyProvider;

static ED25519_KEY_PROVIDER: Ed25519KeyProvider = Ed25519KeyProvider;

impl KeyProvider for Ed25519KeyProvider {
    fn load_private_key(
        &self,
        key_der: PrivateKeyDer<'static>,
    ) -> Result<Arc<dyn SigningKey>, Error> {
        let pkcs8 = match key_der {
            PrivateKeyDer::Pkcs8(der) => der,
            _ => {
                return Err(Error::General(
                    "only PKCS#8 Ed25519 private keys are supported".into(),
                ));
            }
        };
        let key = DalekSigningKey::from_pkcs8_der(pkcs8.secret_pkcs8_der())
            .map_err(|e| Error::General(format!("invalid Ed25519 PKCS#8 key: {e}")))?;
        Ok(Arc::new(Ed25519TlsKey { key: Arc::new(key) }))
    }
}

struct Ed25519TlsKey {
    key: Arc<DalekSigningKey>,
}

impl fmt::Debug for Ed25519TlsKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Ed25519TlsKey").finish_non_exhaustive()
    }
}

impl SigningKey for Ed25519TlsKey {
    fn choose_scheme(&self, offered: &[SignatureScheme]) -> Option<Box<dyn Signer>> {
        if offered.contains(&SignatureScheme::ED25519) {
            Some(Box::new(Ed25519TlsSigner {
                key: self.key.clone(),
            }))
        } else {
            None
        }
    }

    fn public_key(&self) -> Option<SubjectPublicKeyInfoDer<'_>> {
        use ed25519_dalek::pkcs8::EncodePublicKey;
        self.key
            .verifying_key()
            .to_public_key_der()
            .ok()
            .map(|doc| SubjectPublicKeyInfoDer::from(doc.into_vec()))
    }

    fn algorithm(&self) -> SignatureAlgorithm {
        SignatureAlgorithm::ED25519
    }
}

struct Ed25519TlsSigner {
    key: Arc<DalekSigningKey>,
}

impl fmt::Debug for Ed25519TlsSigner {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Ed25519TlsSigner").finish_non_exhaustive()
    }
}

impl Signer for Ed25519TlsSigner {
    fn sign(&self, message: &[u8]) -> Result<Vec<u8>, Error> {
        Ok(self.key.sign(message).to_bytes().to_vec())
    }

    fn scheme(&self) -> SignatureScheme {
        SignatureScheme::ED25519
    }
}

#[derive(Debug)]
struct Ed25519VerifyAlg;

static ED25519_VERIFY: Ed25519VerifyAlg = Ed25519VerifyAlg;

impl SignatureVerificationAlgorithm for Ed25519VerifyAlg {
    fn verify_signature(
        &self,
        public_key: &[u8],
        message: &[u8],
        signature: &[u8],
    ) -> Result<(), InvalidSignature> {
        let pk_bytes: [u8; 32] = public_key.try_into().map_err(|_| InvalidSignature)?;
        let verifying_key = VerifyingKey::from_bytes(&pk_bytes).map_err(|_| InvalidSignature)?;
        let sig_bytes: [u8; 64] = signature.try_into().map_err(|_| InvalidSignature)?;
        let sig = Signature::from_bytes(&sig_bytes);
        verifying_key
            .verify_strict(message, &sig)
            .map_err(|_| InvalidSignature)
    }

    fn public_key_alg_id(&self) -> AlgorithmIdentifier {
        alg_id::ED25519
    }

    fn signature_alg_id(&self) -> AlgorithmIdentifier {
        alg_id::ED25519
    }
}

// Keep NONCE_LEN referenced so rustls's compile-time length invariant is checked.
const _: () = assert!(NONCE_LEN == 12);

#[cfg(test)]
mod tests {
    use super::*;
    use rustls::quic::Algorithm as _;

    #[test]
    fn rfc9001_appendix_a5_chacha20_header_protection_vector() {
        // RFC 9001 Appendix A.5: ChaCha20-Poly1305 Short Header Packet
        let hp_key_bytes =
            hex::decode("25a282b9e82f06f21f488917a4fc8f1b73573685608597d0efcb076b0ab7a7a4")
                .unwrap();
        let sample = hex::decode("5e5cd55c41f69080575d7999c25a5bfb").unwrap();

        let hp = QUIC_CHACHA20_POLY1305.header_protection_key(AeadKey::from(
            <[u8; 32]>::try_from(hp_key_bytes.as_slice()).unwrap(),
        ));

        let mut first = 0x42u8; // short header, 3-byte packet number (low bits = 0b10 -> pn_len = 3)
        let mut pn = [0x00u8, 0x00, 0x00, 0xff]; // last byte is payload sentinel, must not be touched!
        hp.encrypt_in_place(&sample, &mut first, &mut pn).unwrap();
        // RFC 9001 A.5 mask = aefefe7d03 -> first ^= 0xae & 0x1f = 0x0e => 0x4c; pn[0..3] = fe fe 7d
        assert_eq!(first, 0x4c);
        assert_eq!(&pn[..3], &[0xfe, 0xfe, 0x7d]);
        assert_eq!(pn[3], 0xff); // untouched!

        hp.decrypt_in_place(&sample, &mut first, &mut pn).unwrap();
        assert_eq!(first, 0x42);
        assert_eq!(pn, [0x00, 0x00, 0x00, 0xff]);
    }

    #[test]
    fn rfc9001_appendix_a2_aes128_initial_header_protection_vector() {
        // RFC 9001 Appendix A.2: Client Initial
        let hp_key_bytes = hex::decode("9f50449e04a0e810283a1e9933adedd2").unwrap();
        let sample = hex::decode("d1b1c98dd7689fb8ec11d242b123dc9b").unwrap();

        let hp = QuicHpKey(HpCipher::Aes128(Box::new(
            Aes128::new_from_slice(&hp_key_bytes).unwrap(),
        )));

        // Unprotected header byte 0xc3 (pn_len = 4), pn = [0x00, 0x00, 0x00, 0x02]
        let mut first = 0xc3u8;
        let mut pn = [0x00u8, 0x00, 0x00, 0x02];
        hp.encrypt_in_place(&sample, &mut first, &mut pn).unwrap();
        // RFC 9001 A.2 mask = 437b9aec36 -> first = c3 ^ (43 & 0f) = c0; pn = 7b 9a ec 34
        assert_eq!(first, 0xc0);
        assert_eq!(pn, [0x7b, 0x9a, 0xec, 0x34]);

        hp.decrypt_in_place(&sample, &mut first, &mut pn).unwrap();
        assert_eq!(first, 0xc3);
        assert_eq!(pn, [0x00, 0x00, 0x00, 0x02]);
    }
}

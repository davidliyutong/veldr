//! `Noise_IK_25519_ChaChaPoly_BLAKE2s` (Revision 34) handshake state machine,
//! 6-way per-lane `CipherState` derivation, and encrypted wire frame framing.

use bytes::{BufMut, Bytes, BytesMut};
use zeroize::{Zeroize, ZeroizeOnDrop};

use crate::crypto::{
    blake2s_256, chacha20_poly1305_decrypt, chacha20_poly1305_encrypt, hmac_blake2s, noise_hkdf2,
    x25519_dh, X25519KeyPair, AEAD_KEY_LEN, AEAD_NONCE_LEN, AEAD_TAG_LEN, DH_LEN, HASH_LEN,
};
use crate::error::CryptoError;
use crate::frame::{ENCRYPTED_OVERHEAD, MAX_WIRE_FRAME};
use crate::transport::LaneClass;

pub const NOISE_PROTOCOL_NAME: &str = "Noise_IK_25519_ChaChaPoly_BLAKE2s";

/// Maximum Noise message length in bytes (Noise spec §3).
pub const MAX_NOISE_MESSAGE: usize = 65_535;

/// Nonce value `2^64 - 1` is reserved for `rekey()` and may never encrypt data.
pub const MAX_NONCE: u64 = u64::MAX;

const LANE_LABEL_I2R: [&[u8]; 3] = [
    b"hublink lane v1 i2r control",
    b"hublink lane v1 i2r events",
    b"hublink lane v1 i2r bulk",
];

const LANE_LABEL_R2I: [&[u8]; 3] = [
    b"hublink lane v1 r2i control",
    b"hublink lane v1 r2i events",
    b"hublink lane v1 r2i bulk",
];

/// Role of an endpoint in a Noise IK handshake and L1 multiplexer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Role {
    Initiator,
    Responder,
}

#[inline]
fn encode_noise_nonce(n: u64) -> [u8; AEAD_NONCE_LEN] {
    // Noise §4.2 ChaChaPoly nonce: 4 zero bytes || u64le(n).
    let mut nonce = [0u8; AEAD_NONCE_LEN];
    nonce[4..12].copy_from_slice(&n.to_le_bytes());
    nonce
}

/// Noise `CipherState` (Revision 34 §5.1). Zeroizes its key on drop.
#[derive(ZeroizeOnDrop)]
pub struct CipherState {
    key: Option<[u8; AEAD_KEY_LEN]>,
    #[zeroize(skip)]
    n: u64,
}

impl CipherState {
    pub fn empty() -> Self {
        Self { key: None, n: 0 }
    }

    pub fn new(key: [u8; AEAD_KEY_LEN]) -> Self {
        Self {
            key: Some(key),
            n: 0,
        }
    }

    pub fn initialize_key(&mut self, key: Option<[u8; AEAD_KEY_LEN]>) {
        if let Some(ref mut k) = self.key {
            k.zeroize();
        }
        self.key = key;
        self.n = 0;
    }

    #[inline]
    pub fn has_key(&self) -> bool {
        self.key.is_some()
    }

    #[inline]
    pub fn nonce(&self) -> u64 {
        self.n
    }

    pub fn set_nonce(&mut self, nonce: u64) {
        self.n = nonce;
    }

    pub fn encrypt_with_ad(&mut self, ad: &[u8], plaintext: &[u8]) -> Result<Vec<u8>, CryptoError> {
        let Some(ref key) = self.key else {
            return Ok(plaintext.to_vec());
        };
        if self.n == MAX_NONCE {
            return Err(CryptoError::NonceExhausted);
        }
        let ct = chacha20_poly1305_encrypt(key, &encode_noise_nonce(self.n), ad, plaintext)?;
        self.n += 1;
        Ok(ct)
    }

    pub fn decrypt_with_ad(
        &mut self,
        ad: &[u8],
        ciphertext: &[u8],
    ) -> Result<Vec<u8>, CryptoError> {
        let Some(ref key) = self.key else {
            return Ok(ciphertext.to_vec());
        };
        if self.n == MAX_NONCE {
            return Err(CryptoError::NonceExhausted);
        }
        let pt = chacha20_poly1305_decrypt(key, &encode_noise_nonce(self.n), ad, ciphertext)?;
        // Increment nonce only after authentication succeeds (Noise §5.1).
        self.n += 1;
        Ok(pt)
    }

    pub fn rekey(&mut self) -> Result<(), CryptoError> {
        let Some(ref mut key) = self.key else {
            return Err(CryptoError::InvalidState(
                "cannot rekey CipherState without key",
            ));
        };
        let zeros = [0u8; 32];
        let mut next = chacha20_poly1305_encrypt(key, &encode_noise_nonce(MAX_NONCE), &[], &zeros)?;
        key.copy_from_slice(&next[..AEAD_KEY_LEN]);
        next.zeroize();
        Ok(())
    }
}

/// Noise `SymmetricState` (Revision 34 §5.2). Zeroizes chaining key & hash on drop.
#[derive(ZeroizeOnDrop)]
pub struct SymmetricState {
    cipher: CipherState,
    ck: [u8; HASH_LEN],
    h: [u8; HASH_LEN],
}

impl SymmetricState {
    pub fn new(protocol_name: &str) -> Self {
        let name_bytes = protocol_name.as_bytes();
        let h = if name_bytes.len() <= HASH_LEN {
            let mut buf = [0u8; HASH_LEN];
            buf[..name_bytes.len()].copy_from_slice(name_bytes);
            buf
        } else {
            blake2s_256(&[name_bytes])
        };
        Self {
            cipher: CipherState::empty(),
            ck: h,
            h,
        }
    }

    pub fn mix_key(&mut self, ikm: &[u8]) {
        let (next_ck, mut temp_k) = noise_hkdf2(&self.ck, ikm);
        self.ck.zeroize();
        self.ck = next_ck;
        self.cipher.initialize_key(Some(temp_k));
        temp_k.zeroize();
    }

    pub fn mix_hash(&mut self, data: &[u8]) {
        let next = blake2s_256(&[&self.h, data]);
        self.h.zeroize();
        self.h = next;
    }

    pub fn encrypt_and_hash(&mut self, plaintext: &[u8]) -> Result<Vec<u8>, CryptoError> {
        let ct = self.cipher.encrypt_with_ad(&self.h, plaintext)?;
        self.mix_hash(&ct);
        Ok(ct)
    }

    pub fn decrypt_and_hash(&mut self, ciphertext: &[u8]) -> Result<Vec<u8>, CryptoError> {
        let pt = self.cipher.decrypt_with_ad(&self.h, ciphertext)?;
        self.mix_hash(ciphertext);
        Ok(pt)
    }

    pub fn handshake_hash(&self) -> [u8; HASH_LEN] {
        self.h
    }

    pub fn split(mut self) -> NoiseSplit {
        let (k1, k2) = noise_hkdf2(&self.ck, &[]);
        let handshake_hash = self.h;
        self.ck.zeroize();
        self.cipher.initialize_key(None);
        NoiseSplit {
            k_i2r: k1,
            k_r2i: k2,
            c_i2r: CipherState::new(k1),
            c_r2i: CipherState::new(k2),
            handshake_hash,
        }
    }
}

/// Output of `SymmetricState::split()`.
#[derive(ZeroizeOnDrop)]
pub struct NoiseSplit {
    pub k_i2r: [u8; AEAD_KEY_LEN],
    pub k_r2i: [u8; AEAD_KEY_LEN],
    pub c_i2r: CipherState,
    pub c_r2i: CipherState,
    #[zeroize(skip)]
    pub handshake_hash: [u8; HASH_LEN],
}

/// Result of a completed Noise IK handshake.
#[derive(ZeroizeOnDrop)]
pub struct NoiseHandshakeResult {
    pub k_i2r: [u8; AEAD_KEY_LEN],
    pub k_r2i: [u8; AEAD_KEY_LEN],
    pub c_i2r: CipherState,
    pub c_r2i: CipherState,
    #[zeroize(skip)]
    pub handshake_hash: [u8; HASH_LEN],
    #[zeroize(skip)]
    pub remote_static_pub_key: [u8; DH_LEN],
}

impl NoiseHandshakeResult {
    /// Derives the 6 independent per-lane CipherStates for hublink transport encryption.
    pub fn derive_per_lane_ciphers(&self, role: Role) -> PerLaneCiphers {
        derive_per_lane_ciphers(&self.k_i2r, &self.k_r2i, role)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum InitiatorStep {
    Init,
    Sent1,
    Done,
}

/// Initiator side of `Noise_IK_25519_ChaChaPoly_BLAKE2s`.
///
/// Pattern IK:
/// ```text
/// <- s
/// ...
/// -> e, es, s, ss
/// <- e, ee, se
/// ```
pub struct NoiseIKInitiator {
    ss: SymmetricState,
    s: X25519KeyPair,
    rs: [u8; DH_LEN],
    fixed_e: Option<X25519KeyPair>,
    e: Option<X25519KeyPair>,
    step: InitiatorStep,
}

impl NoiseIKInitiator {
    pub fn new(
        static_key_pair: X25519KeyPair,
        remote_static_pub_key: [u8; DH_LEN],
        prologue: &[u8],
    ) -> Self {
        Self::with_ephemeral(static_key_pair, remote_static_pub_key, prologue, None)
    }

    /// Creates an initiator with an optional deterministic ephemeral key pair
    /// (for golden-vector testing only).
    pub fn with_ephemeral(
        static_key_pair: X25519KeyPair,
        remote_static_pub_key: [u8; DH_LEN],
        prologue: &[u8],
        ephemeral_key_pair: Option<X25519KeyPair>,
    ) -> Self {
        let mut ss = SymmetricState::new(NOISE_PROTOCOL_NAME);
        ss.mix_hash(prologue);
        // Pre-message `<- s`
        ss.mix_hash(&remote_static_pub_key);
        Self {
            ss,
            s: static_key_pair,
            rs: remote_static_pub_key,
            fixed_e: ephemeral_key_pair,
            e: None,
            step: InitiatorStep::Init,
        }
    }

    /// Produces Noise message 1 (`-> e, es, s, ss` + encrypted payload).
    pub fn write_message_1(&mut self, payload: &[u8]) -> Result<Vec<u8>, CryptoError> {
        if self.step != InitiatorStep::Init {
            return Err(CryptoError::InvalidState("write_message_1 already called"));
        }
        let e = self.fixed_e.take().unwrap_or_else(X25519KeyPair::generate);
        self.ss.mix_hash(&e.public_key);

        let mut es = x25519_dh(&e.private_key, &self.rs)?;
        self.ss.mix_key(&es);
        es.zeroize();

        let encrypted_s = self.ss.encrypt_and_hash(&self.s.public_key)?;

        let mut ss_shared = x25519_dh(&self.s.private_key, &self.rs)?;
        self.ss.mix_key(&ss_shared);
        ss_shared.zeroize();

        let encrypted_payload = self.ss.encrypt_and_hash(payload)?;
        let total_len = DH_LEN + encrypted_s.len() + encrypted_payload.len();
        if total_len > MAX_NOISE_MESSAGE {
            return Err(CryptoError::MessageTooLarge {
                len: total_len,
                max: MAX_NOISE_MESSAGE,
            });
        }

        let mut out = Vec::with_capacity(total_len);
        out.extend_from_slice(&e.public_key);
        out.extend_from_slice(&encrypted_s);
        out.extend_from_slice(&encrypted_payload);

        self.e = Some(e);
        self.step = InitiatorStep::Sent1;
        Ok(out)
    }

    /// Consumes Noise message 2 (`<- e, ee, se` + encrypted payload) and splits keys.
    pub fn read_message_2(
        mut self,
        message: &[u8],
    ) -> Result<(Vec<u8>, NoiseHandshakeResult), CryptoError> {
        if self.step != InitiatorStep::Sent1 {
            return Err(CryptoError::InvalidState(
                "read_message_2 called before write_message_1",
            ));
        }
        let e = self
            .e
            .take()
            .ok_or(CryptoError::InvalidState("missing ephemeral key"))?;
        if message.len() < DH_LEN + AEAD_TAG_LEN || message.len() > MAX_NOISE_MESSAGE {
            return Err(CryptoError::InvalidMessage(format!(
                "Noise message 2 invalid length {}",
                message.len()
            )));
        }
        let re: [u8; DH_LEN] = message[..DH_LEN]
            .try_into()
            .expect("checked message length >= DH_LEN");
        let encrypted_payload = &message[DH_LEN..];

        self.ss.mix_hash(&re);

        let mut ee = x25519_dh(&e.private_key, &re)?;
        self.ss.mix_key(&ee);
        ee.zeroize();
        drop(e);

        let mut se = x25519_dh(&self.s.private_key, &re)?;
        self.ss.mix_key(&se);
        se.zeroize();

        let payload = self.ss.decrypt_and_hash(encrypted_payload)?;
        let split = self.ss.split();
        self.step = InitiatorStep::Done;
        Ok((
            payload,
            NoiseHandshakeResult {
                k_i2r: split.k_i2r,
                k_r2i: split.k_r2i,
                c_i2r: CipherState::new(split.k_i2r),
                c_r2i: CipherState::new(split.k_r2i),
                handshake_hash: split.handshake_hash,
                remote_static_pub_key: self.rs,
            },
        ))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ResponderStep {
    Init,
    Read1,
    Done,
}

/// Responder side of `Noise_IK_25519_ChaChaPoly_BLAKE2s`.
pub struct NoiseIKResponder {
    ss: SymmetricState,
    s: X25519KeyPair,
    fixed_e: Option<X25519KeyPair>,
    re: Option<[u8; DH_LEN]>,
    rs: Option<[u8; DH_LEN]>,
    step: ResponderStep,
}

impl NoiseIKResponder {
    pub fn new(static_key_pair: X25519KeyPair, prologue: &[u8]) -> Self {
        Self::with_ephemeral(static_key_pair, prologue, None)
    }

    /// Creates a responder with an optional deterministic ephemeral key pair
    /// (for golden-vector testing only).
    pub fn with_ephemeral(
        static_key_pair: X25519KeyPair,
        prologue: &[u8],
        ephemeral_key_pair: Option<X25519KeyPair>,
    ) -> Self {
        let mut ss = SymmetricState::new(NOISE_PROTOCOL_NAME);
        ss.mix_hash(prologue);
        // Pre-message `<- s`
        ss.mix_hash(&static_key_pair.public_key);
        Self {
            ss,
            s: static_key_pair,
            fixed_e: ephemeral_key_pair,
            re: None,
            rs: None,
            step: ResponderStep::Init,
        }
    }

    /// Consumes Noise message 1 (`-> e, es, s, ss` + encrypted payload).
    pub fn read_message_1(
        &mut self,
        message: &[u8],
    ) -> Result<(Vec<u8>, [u8; DH_LEN]), CryptoError> {
        if self.step != ResponderStep::Init {
            return Err(CryptoError::InvalidState("read_message_1 already called"));
        }
        let min_len = DH_LEN + (DH_LEN + AEAD_TAG_LEN) + AEAD_TAG_LEN;
        if message.len() < min_len || message.len() > MAX_NOISE_MESSAGE {
            return Err(CryptoError::InvalidMessage(format!(
                "Noise message 1 invalid length {}",
                message.len()
            )));
        }
        let re: [u8; DH_LEN] = message[..DH_LEN]
            .try_into()
            .expect("checked message length >= min_len");
        let encrypted_s = &message[DH_LEN..DH_LEN + DH_LEN + AEAD_TAG_LEN];
        let encrypted_payload = &message[DH_LEN + DH_LEN + AEAD_TAG_LEN..];

        self.ss.mix_hash(&re);

        let mut es = x25519_dh(&self.s.private_key, &re)?;
        self.ss.mix_key(&es);
        es.zeroize();

        let rs_vec = self.ss.decrypt_and_hash(encrypted_s)?;
        let rs: [u8; DH_LEN] = rs_vec.try_into().map_err(|_| {
            CryptoError::InvalidMessage("decrypted remote static key has wrong length".into())
        })?;

        let mut ss_shared = x25519_dh(&self.s.private_key, &rs)?;
        self.ss.mix_key(&ss_shared);
        ss_shared.zeroize();

        let payload = self.ss.decrypt_and_hash(encrypted_payload)?;
        self.re = Some(re);
        self.rs = Some(rs);
        self.step = ResponderStep::Read1;
        Ok((payload, rs))
    }

    /// Produces Noise message 2 (`<- e, ee, se` + encrypted payload) and splits keys.
    pub fn write_message_2(
        mut self,
        payload: &[u8],
    ) -> Result<(Vec<u8>, NoiseHandshakeResult), CryptoError> {
        if self.step != ResponderStep::Read1 {
            return Err(CryptoError::InvalidState(
                "write_message_2 called before read_message_1",
            ));
        }
        let re = self
            .re
            .take()
            .ok_or(CryptoError::InvalidState("missing remote ephemeral key"))?;
        let rs = self
            .rs
            .take()
            .ok_or(CryptoError::InvalidState("missing remote static key"))?;

        let e = self.fixed_e.take().unwrap_or_else(X25519KeyPair::generate);
        self.ss.mix_hash(&e.public_key);

        let mut ee = x25519_dh(&e.private_key, &re)?;
        self.ss.mix_key(&ee);
        ee.zeroize();

        let mut se = x25519_dh(&e.private_key, &rs)?;
        self.ss.mix_key(&se);
        se.zeroize();

        let encrypted_payload = self.ss.encrypt_and_hash(payload)?;
        let e_pub = e.public_key;
        drop(e);

        let total_len = DH_LEN + encrypted_payload.len();
        if total_len > MAX_NOISE_MESSAGE {
            return Err(CryptoError::MessageTooLarge {
                len: total_len,
                max: MAX_NOISE_MESSAGE,
            });
        }

        let mut message = Vec::with_capacity(total_len);
        message.extend_from_slice(&e_pub);
        message.extend_from_slice(&encrypted_payload);

        let split = self.ss.split();
        self.step = ResponderStep::Done;
        Ok((
            message,
            NoiseHandshakeResult {
                k_i2r: split.k_i2r,
                k_r2i: split.k_r2i,
                c_i2r: CipherState::new(split.k_i2r),
                c_r2i: CipherState::new(split.k_r2i),
                handshake_hash: split.handshake_hash,
                remote_static_pub_key: rs,
            },
        ))
    }
}

/// Six independent per-lane, per-direction Noise CipherStates allowing cross-lane
/// out-of-order decryption on 3-lane transports and lane demultiplexing on single pipes.
pub struct PerLaneCiphers {
    send: [CipherState; 3],
    recv: [CipherState; 3],
}

impl PerLaneCiphers {
    #[inline]
    pub fn send_cipher(&mut self, lane: LaneClass) -> &mut CipherState {
        &mut self.send[lane.index()]
    }

    #[inline]
    pub fn recv_cipher(&mut self, lane: LaneClass) -> &mut CipherState {
        &mut self.recv[lane.index()]
    }

    /// Encrypts a plaintext L1 frame for `lane` into wire format:
    /// `[u8 lane_id][ChaCha20-Poly1305(key[lane,dir], nonce++, AD=[lane_id], plaintext)]`.
    pub fn encrypt_lane_frame(
        &mut self,
        lane: LaneClass,
        plaintext: &[u8],
        max_wire_frame: usize,
    ) -> Result<Bytes, CryptoError> {
        let max_wire = max_wire_frame.min(MAX_WIRE_FRAME);
        let max_plain = max_wire.saturating_sub(ENCRYPTED_OVERHEAD);
        if plaintext.len() > max_plain {
            return Err(CryptoError::MessageTooLarge {
                len: plaintext.len(),
                max: max_plain,
            });
        }
        let ad = [lane.id()];
        let ct = self.send[lane.index()].encrypt_with_ad(&ad, plaintext)?;
        let mut wire = BytesMut::with_capacity(1 + ct.len());
        wire.put_u8(lane.id());
        wire.extend_from_slice(&ct);
        Ok(wire.freeze())
    }

    /// Decrypts a wire message `[u8 lane_id][ciphertext+tag]`.
    /// When `expected_lane` is `Some(lane)` (multi-lane transport), validates the
    /// lane tag byte against the arriving DataChannel lane.
    pub fn decrypt_lane_frame(
        &mut self,
        expected_lane: Option<LaneClass>,
        wire: &[u8],
    ) -> Result<(LaneClass, Bytes), CryptoError> {
        if wire.len() < ENCRYPTED_OVERHEAD {
            return Err(CryptoError::InvalidMessage(
                "encrypted frame truncated".into(),
            ));
        }
        let lane_byte = wire[0];
        let lane = LaneClass::from_id(lane_byte)
            .ok_or_else(|| CryptoError::InvalidMessage(format!("invalid lane tag {lane_byte}")))?;
        if let Some(expected) = expected_lane {
            if lane != expected {
                return Err(CryptoError::InvalidMessage(format!(
                    "lane tag mismatch on {}: got {}",
                    expected.as_str(),
                    lane_byte
                )));
            }
        }
        let ad = [lane_byte];
        let pt = self.recv[lane.index()].decrypt_with_ad(&ad, &wire[1..])?;
        Ok((lane, Bytes::from(pt)))
    }
}

/// Derives 6 independent `CipherState`s (3 lanes x 2 directions) from Noise IK split keys.
pub fn derive_per_lane_ciphers(
    k_i2r: &[u8; AEAD_KEY_LEN],
    k_r2i: &[u8; AEAD_KEY_LEN],
    role: Role,
) -> PerLaneCiphers {
    let make_dir = |root: &[u8; AEAD_KEY_LEN], labels: [&[u8]; 3]| -> [CipherState; 3] {
        let mut kc = hmac_blake2s(root, &[labels[0]]);
        let mut ke = hmac_blake2s(root, &[labels[1]]);
        let mut kb = hmac_blake2s(root, &[labels[2]]);
        let ciphers = [
            CipherState::new(kc),
            CipherState::new(ke),
            CipherState::new(kb),
        ];
        kc.zeroize();
        ke.zeroize();
        kb.zeroize();
        ciphers
    };

    let i2r = make_dir(k_i2r, LANE_LABEL_I2R);
    let r2i = make_dir(k_r2i, LANE_LABEL_R2I);
    match role {
        Role::Initiator => PerLaneCiphers {
            send: i2r,
            recv: r2i,
        },
        Role::Responder => PerLaneCiphers {
            send: r2i,
            recv: i2r,
        },
    }
}

//! Pure-Rust cryptographic primitives for `Noise_IK_25519_ChaChaPoly_BLAKE2s`.
//!
//! All primitives cross-compile reproducibly across all 7 targets with zero C
//! dependencies:
//! - X25519 DH via `x25519-dalek` (rejecting low-order all-zero shared secrets)
//! - RFC 7693 BLAKE2s-256 via `blake2`
//! - RFC 2104 HMAC-BLAKE2s & Noise §4.3 HKDF via `hmac`
//! - RFC 8439 ChaCha20-Poly1305 AEAD via `chacha20poly1305`

use blake2::{Blake2s256, Digest};
use chacha20poly1305::aead::{Aead, Payload};
use chacha20poly1305::{ChaCha20Poly1305, KeyInit as AeadKeyInit, Nonce};
use hmac::{KeyInit as HmacKeyInit, Mac, SimpleHmac};
use subtle::ConstantTimeEq;
use x25519_dalek::{PublicKey, StaticSecret};
use zeroize::{Zeroize, ZeroizeOnDrop};

use crate::error::CryptoError;

pub const DH_LEN: usize = 32;
pub const HASH_LEN: usize = 32;
pub const BLOCK_LEN: usize = 64;
pub const AEAD_TAG_LEN: usize = 16;
pub const AEAD_KEY_LEN: usize = 32;
pub const AEAD_NONCE_LEN: usize = 12;

type HmacBlake2s = SimpleHmac<Blake2s256>;

/// Raw 32-byte X25519 key pair that zeroizes its private key on drop.
#[derive(Clone, Zeroize, ZeroizeOnDrop)]
pub struct X25519KeyPair {
    pub private_key: [u8; DH_LEN],
    #[zeroize(skip)]
    pub public_key: [u8; DH_LEN],
}

impl std::fmt::Debug for X25519KeyPair {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("X25519KeyPair")
            .field("public_key", &hex::encode(self.public_key))
            .finish_non_exhaustive()
    }
}

impl X25519KeyPair {
    /// Generates a fresh X25519 key pair using OS entropy (`getrandom`).
    pub fn generate() -> Self {
        let secret = StaticSecret::random();
        let public = PublicKey::from(&secret);
        let private_key = secret.to_bytes();
        let public_key = public.to_bytes();
        Self {
            private_key,
            public_key,
        }
    }

    /// Constructs a key pair from a raw 32-byte private key.
    pub fn from_private_bytes(private_key: [u8; DH_LEN]) -> Self {
        let public_key = x25519_public_from_private(&private_key);
        Self {
            private_key,
            public_key,
        }
    }

    /// Constructs a key pair from a private key slice (validates 32-byte length).
    pub fn from_private_slice(slice: &[u8]) -> Result<Self, CryptoError> {
        let arr: [u8; DH_LEN] = slice
            .try_into()
            .map_err(|_| CryptoError::InvalidKey("X25519 private key must be 32 bytes"))?;
        Ok(Self::from_private_bytes(arr))
    }
}

/// Derives the 32-byte X25519 public key from a raw 32-byte private key.
pub fn x25519_public_from_private(private_key: &[u8; DH_LEN]) -> [u8; DH_LEN] {
    let secret = StaticSecret::from(*private_key);
    PublicKey::from(&secret).to_bytes()
}

/// Computes X25519 Diffie-Hellman shared secret and rejects all-zero / low-order outputs.
pub fn x25519_dh(
    private_key: &[u8; DH_LEN],
    public_key: &[u8; DH_LEN],
) -> Result<[u8; DH_LEN], CryptoError> {
    let secret = StaticSecret::from(*private_key);
    let peer = PublicKey::from(*public_key);
    let shared = secret.diffie_hellman(&peer);
    if !shared.was_contributory() {
        return Err(CryptoError::InvalidDh);
    }
    Ok(shared.to_bytes())
}

/// Constant-time byte-slice equality.
#[inline]
pub fn constant_time_equal(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    bool::from(a.ct_eq(b))
}

/// Unkeyed RFC 7693 BLAKE2s-256 hash over one or more slices.
pub fn blake2s_256(parts: &[&[u8]]) -> [u8; HASH_LEN] {
    let mut h = Blake2s256::new();
    for part in parts {
        if !part.is_empty() {
            h.update(part);
        }
    }
    h.finalize().into()
}

/// RFC 2104 HMAC-BLAKE2s (block length 64, hash length 32).
pub fn hmac_blake2s(key: &[u8], parts: &[&[u8]]) -> [u8; HASH_LEN] {
    let mut mac =
        <HmacBlake2s as HmacKeyInit>::new_from_slice(key).expect("HMAC accepts keys of any length");
    for part in parts {
        if !part.is_empty() {
            mac.update(part);
        }
    }
    mac.finalize().into_bytes().into()
}

/// Noise Protocol Framework §4.3 HKDF with 2 outputs over HMAC-BLAKE2s.
pub fn noise_hkdf2(chaining_key: &[u8], ikm: &[u8]) -> ([u8; HASH_LEN], [u8; HASH_LEN]) {
    let mut temp_key = hmac_blake2s(chaining_key, &[ikm]);
    let out1 = hmac_blake2s(&temp_key, &[&[0x01]]);
    let out2 = hmac_blake2s(&temp_key, &[&out1, &[0x02]]);
    temp_key.zeroize();
    (out1, out2)
}

/// Noise Protocol Framework §4.3 HKDF with 3 outputs over HMAC-BLAKE2s.
pub fn noise_hkdf3(
    chaining_key: &[u8],
    ikm: &[u8],
) -> ([u8; HASH_LEN], [u8; HASH_LEN], [u8; HASH_LEN]) {
    let mut temp_key = hmac_blake2s(chaining_key, &[ikm]);
    let out1 = hmac_blake2s(&temp_key, &[&[0x01]]);
    let out2 = hmac_blake2s(&temp_key, &[&out1, &[0x02]]);
    let out3 = hmac_blake2s(&temp_key, &[&out2, &[0x03]]);
    temp_key.zeroize();
    (out1, out2, out3)
}

/// RFC 8439 ChaCha20-Poly1305 AEAD encryption (returns `ciphertext || 16-byte tag`).
pub fn chacha20_poly1305_encrypt(
    key: &[u8; AEAD_KEY_LEN],
    nonce: &[u8; AEAD_NONCE_LEN],
    ad: &[u8],
    plaintext: &[u8],
) -> Result<Vec<u8>, CryptoError> {
    let cipher = ChaCha20Poly1305::new(key.into());
    cipher
        .encrypt(
            &Nonce::from(*nonce),
            Payload {
                msg: plaintext,
                aad: ad,
            },
        )
        .map_err(|_| CryptoError::InvalidState("ChaCha20-Poly1305 encryption failed"))
}

/// RFC 8439 ChaCha20-Poly1305 AEAD decryption (expects `ciphertext || 16-byte tag`).
pub fn chacha20_poly1305_decrypt(
    key: &[u8; AEAD_KEY_LEN],
    nonce: &[u8; AEAD_NONCE_LEN],
    ad: &[u8],
    ciphertext_with_tag: &[u8],
) -> Result<Vec<u8>, CryptoError> {
    if ciphertext_with_tag.len() < AEAD_TAG_LEN {
        return Err(CryptoError::DecryptFailed);
    }
    let cipher = ChaCha20Poly1305::new(key.into());
    cipher
        .decrypt(
            &Nonce::from(*nonce),
            Payload {
                msg: ciphertext_with_tag,
                aad: ad,
            },
        )
        .map_err(|_| CryptoError::DecryptFailed)
}

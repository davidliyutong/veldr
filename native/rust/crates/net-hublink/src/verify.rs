//! Session-bound vault verify key derivation via HKDF-SHA256.

use hkdf::Hkdf;
use sha2::Sha256;
use zeroize::Zeroize;

use crate::crypto::HASH_LEN;

pub const SESSION_VERIFY_KEY_INFO: &str = "hublink-vault-verify-key v1";

/// Derives the 64-character lowercase hex vault verify key bound to a Noise IK
/// session from its 32-byte handshake hash `h`:
/// `HKDF-SHA256(ikm = handshake_hash, salt = "", info = "hublink-vault-verify-key v1", len = 32)`.
pub fn derive_session_verify_key(handshake_hash: &[u8; HASH_LEN]) -> String {
    let hk = Hkdf::<Sha256>::new(Some(&[]), handshake_hash);
    let mut raw = [0u8; 32];
    hk.expand(SESSION_VERIFY_KEY_INFO.as_bytes(), &mut raw)
        .expect("32-byte HKDF-SHA256 output is always valid");
    let out = hex::encode(raw);
    raw.zeroize();
    out
}

//! Ephemeral Ed25519 self-signed X.509 identity management and TLS 1.3 mutual
//! SPKI SHA-256 pinning verifiers.

use std::fmt;
use std::sync::{Arc, Mutex};

use ed25519_dalek::pkcs8::{DecodePrivateKey, EncodePrivateKey};
use ed25519_dalek::{Signer as _, SigningKey as DalekSigningKey};
use rcgen::{
    CertificateParams, DistinguishedName, DnType, ExtendedKeyUsagePurpose, IsCa, KeyUsagePurpose,
    PublicKeyData, SerialNumber, SignatureAlgorithm, SigningKey as RcgenSigningKey, PKCS_ED25519,
};
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::{verify_tls13_signature, CryptoProvider};
use rustls::server::danger::{ClientCertVerified, ClientCertVerifier};
use rustls::{
    CertificateError, DigitallySignedStruct, DistinguishedName as RustlsDistinguishedName,
    OtherError, SignatureScheme,
};
use rustls_pki_types::pem::PemObject;
use rustls_pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer, ServerName, UnixTime};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use time::{Duration as TimeDuration, OffsetDateTime};
use x509_parser::parse_x509_certificate;
use zeroize::Zeroizing;

use crate::crypto_provider::pure_crypto_provider;
use crate::error::{QuicError, SpkiRejectReason};

/// Negotiated QUIC application-layer protocol identifier.
pub const ALPN: &[u8] = b"agent-quic/1";

/// Common Name assigned to ephemeral self-signed certificates.
pub const EPHEMERAL_COMMON_NAME: &str = "agent-quic-ephemeral";

/// Shared slot recording the most recent TLS SPKI rejection reason during
/// handshake so callers can classify crypto errors as `"spki_mismatch"`.
pub type RejectSlot = Arc<Mutex<Option<SpkiRejectReason>>>;

pub fn new_reject_slot() -> RejectSlot {
    Arc::new(Mutex::new(None))
}

/// An in-memory Ed25519 X.509 certificate/key pair and its SPKI SHA-256 digest.
#[derive(Clone)]
pub struct QuicIdentity {
    cert_der: CertificateDer<'static>,
    pkcs8_key_der: Arc<Zeroizing<Vec<u8>>>,
    spki_sha256: [u8; 32],
    spki_sha256_hex: String,
}

impl fmt::Debug for QuicIdentity {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("QuicIdentity")
            .field("spki_sha256_hex", &self.spki_sha256_hex)
            .finish_non_exhaustive()
    }
}

struct Ed25519RcgenKey {
    signing_key: DalekSigningKey,
    public_bytes: [u8; 32],
}

impl PublicKeyData for Ed25519RcgenKey {
    fn der_bytes(&self) -> &[u8] {
        &self.public_bytes
    }

    fn algorithm(&self) -> &'static SignatureAlgorithm {
        &PKCS_ED25519
    }
}

impl RcgenSigningKey for Ed25519RcgenKey {
    fn sign(&self, msg: &[u8]) -> Result<Vec<u8>, rcgen::Error> {
        Ok(self.signing_key.sign(msg).to_bytes().to_vec())
    }
}

impl QuicIdentity {
    /// Creates a fresh ephemeral Ed25519 self-signed X.509 certificate in memory
    /// (`CN=agent-quic-ephemeral`, valid `now - 1h .. now + 7d`).
    pub fn generate() -> Result<Self, QuicError> {
        let mut seed = Zeroizing::new([0u8; 32]);
        getrandom::getrandom(seed.as_mut())
            .map_err(|e| QuicError::CertError(format!("OS CSPRNG failed: {e}")))?;
        let signing_key = DalekSigningKey::from_bytes(&seed);
        let public_bytes = signing_key.verifying_key().to_bytes();

        let pkcs8_doc = signing_key
            .to_pkcs8_der()
            .map_err(|e| QuicError::CertError(format!("encode PKCS#8 private key: {e}")))?;

        let mut serial_bytes = [0u8; 16];
        getrandom::getrandom(&mut serial_bytes)
            .map_err(|e| QuicError::CertError(format!("generate cert serial: {e}")))?;
        // Ensure positive ASN.1 INTEGER without leading zero ambiguity.
        serial_bytes[0] &= 0x7f;
        if serial_bytes.iter().all(|&b| b == 0) {
            serial_bytes[15] = 1;
        }

        let now = OffsetDateTime::now_utc();
        let mut params = CertificateParams::default();
        let mut dn = DistinguishedName::new();
        dn.push(DnType::CommonName, EPHEMERAL_COMMON_NAME);
        params.distinguished_name = dn;
        params.serial_number = Some(SerialNumber::from_slice(&serial_bytes));
        params.not_before = now - TimeDuration::hours(1);
        params.not_after = now + TimeDuration::days(7);
        params.key_usages = vec![KeyUsagePurpose::DigitalSignature];
        params.extended_key_usages = vec![
            ExtendedKeyUsagePurpose::ServerAuth,
            ExtendedKeyUsagePurpose::ClientAuth,
        ];
        params.is_ca = IsCa::NoCa;

        let rcgen_key = Ed25519RcgenKey {
            signing_key,
            public_bytes,
        };
        let cert = params
            .self_signed(&rcgen_key)
            .map_err(|e| QuicError::CertError(format!("create self-signed cert: {e}")))?;
        let cert_der = cert.der().clone();

        let spki_sha256 = extract_spki_sha256(cert_der.as_ref())?;
        let spki_sha256_hex = hex::encode(spki_sha256);

        Ok(Self {
            cert_der,
            pkcs8_key_der: Arc::new(Zeroizing::new(pkcs8_doc.as_bytes().to_vec())),
            spki_sha256,
            spki_sha256_hex,
        })
    }

    /// Parses a PEM-encoded single-certificate Ed25519 identity and computes its
    /// SPKI SHA-256 digest.
    pub fn from_pem(cert_pem: &str, key_pem: &str) -> Result<Self, QuicError> {
        let certs: Vec<CertificateDer<'static>> =
            CertificateDer::pem_slice_iter(cert_pem.as_bytes())
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| QuicError::CertError(format!("parse certificate PEM: {e}")))?;
        if certs.len() != 1 {
            return Err(QuicError::CertError(format!(
                "PEM must contain exactly one certificate, got {}",
                certs.len()
            )));
        }
        let cert_der = certs.into_iter().next().expect("checked length == 1");

        let key_der = PrivateKeyDer::from_pem_slice(key_pem.as_bytes())
            .map_err(|e| QuicError::CertError(format!("parse private key PEM: {e}")))?;
        let pkcs8_bytes = match key_der {
            PrivateKeyDer::Pkcs8(der) => der.secret_pkcs8_der().to_vec(),
            _ => {
                return Err(QuicError::CertError(
                    "private key PEM must be PKCS#8 Ed25519".to_string(),
                ));
            }
        };

        // Validate key parses cleanly as Ed25519 and matches the certificate's public key.
        let signing_key = DalekSigningKey::from_pkcs8_der(&pkcs8_bytes)
            .map_err(|e| QuicError::CertError(format!("invalid Ed25519 PKCS#8 key: {e}")))?;
        let (_, parsed_cert) = parse_x509_certificate(cert_der.as_ref())
            .map_err(|e| QuicError::CertError(format!("parse leaf certificate: {e}")))?;
        let cert_pub_bits = parsed_cert.public_key().subject_public_key.as_ref();
        let key_pub_bytes = signing_key.verifying_key().to_bytes();
        if cert_pub_bits != key_pub_bytes.as_slice() {
            return Err(QuicError::CertError(
                "private key does not match certificate public key".to_string(),
            ));
        }

        let spki_sha256 = extract_spki_sha256(cert_der.as_ref())?;
        let spki_sha256_hex = hex::encode(spki_sha256);

        Ok(Self {
            cert_der,
            pkcs8_key_der: Arc::new(Zeroizing::new(pkcs8_bytes)),
            spki_sha256,
            spki_sha256_hex,
        })
    }

    /// Encodes the certificate and PKCS#8 private key into PEM strings.
    pub fn to_pem(&self) -> Result<(String, String), QuicError> {
        let cert_pem = pem::encode(&pem::Pem::new("CERTIFICATE", self.cert_der.as_ref()));
        let key_pem = pem::encode(&pem::Pem::new("PRIVATE KEY", self.pkcs8_key_der.as_slice()));
        Ok((cert_pem, key_pem))
    }

    pub fn cert_der(&self) -> CertificateDer<'static> {
        self.cert_der.clone()
    }

    pub fn key_der(&self) -> PrivateKeyDer<'static> {
        PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(
            self.pkcs8_key_der.as_slice().to_vec(),
        ))
    }

    pub fn spki_sha256(&self) -> [u8; 32] {
        self.spki_sha256
    }

    pub fn spki_sha256_hex(&self) -> &str {
        &self.spki_sha256_hex
    }
}

/// Parses a 64-character hex-encoded SHA-256 SPKI digest (case-insensitive).
pub fn parse_spki_sha256(hex_str: &str) -> Result<[u8; 32], QuicError> {
    if hex_str.len() != 64 {
        return Err(QuicError::InvalidSpki(format!(
            "expected 64 hex chars, got {}",
            hex_str.len()
        )));
    }
    let decoded = hex::decode(hex_str).map_err(|e| QuicError::InvalidSpki(e.to_string()))?;
    let out: [u8; 32] = decoded
        .try_into()
        .map_err(|_| QuicError::InvalidSpki("decoded length mismatch".to_string()))?;
    Ok(out)
}

/// Computes the SHA-256 digest over a DER X.509 certificate's raw
/// `SubjectPublicKeyInfo` structure (matching Go's `leaf.RawSubjectPublicKeyInfo`).
pub fn extract_spki_sha256(cert_der: &[u8]) -> Result<[u8; 32], QuicError> {
    let (rem, cert) = parse_x509_certificate(cert_der)
        .map_err(|e| QuicError::CertError(format!("parse X.509 certificate: {e}")))?;
    if !rem.is_empty() {
        return Err(QuicError::CertError(
            "trailing bytes after X.509 certificate".to_string(),
        ));
    }
    let digest = Sha256::digest(cert.public_key().raw);
    let mut out = [0u8; 32];
    out.copy_from_slice(&digest);
    Ok(out)
}

#[derive(Debug)]
struct SpkiError(SpkiRejectReason);

impl fmt::Display for SpkiError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.0)
    }
}

impl std::error::Error for SpkiError {}

fn verify_peer_spki(
    end_entity: &CertificateDer<'_>,
    intermediates: &[CertificateDer<'_>],
    expected: &[u8; 32],
    reject_slot: Option<&RejectSlot>,
) -> Result<(), rustls::Error> {
    let record_and_err = |reason: SpkiRejectReason| -> rustls::Error {
        if let Some(slot) = reject_slot {
            if let Ok(mut guard) = slot.lock() {
                *guard = Some(reason.clone());
            }
        }
        rustls::Error::InvalidCertificate(CertificateError::Other(OtherError(Arc::new(SpkiError(
            reason,
        )))))
    };

    if !intermediates.is_empty() {
        return Err(record_and_err(SpkiRejectReason::InvalidCertChain {
            count: 1 + intermediates.len(),
        }));
    }

    let got = match extract_spki_sha256(end_entity.as_ref()) {
        Ok(sum) => sum,
        Err(e) => {
            return Err(record_and_err(SpkiRejectReason::CertParseError(
                e.to_string(),
            )))
        }
    };

    if !bool::from(got.ct_eq(expected)) {
        return Err(record_and_err(SpkiRejectReason::SpkiMismatch));
    }

    Ok(())
}

/// Custom TLS 1.3 `ServerCertVerifier` enforcing exactly 1 certificate and
/// constant-time SPKI SHA-256 pinning.
#[derive(Debug)]
pub struct SpkiServerCertVerifier {
    expected_spki: [u8; 32],
    provider: Arc<CryptoProvider>,
    reject_slot: Option<RejectSlot>,
}

impl SpkiServerCertVerifier {
    pub fn new(
        expected_spki: [u8; 32],
        provider: Arc<CryptoProvider>,
        reject_slot: Option<RejectSlot>,
    ) -> Self {
        Self {
            expected_spki,
            provider,
            reject_slot,
        }
    }
}

impl ServerCertVerifier for SpkiServerCertVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        verify_peer_spki(
            end_entity,
            intermediates,
            &self.expected_spki,
            self.reject_slot.as_ref(),
        )?;
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        _message: &[u8],
        _cert: &CertificateDer<'_>,
        _dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        Err(rustls::Error::PeerIncompatible(
            rustls::PeerIncompatible::Tls12NotOfferedOrEnabled,
        ))
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls13_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider
            .signature_verification_algorithms
            .supported_schemes()
    }
}

/// Custom TLS 1.3 `ClientCertVerifier` requiring client auth, exactly 1
/// certificate, and constant-time SPKI SHA-256 pinning.
#[derive(Debug)]
pub struct SpkiClientCertVerifier {
    expected_spki: [u8; 32],
    provider: Arc<CryptoProvider>,
    reject_slot: Option<RejectSlot>,
}

impl SpkiClientCertVerifier {
    pub fn new(
        expected_spki: [u8; 32],
        provider: Arc<CryptoProvider>,
        reject_slot: Option<RejectSlot>,
    ) -> Self {
        Self {
            expected_spki,
            provider,
            reject_slot,
        }
    }
}

impl ClientCertVerifier for SpkiClientCertVerifier {
    fn offer_client_auth(&self) -> bool {
        true
    }

    fn client_auth_mandatory(&self) -> bool {
        true
    }

    fn root_hint_subjects(&self) -> &[RustlsDistinguishedName] {
        &[]
    }

    fn verify_client_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        _now: UnixTime,
    ) -> Result<ClientCertVerified, rustls::Error> {
        verify_peer_spki(
            end_entity,
            intermediates,
            &self.expected_spki,
            self.reject_slot.as_ref(),
        )?;
        Ok(ClientCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        _message: &[u8],
        _cert: &CertificateDer<'_>,
        _dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        Err(rustls::Error::PeerIncompatible(
            rustls::PeerIncompatible::Tls12NotOfferedOrEnabled,
        ))
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls13_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider
            .signature_verification_algorithms
            .supported_schemes()
    }
}

/// Builds a TLS 1.3-only server configuration enforcing ALPN `agent-quic/1`
/// and mandatory mutual SPKI SHA-256 pinning.
pub fn server_tls_config(
    identity: &QuicIdentity,
    expected_client_spki: [u8; 32],
    reject_slot: Option<RejectSlot>,
) -> Result<rustls::ServerConfig, QuicError> {
    let provider = pure_crypto_provider();
    let verifier = Arc::new(SpkiClientCertVerifier::new(
        expected_client_spki,
        provider.clone(),
        reject_slot,
    ));
    let mut cfg = rustls::ServerConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&rustls::version::TLS13])
        .map_err(|e| QuicError::CertError(format!("TLS 1.3 version config: {e}")))?
        .with_client_cert_verifier(verifier)
        .with_single_cert(vec![identity.cert_der()], identity.key_der())
        .map_err(|e| QuicError::CertError(format!("server cert/key config: {e}")))?;
    cfg.alpn_protocols = vec![ALPN.to_vec()];
    cfg.max_early_data_size = 0;
    Ok(cfg)
}

/// Builds a TLS 1.3-only client configuration enforcing ALPN `agent-quic/1`
/// and mutual SPKI SHA-256 pinning.
pub fn client_tls_config(
    identity: &QuicIdentity,
    expected_server_spki: [u8; 32],
    reject_slot: Option<RejectSlot>,
) -> Result<rustls::ClientConfig, QuicError> {
    let provider = pure_crypto_provider();
    let verifier = Arc::new(SpkiServerCertVerifier::new(
        expected_server_spki,
        provider.clone(),
        reject_slot,
    ));
    let mut cfg = rustls::ClientConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&rustls::version::TLS13])
        .map_err(|e| QuicError::CertError(format!("TLS 1.3 version config: {e}")))?
        .dangerous()
        .with_custom_certificate_verifier(verifier)
        .with_client_auth_cert(vec![identity.cert_der()], identity.key_der())
        .map_err(|e| QuicError::CertError(format!("client cert/key config: {e}")))?;
    cfg.alpn_protocols = vec![ALPN.to_vec()];
    cfg.enable_early_data = false;
    Ok(cfg)
}

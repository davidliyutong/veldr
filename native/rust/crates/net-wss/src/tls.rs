use crate::Result;
use rustls::{
    client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier},
    crypto::{verify_tls12_signature, verify_tls13_signature, WebPkiSupportedAlgorithms},
    pki_types::{pem::PemObject, CertificateDer, PrivateKeyDer, ServerName, UnixTime},
    ClientConfig, DigitallySignedStruct, RootCertStore, ServerConfig, SignatureScheme,
};
use sha2::{Digest, Sha256};
use std::sync::Arc;
use subtle::ConstantTimeEq;

// Use the same portable provider on all seven targets, including Zig's
// musl and MinGW cross builds.
#[expect(
    deprecated,
    reason = "rustls marks the non-PQ ring provider deprecated"
)]
fn default_provider() -> rustls::crypto::CryptoProvider {
    rustls::crypto::ring::default_provider()
}

pub enum Trust {
    System {
        roots: Option<Vec<Vec<u8>>>,
        pin: Option<[u8; 32]>,
    },
    Pinned {
        pin: [u8; 32],
        ignore_dates: bool,
    },
}

// A QR code designates the peer's public key. CertificateVerify still has
// to prove possession of that key using the negotiated signature scheme.
#[derive(Debug)]
struct Pinned {
    pin: [u8; 32],
    algorithms: WebPkiSupportedAlgorithms,
    ignore_dates: bool,
}

fn verify_pin(cert: &CertificateDer<'_>, pin: &[u8; 32], time: Option<UnixTime>) -> Result<()> {
    let (rest, parsed) =
        x509_parser::parse_x509_certificate(cert.as_ref()).map_err(|_| "tls_cert_invalid")?;
    if !rest.is_empty() {
        return Err("tls_cert_invalid".into());
    }
    if let Some(now) = time {
        let seconds = now.as_secs() as i64;
        if seconds < parsed.validity.not_before.timestamp()
            || seconds > parsed.validity.not_after.timestamp()
        {
            return Err("tls_cert_expired".into());
        }
    }
    let actual = Sha256::digest(parsed.public_key().raw);
    if actual.as_slice().ct_eq(pin).unwrap_u8() != 1 {
        return Err("tls_pin_mismatch".into());
    }
    Ok(())
}

impl ServerCertVerifier for Pinned {
    fn verify_server_cert(
        &self,
        leaf: &CertificateDer<'_>,
        _chain: &[CertificateDer<'_>],
        _name: &ServerName<'_>,
        _ocsp: &[u8],
        now: UnixTime,
    ) -> std::result::Result<ServerCertVerified, rustls::Error> {
        verify_pin(leaf, &self.pin, (!self.ignore_dates).then_some(now))
            .map_err(|e| rustls::Error::General(e.to_string()))?;
        Ok(ServerCertVerified::assertion())
    }
    fn verify_tls12_signature(
        &self,
        msg: &[u8],
        cert: &CertificateDer<'_>,
        signature: &DigitallySignedStruct,
    ) -> std::result::Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls12_signature(msg, cert, signature, &self.algorithms)
    }
    fn verify_tls13_signature(
        &self,
        msg: &[u8],
        cert: &CertificateDer<'_>,
        signature: &DigitallySignedStruct,
    ) -> std::result::Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls13_signature(msg, cert, signature, &self.algorithms)
    }
    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.algorithms.supported_schemes()
    }
}

pub fn client(trust: Trust) -> Result<ClientConfig> {
    let provider = Arc::new(default_provider());
    let builder = ClientConfig::builder_with_provider(provider.clone())
        .with_safe_default_protocol_versions()?;
    let config = match trust {
        Trust::Pinned { pin, ignore_dates } => builder
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(Pinned {
                pin,
                algorithms: provider.signature_verification_algorithms,
                ignore_dates,
            }))
            .with_no_client_auth(),
        Trust::System { roots, .. } => {
            let mut store = RootCertStore::empty();
            for pem in roots.ok_or("no trusted certificate authorities")? {
                for cert in CertificateDer::pem_slice_iter(&pem) {
                    store.add(cert?)?;
                }
            }
            if store.is_empty() {
                return Err("no trusted certificate authorities".into());
            }
            builder.with_root_certificates(store).with_no_client_auth()
        }
    };
    Ok(config)
}

pub fn additional_pin(conn: &rustls::ClientConnection, pin: &[u8; 32]) -> Result<()> {
    let leaf = conn
        .peer_certificates()
        .and_then(|c| c.first())
        .ok_or("tls_cert_missing")?;
    verify_pin(leaf, pin, None)
}

pub fn server(chain: &[u8], key: &[u8]) -> Result<ServerConfig> {
    let certs =
        CertificateDer::pem_slice_iter(chain).collect::<std::result::Result<Vec<_>, _>>()?;
    let key = PrivateKeyDer::from_pem_slice(key)?;
    Ok(
        ServerConfig::builder_with_provider(Arc::new(default_provider()))
            .with_safe_default_protocol_versions()?
            .with_no_client_auth()
            .with_single_cert(certs, key)?,
    )
}

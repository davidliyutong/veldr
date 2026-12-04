// Package tlsutil generates ephemeral Ed25519 self-signed X.509 identities and
// constructs TLS 1.3 configurations with mutual SPKI SHA-256 pinning for
// Hub <-> Node QUIC sessions.
package tlsutil

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/hex"
	"errors"
	"fmt"
	"math/big"
	"time"
)

const (
	// ALPN is the negotiated QUIC application-layer protocol identifier.
	ALPN = "agent-quic/1"
)

var (
	ErrInvalidSPKI      = errors.New("invalid SPKI SHA-256 hex digest")
	ErrInvalidCertChain = errors.New("peer must present exactly one certificate")
	ErrSPKIMismatch     = errors.New("peer SPKI SHA-256 does not match pinned digest")
)

// Identity holds an in-memory TLS certificate/key pair and its SPKI SHA-256 digest.
type Identity struct {
	Cert          tls.Certificate
	SPKISHA256    [sha256.Size]byte
	SPKISHA256Hex string
}

// GenerateIdentity creates a fresh ephemeral Ed25519 self-signed certificate in memory.
func GenerateIdentity() (*Identity, error) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return nil, fmt.Errorf("generate ed25519 key: %w", err)
	}

	serialLimit := new(big.Int).Lsh(big.NewInt(1), 128)
	serial, err := rand.Int(rand.Reader, serialLimit)
	if err != nil {
		return nil, fmt.Errorf("generate cert serial: %w", err)
	}

	now := time.Now().UTC()
	tmpl := &x509.Certificate{
		SerialNumber: serial,
		Subject: pkix.Name{
			CommonName: "agent-quic-ephemeral",
		},
		NotBefore:             now.Add(-1 * time.Hour),
		NotAfter:              now.Add(7 * 24 * time.Hour),
		KeyUsage:              x509.KeyUsageDigitalSignature,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth, x509.ExtKeyUsageClientAuth},
		BasicConstraintsValid: true,
	}

	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, pub, priv)
	if err != nil {
		return nil, fmt.Errorf("create self-signed cert: %w", err)
	}
	leaf, err := x509.ParseCertificate(der)
	if err != nil {
		return nil, fmt.Errorf("parse generated cert: %w", err)
	}

	sum := sha256.Sum256(leaf.RawSubjectPublicKeyInfo)
	return &Identity{
		Cert: tls.Certificate{
			Certificate: [][]byte{der},
			PrivateKey:  priv,
			Leaf:        leaf,
		},
		SPKISHA256:    sum,
		SPKISHA256Hex: hex.EncodeToString(sum[:]),
	}, nil
}

// IdentityFromPEM parses a PEM-encoded single-certificate identity and computes its SPKI SHA-256 digest.
func IdentityFromPEM(certPEM, keyPEM string) (*Identity, error) {
	cert, err := tls.X509KeyPair([]byte(certPEM), []byte(keyPEM))
	if err != nil {
		return nil, fmt.Errorf("parse cert/key PEM: %w", err)
	}
	if len(cert.Certificate) != 1 {
		return nil, fmt.Errorf("PEM must contain exactly one certificate, got %d", len(cert.Certificate))
	}
	leaf, err := x509.ParseCertificate(cert.Certificate[0])
	if err != nil {
		return nil, fmt.Errorf("parse PEM leaf certificate: %w", err)
	}
	cert.Leaf = leaf
	sum := sha256.Sum256(leaf.RawSubjectPublicKeyInfo)
	return &Identity{
		Cert:          cert,
		SPKISHA256:    sum,
		SPKISHA256Hex: hex.EncodeToString(sum[:]),
	}, nil
}

// ParseSPKISHA256 parses a 64-character hex-encoded SHA-256 SPKI digest.
func ParseSPKISHA256(hexStr string) ([sha256.Size]byte, error) {
	var out [sha256.Size]byte
	if len(hexStr) != sha256.Size*2 {
		return out, fmt.Errorf("%w: expected 64 hex chars, got %d", ErrInvalidSPKI, len(hexStr))
	}
	decoded, err := hex.DecodeString(hexStr)
	if err != nil {
		return out, fmt.Errorf("%w: %v", ErrInvalidSPKI, err)
	}
	copy(out[:], decoded)
	return out, nil
}

// VerifyPeerSPKI returns a TLS VerifyPeerCertificate callback that enforces
// exactly one peer certificate whose RawSubjectPublicKeyInfo SHA-256 matches
// expected in constant time.
func VerifyPeerSPKI(expected [sha256.Size]byte, onReject func(error)) func(rawCerts [][]byte, _ [][]*x509.Certificate) error {
	return func(rawCerts [][]byte, _ [][]*x509.Certificate) error {
		if len(rawCerts) != 1 {
			err := fmt.Errorf("%w: got %d", ErrInvalidCertChain, len(rawCerts))
			if onReject != nil {
				onReject(err)
			}
			return err
		}
		cert, err := x509.ParseCertificate(rawCerts[0])
		if err != nil {
			wrap := fmt.Errorf("parse peer certificate: %w", err)
			if onReject != nil {
				onReject(wrap)
			}
			return wrap
		}
		got := sha256.Sum256(cert.RawSubjectPublicKeyInfo)
		if subtle.ConstantTimeCompare(got[:], expected[:]) != 1 {
			if onReject != nil {
				onReject(ErrSPKIMismatch)
			}
			return ErrSPKIMismatch
		}
		return nil
	}
}

// ServerTLSConfig returns a TLS 1.3 server config enforcing ALPN and mutual SPKI pinning.
func ServerTLSConfig(id *Identity, expectedClientSPKI [sha256.Size]byte, onReject func(error)) *tls.Config {
	return &tls.Config{
		MinVersion:            tls.VersionTLS13,
		MaxVersion:            tls.VersionTLS13,
		NextProtos:            []string{ALPN},
		Certificates:          []tls.Certificate{id.Cert},
		ClientAuth:            tls.RequireAnyClientCert,
		VerifyPeerCertificate: VerifyPeerSPKI(expectedClientSPKI, onReject),
	}
}

// ClientTLSConfig returns a TLS 1.3 client config enforcing ALPN and mutual SPKI pinning.
func ClientTLSConfig(id *Identity, expectedServerSPKI [sha256.Size]byte, onReject func(error)) *tls.Config {
	return &tls.Config{
		MinVersion:            tls.VersionTLS13,
		MaxVersion:            tls.VersionTLS13,
		NextProtos:            []string{ALPN},
		Certificates:          []tls.Certificate{id.Cert},
		InsecureSkipVerify:    true, // Self-signed ephemeral cert; verified strictly by VerifyPeerCertificate.
		VerifyPeerCertificate: VerifyPeerSPKI(expectedServerSPKI, onReject),
	}
}

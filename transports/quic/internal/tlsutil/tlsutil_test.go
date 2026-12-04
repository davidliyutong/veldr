package tlsutil

import (
	"crypto/ed25519"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"net"
	"strings"
	"testing"
)

func TestGenerateIdentityAndPEMRoundtrip(t *testing.T) {
	id, err := GenerateIdentity()
	if err != nil {
		t.Fatalf("GenerateIdentity: %v", err)
	}
	if len(id.SPKISHA256Hex) != 64 {
		t.Fatalf("SPKISHA256Hex length = %d, want 64", len(id.SPKISHA256Hex))
	}
	if id.SPKISHA256Hex != strings.ToLower(id.SPKISHA256Hex) {
		t.Fatalf("SPKISHA256Hex not lowercase: %s", id.SPKISHA256Hex)
	}
	if id.Cert.Leaf == nil {
		t.Fatal("expected Leaf to be populated")
	}
	if _, ok := id.Cert.PrivateKey.(ed25519.PrivateKey); !ok {
		t.Fatalf("expected ed25519.PrivateKey, got %T", id.Cert.PrivateKey)
	}
	sum := sha256.Sum256(id.Cert.Leaf.RawSubjectPublicKeyInfo)
	if sum != id.SPKISHA256 {
		t.Fatal("SPKI SHA-256 mismatch")
	}

	// Verify PEM roundtrip preserves exact SPKI SHA-256.
	pkcs8, err := x509.MarshalPKCS8PrivateKey(id.Cert.PrivateKey)
	if err != nil {
		t.Fatalf("MarshalPKCS8PrivateKey: %v", err)
	}
	certPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: id.Cert.Certificate[0]})
	keyPEM := pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: pkcs8})

	parsed, err := IdentityFromPEM(string(certPEM), string(keyPEM))
	if err != nil {
		t.Fatalf("IdentityFromPEM: %v", err)
	}
	if parsed.SPKISHA256Hex != id.SPKISHA256Hex {
		t.Fatalf("PEM roundtrip SPKI mismatch: got %s want %s", parsed.SPKISHA256Hex, id.SPKISHA256Hex)
	}
}

func TestParseSPKISHA256(t *testing.T) {
	id, err := GenerateIdentity()
	if err != nil {
		t.Fatal(err)
	}

	got, err := ParseSPKISHA256(strings.ToUpper(id.SPKISHA256Hex))
	if err != nil {
		t.Fatalf("ParseSPKISHA256 uppercase: %v", err)
	}
	if got != id.SPKISHA256 {
		t.Fatal("parsed bytes mismatch")
	}

	for _, bad := range []string{"", "abcd", strings.Repeat("z", 64), id.SPKISHA256Hex + "00"} {
		if _, err := ParseSPKISHA256(bad); !errors.Is(err, ErrInvalidSPKI) {
			t.Fatalf("ParseSPKISHA256(%q) err = %v, want ErrInvalidSPKI", bad, err)
		}
	}
}

func TestMutualSPKIPinningHandshake(t *testing.T) {
	srvID, err := GenerateIdentity()
	if err != nil {
		t.Fatal(err)
	}
	cliID, err := GenerateIdentity()
	if err != nil {
		t.Fatal(err)
	}
	wrongID, err := GenerateIdentity()
	if err != nil {
		t.Fatal(err)
	}

	runHandshake := func(srvCfg, cliCfg *tls.Config) (srvErr, cliErr error) {
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatalf("net.Listen: %v", err)
		}
		defer ln.Close()

		done := make(chan error, 1)
		go func() {
			raw, err := ln.Accept()
			if err != nil {
				done <- err
				return
			}
			defer raw.Close()
			srv := tls.Server(raw, srvCfg)
			err = srv.Handshake()
			if err == nil {
				_, _ = srv.Write([]byte("ok"))
			}
			done <- err
		}()

		rawCli, err := net.Dial("tcp", ln.Addr().String())
		if err != nil {
			t.Fatalf("net.Dial: %v", err)
		}
		defer rawCli.Close()
		cli := tls.Client(rawCli, cliCfg)
		cliErr = cli.Handshake()
		if cliErr == nil {
			var ack [2]byte
			_, cliErr = cli.Read(ack[:])
		}
		srvErr = <-done
		return srvErr, cliErr
	}

	t.Run("mutual_match", func(t *testing.T) {
		srvErr, cliErr := runHandshake(
			ServerTLSConfig(srvID, cliID.SPKISHA256, nil),
			ClientTLSConfig(cliID, srvID.SPKISHA256, nil),
		)
		if srvErr != nil || cliErr != nil {
			t.Fatalf("expected mutual handshake success, got srvErr=%v cliErr=%v", srvErr, cliErr)
		}
	})

	t.Run("wrong_server_spki", func(t *testing.T) {
		srvErr, cliErr := runHandshake(
			ServerTLSConfig(srvID, cliID.SPKISHA256, nil),
			ClientTLSConfig(cliID, wrongID.SPKISHA256, nil),
		)
		if !errors.Is(cliErr, ErrSPKIMismatch) {
			t.Fatalf("expected client ErrSPKIMismatch, got cliErr=%v srvErr=%v", cliErr, srvErr)
		}
	})

	t.Run("wrong_client_spki", func(t *testing.T) {
		srvErr, cliErr := runHandshake(
			ServerTLSConfig(srvID, wrongID.SPKISHA256, nil),
			ClientTLSConfig(cliID, srvID.SPKISHA256, nil),
		)
		if !errors.Is(srvErr, ErrSPKIMismatch) {
			t.Fatalf("expected server ErrSPKIMismatch, got srvErr=%v cliErr=%v", srvErr, cliErr)
		}
	})

	t.Run("missing_client_cert", func(t *testing.T) {
		cliNoCert := ClientTLSConfig(cliID, srvID.SPKISHA256, nil)
		cliNoCert.Certificates = nil
		srvErr, cliErr := runHandshake(
			ServerTLSConfig(srvID, cliID.SPKISHA256, nil),
			cliNoCert,
		)
		if srvErr == nil {
			t.Fatalf("expected server to reject missing client cert (cliErr=%v)", cliErr)
		}
	})

	t.Run("rejects_multiple_certs", func(t *testing.T) {
		verify := VerifyPeerSPKI(srvID.SPKISHA256, nil)
		err := verify([][]byte{srvID.Cert.Certificate[0], cliID.Cert.Certificate[0]}, nil)
		if !errors.Is(err, ErrInvalidCertChain) {
			t.Fatalf("got %v, want ErrInvalidCertChain", err)
		}
		if err := verify(nil, nil); !errors.Is(err, ErrInvalidCertChain) {
			t.Fatalf("empty chain got %v, want ErrInvalidCertChain", err)
		}
	})

	_ = hex.EncodeToString(srvID.SPKISHA256[:])
}

// Package session implements the pure-Go quic-go Hub <-> Node transport session,
// including mutual SPKI TLS 1.3 pinning, internal stream-0 token authentication,
// single-use ephemeral UDP listener teardown, bidirectional stream multiplexing,
// RFC 9221 unreliable datagrams, and the stdio Runner loop.
package session

import (
	"context"
	"crypto/subtle"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"time"

	"github.com/quic-go/quic-go"
)

const (
	// DefaultAcceptTimeout is the default ephemeral UDP listener deadline.
	DefaultAcceptTimeout = 10 * time.Second

	// DefaultDialTimeout is the default QUIC dial + auth deadline.
	DefaultDialTimeout = 1500 * time.Millisecond

	// AuthHandshakeTimeout caps the internal stream-0 token exchange on the listener.
	AuthHandshakeTimeout = 2 * time.Second

	// MaxTokenBytes caps the wire auth token length to avoid unbounded allocations.
	MaxTokenBytes = 4096

	// AuthAckOK is the 1-byte server ACK written on internal stream 0 upon valid token.
	AuthAckOK byte = 0x01
)

// QUIC application and stream error codes.
const (
	AppErrNormalClose quic.ApplicationErrorCode = 0x0000
	AppErrAuthFailed  quic.ApplicationErrorCode = 0x1001

	StreamErrReset quic.StreamErrorCode = 0x2001
)

var (
	ErrInvalidToken = errors.New("invalid auth token")
	ErrAuthRejected = errors.New("auth token rejected by peer")
)

// defaultQUICConfig returns a tuned quic.Config supporting RFC 9221 datagrams,
// Connection ID roaming, high per-stream throughput, and zero incoming unistreams.
func defaultQUICConfig() *quic.Config {
	return &quic.Config{
		EnableDatagrams:                true,
		KeepAlivePeriod:                15 * time.Second,
		MaxIdleTimeout:                 60 * time.Second,
		HandshakeIdleTimeout:           5 * time.Second,
		MaxIncomingStreams:             1024,
		MaxIncomingUniStreams:          -1, // Bidirectional streams only.
		InitialStreamReceiveWindow:     1 << 20,
		MaxStreamReceiveWindow:         16 << 20,
		InitialConnectionReceiveWindow: 4 << 20,
		MaxConnectionReceiveWindow:     32 << 20,
	}
}

// validateToken validates a non-empty auth token and returns its wire bytes.
func validateToken(token string) ([]byte, error) {
	if len(token) == 0 {
		return nil, fmt.Errorf("%w: token must not be empty", ErrInvalidToken)
	}
	if len(token) > MaxTokenBytes {
		return nil, fmt.Errorf("%w: token exceeds %d bytes", ErrInvalidToken, MaxTokenBytes)
	}
	return []byte(token), nil
}

// performClientAuth opens internal control stream 0, writes [u16be len][token],
// half-closes write, and waits for the 1-byte ACK (0x01) from the listener.
func performClientAuth(ctx context.Context, conn *quic.Conn, token []byte) error {
	authCtx, cancel := context.WithTimeout(ctx, AuthHandshakeTimeout)
	defer cancel()

	stream, err := conn.OpenStreamSync(authCtx)
	if err != nil {
		return fmt.Errorf("open auth stream: %w", err)
	}
	if deadline, ok := authCtx.Deadline(); ok {
		_ = stream.SetDeadline(deadline)
	}

	payload := make([]byte, 2+len(token))
	binary.BigEndian.PutUint16(payload[0:2], uint16(len(token)))
	copy(payload[2:], token)

	if _, err := stream.Write(payload); err != nil {
		return fmt.Errorf("write auth token: %w", err)
	}
	if err := stream.Close(); err != nil {
		return fmt.Errorf("close auth stream write side: %w", err)
	}

	var ack [1]byte
	if _, err := io.ReadFull(stream, ack[:]); err != nil {
		return fmt.Errorf("%w: read auth ack: %w", ErrAuthRejected, err)
	}
	if ack[0] != AuthAckOK {
		return fmt.Errorf("%w: unexpected ack byte 0x%02x", ErrAuthRejected, ack[0])
	}
	return nil
}

// performServerAuth accepts internal control stream 0 within AuthHandshakeTimeout,
// reads [u16be len][token], verifies it in constant time, writes 0x01, and closes
// the auth stream write side.
func performServerAuth(ctx context.Context, conn *quic.Conn, expectedToken []byte) error {
	authCtx, cancel := context.WithTimeout(ctx, AuthHandshakeTimeout)
	defer cancel()

	stream, err := conn.AcceptStream(authCtx)
	if err != nil {
		return fmt.Errorf("accept auth stream: %w", err)
	}
	if stream.StreamID() != 0 {
		return fmt.Errorf("unexpected auth stream id %d (want 0)", stream.StreamID())
	}
	if deadline, ok := authCtx.Deadline(); ok {
		_ = stream.SetDeadline(deadline)
	}

	var lenBuf [2]byte
	if _, err := io.ReadFull(stream, lenBuf[:]); err != nil {
		return fmt.Errorf("read auth token length: %w", err)
	}
	tokLen := int(binary.BigEndian.Uint16(lenBuf[:]))
	if tokLen == 0 || tokLen > MaxTokenBytes {
		return fmt.Errorf("%w: invalid wire length %d", ErrInvalidToken, tokLen)
	}

	gotToken := make([]byte, tokLen)
	if _, err := io.ReadFull(stream, gotToken); err != nil {
		return fmt.Errorf("read auth token: %w", err)
	}

	if subtle.ConstantTimeCompare(gotToken, expectedToken) != 1 {
		return ErrAuthRejected
	}

	if _, err := stream.Write([]byte{AuthAckOK}); err != nil {
		return fmt.Errorf("write auth ack: %w", err)
	}
	if err := stream.Close(); err != nil {
		return fmt.Errorf("close auth stream: %w", err)
	}
	return nil
}

// Package frame implements the private binary stdio framing protocol shared
// between the TypeScript host (QuicMux) and the pure-Go quic-go transport helper.
//
// Wire layout of every frame on stdin and stdout:
//
//	[0..3]  length   : uint32be  (5 + len(body); 5 <= length <= 5 + MaxFramePayload)
//	[4]     type     : uint8     (0x01=CMD, 0x02=EVENT, 0x03=STREAM_DATA, 0x04=STREAM_FIN, 0x05=STREAM_RESET, 0x06=DATAGRAM, 0x07=STREAM_CREDIT)
//	[5..8]  streamId : uint32be  (0 for CMD/EVENT/DATAGRAM; logical u32 ID >= 1 for stream frames)
//	[9..]   body     : []byte    (UTF-8 JSON for CMD/EVENT, raw bytes for STREAM_DATA/DATAGRAM, optional UTF-8 code for STREAM_RESET, uint32be grantBytes for STREAM_CREDIT)
package frame

import (
	"bufio"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"sync"
)

const (
	// ProtocolVersion is the binary stdio protocol version reported in the ready event.
	ProtocolVersion = 1

	// LengthPrefixSize is the 4-byte big-endian frame length prefix.
	LengthPrefixSize = 4

	// HeaderSize is the fixed 5-byte header inside each length-prefixed frame (type + streamId).
	HeaderSize = 5

	// MaxFramePayload caps a single frame body to 1 MiB.
	MaxFramePayload = 1 << 20

	// MaxStreamChunk caps outbound STREAM_DATA frames emitted by the helper to 64 KiB.
	MaxStreamChunk = 64 << 10

	// StdioBufSize is the bufio reader/writer buffer size for the stdio pipe (256 KiB).
	StdioBufSize = 256 << 10

	// StreamCreditInitialBytes is the initial per-stream bidirectional pipe byte credit (4 MiB).
	StreamCreditInitialBytes uint32 = 4 << 20

	// StreamCreditMinCharge is the minimum byte credit charged per STREAM_DATA frame (1 KiB).
	// Charging at least 1 KiB per frame bounds per-stream queue node count even under tiny writes.
	StreamCreditMinCharge uint32 = 1 << 10

	// StreamCreditBatchBytes is the credit accumulation threshold before emitting STREAM_CREDIT (256 KiB).
	StreamCreditBatchBytes uint32 = 256 << 10

	// StreamCreditPayloadSize is the fixed 4-byte uint32be payload of a STREAM_CREDIT frame.
	StreamCreditPayloadSize = 4
)

// Type identifies the kind of stdio frame.
type Type uint8

const (
	TypeCmd          Type = 0x01
	TypeEvent        Type = 0x02
	TypeStreamData   Type = 0x03
	TypeStreamFin    Type = 0x04
	TypeStreamReset  Type = 0x05
	TypeDatagram     Type = 0x06
	TypeStreamCredit Type = 0x07
)

// Valid reports whether t is a defined frame type.
func (t Type) Valid() bool {
	switch t {
	case TypeCmd, TypeEvent, TypeStreamData, TypeStreamFin, TypeStreamReset, TypeDatagram, TypeStreamCredit:
		return true
	default:
		return false
	}
}

var (
	ErrFrameTooShort = errors.New("stdio frame shorter than 5-byte header")
	ErrFrameTooLarge = errors.New("stdio frame exceeds maximum size")
	ErrUnknownType   = errors.New("unknown stdio frame type")
	ErrInvalidCredit = errors.New("invalid stream credit payload")
)

var bodyBufPool = sync.Pool{
	New: func() any {
		b := make([]byte, MaxStreamChunk)
		return &b
	},
}

// GetBodyBuf returns a slice of length n, drawing from the 64 KiB sync.Pool when
// 0 < n <= MaxStreamChunk. The returned bool reports whether b came from the pool
// and should be passed to PutBodyBuf once exclusively owned processing completes.
func GetBodyBuf(n int) ([]byte, bool) {
	if n <= 0 {
		return nil, false
	}
	if n <= MaxStreamChunk {
		bp := bodyBufPool.Get().(*[]byte)
		return (*bp)[:n], true
	}
	return make([]byte, n), false
}

// PutBodyBuf returns a slice acquired from GetBodyBuf back to the pool.
func PutBodyBuf(b []byte) {
	if cap(b) != MaxStreamChunk {
		return
	}
	full := b[:MaxStreamChunk]
	bodyBufPool.Put(&full)
}

// StreamCreditCharge returns the byte credit charged for one STREAM_DATA payload
// of length n (0 for empty payloads, at least StreamCreditMinCharge otherwise).
func StreamCreditCharge(n int) uint32 {
	if n <= 0 {
		return 0
	}
	if n < int(StreamCreditMinCharge) {
		return StreamCreditMinCharge
	}
	return uint32(n)
}

// EncodeStreamCredit encodes an incremental positive byte credit grant as 4-byte big-endian.
func EncodeStreamCredit(grantBytes uint32) []byte {
	var b [StreamCreditPayloadSize]byte
	binary.BigEndian.PutUint32(b[:], grantBytes)
	return b[:]
}

// DecodeStreamCredit decodes a 4-byte big-endian STREAM_CREDIT payload.
func DecodeStreamCredit(body []byte) (uint32, error) {
	if len(body) != StreamCreditPayloadSize {
		return 0, fmt.Errorf("%w: length %d", ErrInvalidCredit, len(body))
	}
	grant := binary.BigEndian.Uint32(body)
	if grant == 0 {
		return 0, fmt.Errorf("%w: zero grant", ErrInvalidCredit)
	}
	return grant, nil
}

// Frame is a single decoded binary stdio frame.
type Frame struct {
	Type     Type
	StreamID uint32
	Body     []byte
	Pooled   bool
}

// Command is the JSON body of a TypeCmd frame (host -> helper).
type Command struct {
	Op              string  `json:"op"`
	ReqID           *uint32 `json:"reqId,omitempty"`
	Bind            string  `json:"bind,omitempty"`
	Addr            string  `json:"addr,omitempty"`
	PeerSPKISHA256  string  `json:"peerSpkiSha256,omitempty"`
	Token           string  `json:"token,omitempty"`
	AcceptTimeoutMs int     `json:"acceptTimeoutMs,omitempty"`
	TimeoutMs       int     `json:"timeoutMs,omitempty"`
	CertPEM         string  `json:"certPem,omitempty"`
	KeyPEM          string  `json:"keyPem,omitempty"`
	Reason          string  `json:"reason,omitempty"`
}

// Event is the JSON body of a TypeEvent frame (helper -> host).
type Event struct {
	Event      string  `json:"event"`
	Version    int     `json:"version,omitempty"`
	SPKISHA256 string  `json:"spkiSha256,omitempty"`
	Port       uint16  `json:"port,omitempty"`
	Addr       string  `json:"addr,omitempty"`
	RemoteAddr string  `json:"remoteAddr,omitempty"`
	Datagrams  *bool   `json:"datagrams,omitempty"`
	StreamID   uint32  `json:"streamId,omitempty"`
	Initiator  string  `json:"initiator,omitempty"`
	ReqID      *uint32 `json:"reqId,omitempty"`
	Reason     string  `json:"reason,omitempty"`
	Code       string  `json:"code,omitempty"`
	Message    string  `json:"message,omitempty"`
}

// BoolPtr returns a pointer to v for optional JSON booleans such as Event.Datagrams.
func BoolPtr(v bool) *bool { return &v }

// Uint32Ptr returns a pointer to v for optional JSON uint32s such as Event.ReqID.
func Uint32Ptr(v uint32) *uint32 { return &v }

// ReadFrame reads a single length-prefixed binary frame from r into a fresh slice.
// Returns io.EOF cleanly when r reaches EOF at a frame boundary.
func ReadFrame(r io.Reader) (Frame, error) {
	return readFrame(r, false)
}

// ReadFramePooled reads a single length-prefixed binary frame from r, using the
// internal 64 KiB sync.Pool for bodies <= MaxStreamChunk. Callers must pass
// f.Body to PutBodyBuf when f.Pooled is true and ownership ends.
func ReadFramePooled(r io.Reader) (Frame, error) {
	return readFrame(r, true)
}

func readFrame(r io.Reader, usePool bool) (Frame, error) {
	var lenBuf [LengthPrefixSize]byte
	if _, err := io.ReadFull(r, lenBuf[:]); err != nil {
		return Frame{}, err
	}
	totalLen := binary.BigEndian.Uint32(lenBuf[:])
	if totalLen < HeaderSize {
		return Frame{}, fmt.Errorf("%w: %d", ErrFrameTooShort, totalLen)
	}
	if totalLen > HeaderSize+MaxFramePayload {
		return Frame{}, fmt.Errorf("%w: %d > %d", ErrFrameTooLarge, totalLen, HeaderSize+MaxFramePayload)
	}

	var hdr [HeaderSize]byte
	if _, err := io.ReadFull(r, hdr[:]); err != nil {
		if errors.Is(err, io.EOF) {
			return Frame{}, io.ErrUnexpectedEOF
		}
		return Frame{}, err
	}

	ft := Type(hdr[0])
	if !ft.Valid() {
		return Frame{}, fmt.Errorf("%w: 0x%02x", ErrUnknownType, hdr[0])
	}

	streamID := binary.BigEndian.Uint32(hdr[1:5])
	bodyLen := totalLen - HeaderSize
	var body []byte
	var pooled bool
	if bodyLen > 0 {
		if usePool {
			body, pooled = GetBodyBuf(int(bodyLen))
		} else {
			body = make([]byte, bodyLen)
		}
		if _, err := io.ReadFull(r, body); err != nil {
			if pooled {
				PutBodyBuf(body)
			}
			if errors.Is(err, io.EOF) {
				return Frame{}, io.ErrUnexpectedEOF
			}
			return Frame{}, err
		}
	}

	return Frame{
		Type:     ft,
		StreamID: streamID,
		Body:     body,
		Pooled:   pooled,
	}, nil
}

// WriteFrame writes a single length-prefixed binary frame to w.
func WriteFrame(w io.Writer, f Frame) error {
	if !f.Type.Valid() {
		return fmt.Errorf("%w: 0x%02x", ErrUnknownType, byte(f.Type))
	}
	if len(f.Body) > MaxFramePayload {
		return fmt.Errorf("%w: %d > %d", ErrFrameTooLarge, len(f.Body), MaxFramePayload)
	}

	var prefix [LengthPrefixSize + HeaderSize]byte
	binary.BigEndian.PutUint32(prefix[0:4], uint32(HeaderSize+len(f.Body)))
	prefix[4] = byte(f.Type)
	binary.BigEndian.PutUint32(prefix[5:9], f.StreamID)

	if _, err := w.Write(prefix[:]); err != nil {
		return err
	}
	if len(f.Body) > 0 {
		if _, err := w.Write(f.Body); err != nil {
			return err
		}
	}
	return nil
}

// Writer serializes concurrent frame writes onto an underlying io.Writer.
type Writer struct {
	mu     sync.Mutex
	bw     *bufio.Writer
	closed bool
}

// NewWriter creates a thread-safe buffered frame Writer.
func NewWriter(w io.Writer) *Writer {
	return &Writer{
		bw: bufio.NewWriterSize(w, StdioBufSize),
	}
}

// Write writes and flushes a single frame.
func (fw *Writer) Write(f Frame) error {
	fw.mu.Lock()
	defer fw.mu.Unlock()
	if fw.closed {
		return io.ErrClosedPipe
	}
	if err := WriteFrame(fw.bw, f); err != nil {
		return err
	}
	return fw.bw.Flush()
}

// WriteEvent marshals ev as JSON and writes it as a TypeEvent frame on stream 0.
func (fw *Writer) WriteEvent(ev Event) error {
	body, err := json.Marshal(ev)
	if err != nil {
		return err
	}
	return fw.Write(Frame{
		Type:     TypeEvent,
		StreamID: 0,
		Body:     body,
	})
}

// WriteCommand marshals cmd as JSON and writes it as a TypeCmd frame on stream 0.
func (fw *Writer) WriteCommand(cmd Command) error {
	body, err := json.Marshal(cmd)
	if err != nil {
		return err
	}
	return fw.Write(Frame{
		Type:     TypeCmd,
		StreamID: 0,
		Body:     body,
	})
}

// WriteStreamData writes raw stream payload bytes, chunking payloads larger than
// MaxStreamChunk into <= 64 KiB STREAM_DATA frames.
func (fw *Writer) WriteStreamData(streamID uint32, data []byte) error {
	if len(data) == 0 {
		return nil
	}
	for len(data) > 0 {
		chunk := data
		if len(chunk) > MaxStreamChunk {
			chunk = data[:MaxStreamChunk]
		}
		if err := fw.Write(Frame{
			Type:     TypeStreamData,
			StreamID: streamID,
			Body:     chunk,
		}); err != nil {
			return err
		}
		data = data[len(chunk):]
	}
	return nil
}

// WriteStreamFin writes a STREAM_FIN frame with an empty body for streamID.
func (fw *Writer) WriteStreamFin(streamID uint32) error {
	return fw.Write(Frame{
		Type:     TypeStreamFin,
		StreamID: streamID,
	})
}

// WriteStreamReset writes a STREAM_RESET frame with an optional short UTF-8 error code.
func (fw *Writer) WriteStreamReset(streamID uint32, code string) error {
	var body []byte
	if code != "" {
		body = []byte(code)
	}
	return fw.Write(Frame{
		Type:     TypeStreamReset,
		StreamID: streamID,
		Body:     body,
	})
}

// WriteStreamCredit writes a STREAM_CREDIT frame granting grantBytes to streamID.
func (fw *Writer) WriteStreamCredit(streamID, grantBytes uint32) error {
	if grantBytes == 0 {
		return ErrInvalidCredit
	}
	return fw.Write(Frame{
		Type:     TypeStreamCredit,
		StreamID: streamID,
		Body:     EncodeStreamCredit(grantBytes),
	})
}

// WriteDatagram writes a raw RFC 9221 datagram frame on stream 0.
func (fw *Writer) WriteDatagram(data []byte) error {
	return fw.Write(Frame{
		Type:     TypeDatagram,
		StreamID: 0,
		Body:     data,
	})
}

// Close marks the Writer closed so future writes return io.ErrClosedPipe.
func (fw *Writer) Close() {
	fw.mu.Lock()
	defer fw.mu.Unlock()
	fw.closed = true
}

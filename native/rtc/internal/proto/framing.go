// Package proto implements the private binary stdio framing protocol shared
// between the Hub/Electron TypeScript process and the Go/Pion WebRTC L0
// transport helper.
//
// Wire layout of every frame on stdin and stdout:
//
//	[0..3]  length : uint32be  (byte length of header + body; 6 <= length <= MaxFramePayload+6)
//	[4]     type   : uint8     (FrameCmd | FrameEvent | FrameData | FramePause | FrameDrain | FrameCredit)
//	[5]     lane   : uint8     (0=control, 1=events, 2=bulk, 3=media)
//	[6..9]  sid    : uint32be  (session id; 0 for process-level control frames)
//	[10..]  body   : []byte    (UTF-8 JSON for Cmd/Event, raw bytes for Data, uint64be for Pause/Drain, uint32be for Credit)
package proto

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
	// ProtocolVersion is the binary stdio framing protocol version.
	ProtocolVersion = 1

	// LengthPrefixSize is the 4-byte big-endian frame length prefix.
	LengthPrefixSize = 4

	// HeaderSize is the fixed 6-byte header inside each length-prefixed frame.
	HeaderSize = 6

	// MaxFramePayload caps a single frame body to 1 MiB.
	MaxFramePayload = 1 << 20

	// MinMaxMessage is the minimum SCTP maxMessageSize required by hublink L0 (64 KiB).
	MinMaxMessage = 65536

	// DefaultMaxMessageCap caps reported SCTP maxMessageSize so single L0 messages
	// always fit comfortably inside stdio framing limits.
	DefaultMaxMessageCap = 262144

	// StdioBufSize is the bufio reader/writer buffer size (256 KiB) so full 64 KiB+
	// DataChannel frames never overflow a 64 KiB stdio buffer into double syscalls.
	StdioBufSize = 256 << 10

	// CreditBodySize is the fixed 4-byte uint32be grant payload for FrameCredit.
	CreditBodySize = 4
)

// FrameType identifies the kind of stdio frame.
type FrameType uint8

const (
	FrameCmd    FrameType = 0x01
	FrameEvent  FrameType = 0x02
	FrameData   FrameType = 0x03
	FramePause  FrameType = 0x04
	FrameDrain  FrameType = 0x05
	FrameCredit FrameType = 0x06
)

// LaneID identifies one of the four WebRTC DataChannels.
type LaneID uint8

const (
	LaneControl LaneID = 0
	LaneEvents  LaneID = 1
	LaneBulk    LaneID = 2
	LaneMedia   LaneID = 3
)

// CoreLaneCount is the number of ordered reliable hublink lanes (control, events, bulk).
const CoreLaneCount = 3

// TotalLaneCount includes the optional unordered unreliable media lane.
const TotalLaneCount = 4

// LaneName returns the canonical DataChannel label for a lane ID.
func LaneName(id LaneID) (string, bool) {
	switch id {
	case LaneControl:
		return "control", true
	case LaneEvents:
		return "events", true
	case LaneBulk:
		return "bulk", true
	case LaneMedia:
		return "media", true
	default:
		return "", false
	}
}

// ParseLane maps a DataChannel label to its LaneID.
func ParseLane(label string) (LaneID, bool) {
	switch label {
	case "control":
		return LaneControl, true
	case "events":
		return LaneEvents, true
	case "bulk":
		return LaneBulk, true
	case "media":
		return LaneMedia, true
	default:
		return 0, false
	}
}

// IsValidLane reports whether id is one of the 4 defined lanes.
func IsValidLane(id LaneID) bool {
	return id <= LaneMedia
}

var (
	ErrFrameTooShort = errors.New("stdio frame shorter than 6-byte header")
	ErrFrameTooLarge = errors.New("stdio frame exceeds maximum size")
	ErrUnknownType   = errors.New("unknown stdio frame type")
	ErrInvalidLane   = errors.New("invalid lane id")
	ErrInvalidCredit = errors.New("invalid credit body")
)

// Frame is a single decoded binary stdio frame.
type Frame struct {
	Type FrameType
	Lane LaneID
	SID  uint32
	Body []byte
}

// ICEServer mirrors RTCIceServer JSON passed in init commands.
type ICEServer struct {
	URLs       []string `json:"urls"`
	Username   string   `json:"username,omitempty"`
	Credential string   `json:"credential,omitempty"`
}

// Command is the JSON payload of a FrameCmd frame (host -> helper).
type Command struct {
	Op               string      `json:"op"`
	Role             string      `json:"role,omitempty"`
	ICEServers       []ICEServer `json:"iceServers,omitempty"`
	HighWaterMark    uint64      `json:"highWaterMark,omitempty"`
	LowWaterMark     uint64      `json:"lowWaterMark,omitempty"`
	InboundCredit    uint64      `json:"inboundCredit,omitempty"`
	MaxMessageSize   uint32      `json:"maxMessageSize,omitempty"`
	MaxMessageCap    uint32      `json:"maxMessageCap,omitempty"`
	EnableMedia      *bool       `json:"enableMedia,omitempty"`
	IncludeLoopback  bool        `json:"includeLoopback,omitempty"`
	Type             string      `json:"type,omitempty"`
	SDP              string      `json:"sdp,omitempty"`
	ICERestart       bool        `json:"iceRestart,omitempty"`
	Candidate        string      `json:"candidate,omitempty"`
	SDPMid           *string     `json:"sdpMid,omitempty"`
	SDPMLineIndex    *uint16     `json:"sdpMLineIndex,omitempty"`
	UsernameFragment *string     `json:"usernameFragment,omitempty"`
	Reason           string      `json:"reason,omitempty"`
}

// Event is the JSON payload of a FrameEvent frame (helper -> host).
type Event struct {
	Op                 string   `json:"op"`
	Protocol           int      `json:"protocol,omitempty"`
	Version            string   `json:"version,omitempty"`
	MaxFrame           int      `json:"maxFrame,omitempty"`
	Type               string   `json:"type,omitempty"`
	SDP                string   `json:"sdp,omitempty"`
	ICERestart         bool     `json:"iceRestart,omitempty"`
	Candidate          string   `json:"candidate,omitempty"`
	SDPMid             *string  `json:"sdpMid,omitempty"`
	SDPMLineIndex      *uint16  `json:"sdpMLineIndex,omitempty"`
	UsernameFragment   *string  `json:"usernameFragment,omitempty"`
	ConnectionState    string   `json:"connectionState,omitempty"`
	ICEConnectionState string   `json:"iceConnectionState,omitempty"`
	ICEGatheringState  string   `json:"iceGatheringState,omitempty"`
	MaxMessage         uint32   `json:"maxMessage,omitempty"`
	Lanes              []string `json:"lanes,omitempty"`
	Lane               string   `json:"lane,omitempty"`
	Media              bool     `json:"media,omitempty"`
	Phase              string   `json:"phase,omitempty"`
	Generation         uint32   `json:"generation,omitempty"`
	Reason             string   `json:"reason,omitempty"`
	Code               string   `json:"code,omitempty"`
	Message            string   `json:"message,omitempty"`
	OpRef              string   `json:"opRef,omitempty"`
}

// EncodeBackpressureBody encodes a uint64 bufferedAmount into an 8-byte big-endian slice.
func EncodeBackpressureBody(buffered uint64) []byte {
	var buf [8]byte
	binary.BigEndian.PutUint64(buf[:], buffered)
	return buf[:]
}

// DecodeBackpressureBody decodes an 8-byte big-endian bufferedAmount (or 0 if empty).
func DecodeBackpressureBody(body []byte) (uint64, error) {
	if len(body) == 0 {
		return 0, nil
	}
	if len(body) != 8 {
		return 0, fmt.Errorf("invalid backpressure body length: %d", len(body))
	}
	return binary.BigEndian.Uint64(body), nil
}

// EncodeCreditBody encodes a uint32 byte credit grant into a 4-byte big-endian slice.
func EncodeCreditBody(grantBytes uint32) []byte {
	var buf [CreditBodySize]byte
	binary.BigEndian.PutUint32(buf[:], grantBytes)
	return buf[:]
}

// DecodeCreditBody decodes a 4-byte big-endian positive byte credit grant.
func DecodeCreditBody(body []byte) (uint32, error) {
	if len(body) != CreditBodySize {
		return 0, fmt.Errorf("%w: expected %d bytes, got %d", ErrInvalidCredit, CreditBodySize, len(body))
	}
	grant := binary.BigEndian.Uint32(body)
	if grant == 0 {
		return 0, fmt.Errorf("%w: grant must be > 0", ErrInvalidCredit)
	}
	return grant, nil
}

// ReadFrame reads a single length-prefixed binary frame from r.
// Returns io.EOF cleanly when r reaches EOF at a frame boundary.
func ReadFrame(r io.Reader) (Frame, error) {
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

	ft := FrameType(hdr[0])
	switch ft {
	case FrameCmd, FrameEvent, FrameData, FramePause, FrameDrain, FrameCredit:
	default:
		return Frame{}, fmt.Errorf("%w: 0x%02x", ErrUnknownType, hdr[0])
	}

	lane := LaneID(hdr[1])
	if (ft == FrameData || ft == FramePause || ft == FrameDrain || ft == FrameCredit) && !IsValidLane(lane) {
		return Frame{}, fmt.Errorf("%w: %d", ErrInvalidLane, lane)
	}

	sid := binary.BigEndian.Uint32(hdr[2:6])
	bodyLen := totalLen - HeaderSize
	var body []byte
	if bodyLen > 0 {
		body = make([]byte, bodyLen)
		if _, err := io.ReadFull(r, body); err != nil {
			if errors.Is(err, io.EOF) {
				return Frame{}, io.ErrUnexpectedEOF
			}
			return Frame{}, err
		}
	}

	return Frame{
		Type: ft,
		Lane: lane,
		SID:  sid,
		Body: body,
	}, nil
}

// WriteFrame writes a single length-prefixed binary frame to w.
func WriteFrame(w io.Writer, f Frame) error {
	if len(f.Body) > MaxFramePayload {
		return fmt.Errorf("%w: %d > %d", ErrFrameTooLarge, len(f.Body), MaxFramePayload)
	}
	var prefix [LengthPrefixSize + HeaderSize]byte
	binary.BigEndian.PutUint32(prefix[0:4], uint32(HeaderSize+len(f.Body)))
	prefix[4] = byte(f.Type)
	prefix[5] = byte(f.Lane)
	binary.BigEndian.PutUint32(prefix[6:10], f.SID)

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

// FrameWriter serializes concurrent frame writes onto an underlying io.Writer.
type FrameWriter struct {
	mu     sync.Mutex
	bw     *bufio.Writer
	closed bool
}

// NewFrameWriter creates a thread-safe buffered FrameWriter.
func NewFrameWriter(w io.Writer) *FrameWriter {
	return &FrameWriter{
		bw: bufio.NewWriterSize(w, StdioBufSize),
	}
}

// Write writes and flushes a single frame.
func (fw *FrameWriter) Write(f Frame) error {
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

// WriteEvent marshals ev as JSON and writes it as a FrameEvent.
func (fw *FrameWriter) WriteEvent(sid uint32, ev Event) error {
	body, err := json.Marshal(ev)
	if err != nil {
		return err
	}
	return fw.Write(Frame{
		Type: FrameEvent,
		Lane: 0,
		SID:  sid,
		Body: body,
	})
}

// WriteCommand marshals cmd as JSON and writes it as a FrameCmd.
func (fw *FrameWriter) WriteCommand(sid uint32, cmd Command) error {
	body, err := json.Marshal(cmd)
	if err != nil {
		return err
	}
	return fw.Write(Frame{
		Type: FrameCmd,
		Lane: 0,
		SID:  sid,
		Body: body,
	})
}

// WriteData writes a raw binary L0 payload on the given session and lane.
func (fw *FrameWriter) WriteData(sid uint32, lane LaneID, payload []byte) error {
	return fw.Write(Frame{
		Type: FrameData,
		Lane: lane,
		SID:  sid,
		Body: payload,
	})
}

// WritePause writes a backpressure pause notification for a lane.
func (fw *FrameWriter) WritePause(sid uint32, lane LaneID, buffered uint64) error {
	return fw.Write(Frame{
		Type: FramePause,
		Lane: lane,
		SID:  sid,
		Body: EncodeBackpressureBody(buffered),
	})
}

// WriteDrain writes a backpressure drain notification for a lane.
func (fw *FrameWriter) WriteDrain(sid uint32, lane LaneID, buffered uint64) error {
	return fw.Write(Frame{
		Type: FrameDrain,
		Lane: lane,
		SID:  sid,
		Body: EncodeBackpressureBody(buffered),
	})
}

// WriteCredit writes a per-(sid, lane) byte credit grant frame.
func (fw *FrameWriter) WriteCredit(sid uint32, lane LaneID, grantBytes uint32) error {
	if grantBytes == 0 {
		return nil
	}
	return fw.Write(Frame{
		Type: FrameCredit,
		Lane: lane,
		SID:  sid,
		Body: EncodeCreditBody(grantBytes),
	})
}

// Close marks the FrameWriter closed so future writes return io.ErrClosedPipe.
func (fw *FrameWriter) Close() {
	fw.mu.Lock()
	defer fw.mu.Unlock()
	fw.closed = true
}

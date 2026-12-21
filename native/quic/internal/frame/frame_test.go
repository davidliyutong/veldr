package frame

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"sync"
	"testing"
)

func TestFrameRoundtripAllTypes(t *testing.T) {
	frames := []Frame{
		{Type: TypeCmd, StreamID: 0, Body: []byte(`{"op":"openStream","reqId":1}`)},
		{Type: TypeEvent, StreamID: 0, Body: []byte(`{"event":"ready","version":1,"spkiSha256":"00"}`)},
		{Type: TypeStreamData, StreamID: 1, Body: []byte{0, 1, 2, 3, 255}},
		{Type: TypeStreamData, StreamID: 42, Body: bytes.Repeat([]byte("Q"), MaxStreamChunk)},
		{Type: TypeStreamFin, StreamID: 42, Body: nil},
		{Type: TypeStreamReset, StreamID: 43, Body: []byte("reset:1")},
		{Type: TypeStreamReset, StreamID: 44, Body: nil},
		{Type: TypeStreamCredit, StreamID: 42, Body: EncodeStreamCredit(256 << 10)},
	}

	var buf bytes.Buffer
	for _, f := range frames {
		if err := WriteFrame(&buf, f); err != nil {
			t.Fatalf("WriteFrame(0x%02x) error: %v", byte(f.Type), err)
		}
	}

	for i, want := range frames {
		got, err := ReadFrame(&buf)
		if err != nil {
			t.Fatalf("frame %d ReadFrame error: %v", i, err)
		}
		if got.Type != want.Type || got.StreamID != want.StreamID {
			t.Fatalf("frame %d header mismatch: got (0x%02x,%d) want (0x%02x,%d)",
				i, byte(got.Type), got.StreamID, byte(want.Type), want.StreamID)
		}
		if !bytes.Equal(got.Body, want.Body) {
			t.Fatalf("frame %d body mismatch: got len %d want len %d", i, len(got.Body), len(want.Body))
		}
	}

	if _, err := ReadFrame(&buf); !errors.Is(err, io.EOF) {
		t.Fatalf("expected io.EOF at frame boundary, got %v", err)
	}
}

func TestWirePrefixExactLayout(t *testing.T) {
	var buf bytes.Buffer
	body := []byte("hello")
	if err := WriteFrame(&buf, Frame{Type: TypeStreamData, StreamID: 0x01020304, Body: body}); err != nil {
		t.Fatalf("WriteFrame: %v", err)
	}
	raw := buf.Bytes()
	if len(raw) != 9+len(body) {
		t.Fatalf("wire length = %d, want %d", len(raw), 9+len(body))
	}
	if gotLen := binary.BigEndian.Uint32(raw[0:4]); gotLen != uint32(5+len(body)) {
		t.Fatalf("length prefix = %d, want %d", gotLen, 5+len(body))
	}
	if raw[4] != byte(TypeStreamData) {
		t.Fatalf("type byte = 0x%02x, want 0x%02x", raw[4], byte(TypeStreamData))
	}
	if gotSID := binary.BigEndian.Uint32(raw[5:9]); gotSID != 0x01020304 {
		t.Fatalf("streamId = 0x%08x, want 0x01020304", gotSID)
	}
	if !bytes.Equal(raw[9:], body) {
		t.Fatalf("body = %q, want %q", raw[9:], body)
	}
}

func TestReadFrameRejectsMalformed(t *testing.T) {
	cases := []struct {
		name    string
		wire    []byte
		wantErr error
	}{
		{
			name: "too_short",
			wire: func() []byte {
				b := make([]byte, 4)
				binary.BigEndian.PutUint32(b, 4)
				return b
			}(),
			wantErr: ErrFrameTooShort,
		},
		{
			name: "too_large",
			wire: func() []byte {
				b := make([]byte, 4)
				binary.BigEndian.PutUint32(b, HeaderSize+MaxFramePayload+1)
				return b
			}(),
			wantErr: ErrFrameTooLarge,
		},
		{
			name: "unused_type_0x06",
			wire: func() []byte {
				b := make([]byte, 9)
				binary.BigEndian.PutUint32(b[0:4], HeaderSize)
				b[4] = 0x06
				return b
			}(),
			wantErr: ErrUnknownType,
		},
		{
			name: "unknown_type",
			wire: func() []byte {
				b := make([]byte, 9)
				binary.BigEndian.PutUint32(b[0:4], HeaderSize)
				b[4] = 0x7f
				return b
			}(),
			wantErr: ErrUnknownType,
		},
		{
			name: "truncated_header",
			wire: func() []byte {
				b := make([]byte, 7)
				binary.BigEndian.PutUint32(b[0:4], HeaderSize)
				b[4] = byte(TypeCmd)
				return b
			}(),
			wantErr: io.ErrUnexpectedEOF,
		},
		{
			name: "truncated_body",
			wire: func() []byte {
				b := make([]byte, 12)
				binary.BigEndian.PutUint32(b[0:4], HeaderSize+10)
				b[4] = byte(TypeStreamData)
				binary.BigEndian.PutUint32(b[5:9], 1)
				return b
			}(),
			wantErr: io.ErrUnexpectedEOF,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := ReadFrame(bytes.NewReader(tc.wire))
			if !errors.Is(err, tc.wantErr) {
				t.Fatalf("got error %v, want %v", err, tc.wantErr)
			}
		})
	}
}

func TestWriteFrameRejectsOversizedAndUnknown(t *testing.T) {
	var buf bytes.Buffer
	if err := WriteFrame(&buf, Frame{Type: TypeStreamData, StreamID: 1, Body: make([]byte, MaxFramePayload+1)}); !errors.Is(err, ErrFrameTooLarge) {
		t.Fatalf("oversized write err = %v, want ErrFrameTooLarge", err)
	}
	if err := WriteFrame(&buf, Frame{Type: Type(0x06), StreamID: 0}); !errors.Is(err, ErrUnknownType) {
		t.Fatalf("unused type 0x06 write err = %v, want ErrUnknownType", err)
	}
	if err := WriteFrame(&buf, Frame{Type: Type(0x99), StreamID: 0}); !errors.Is(err, ErrUnknownType) {
		t.Fatalf("unknown type write err = %v, want ErrUnknownType", err)
	}
}

func TestWriterChunkingAndEventJSON(t *testing.T) {
	var buf bytes.Buffer
	w := NewWriter(&buf)

	// Verify connected event JSON marshaling.
	if err := w.WriteEvent(Event{
		Event:      "connected",
		RemoteAddr: "127.0.0.1:4433",
	}); err != nil {
		t.Fatalf("WriteEvent: %v", err)
	}
	f, err := ReadFrame(&buf)
	if err != nil {
		t.Fatalf("ReadFrame: %v", err)
	}
	var raw map[string]any
	if err := json.Unmarshal(f.Body, &raw); err != nil {
		t.Fatalf("json.Unmarshal: %v", err)
	}
	if raw["event"] != "connected" || raw["remoteAddr"] != "127.0.0.1:4433" {
		t.Fatalf("unexpected connected JSON: %s", string(f.Body))
	}

	// Verify WriteStreamData splits > 64 KiB into <= 64 KiB chunks.
	big := bytes.Repeat([]byte("X"), MaxStreamChunk*2+123)
	if err := w.WriteStreamData(7, big); err != nil {
		t.Fatalf("WriteStreamData: %v", err)
	}
	var reassembled []byte
	chunks := 0
	for {
		fr, err := ReadFrame(&buf)
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			t.Fatalf("ReadFrame chunk %d: %v", chunks, err)
		}
		if fr.Type != TypeStreamData || fr.StreamID != 7 {
			t.Fatalf("unexpected chunk header: %+v", fr)
		}
		if len(fr.Body) > MaxStreamChunk {
			t.Fatalf("chunk %d exceeded MaxStreamChunk: %d", chunks, len(fr.Body))
		}
		reassembled = append(reassembled, fr.Body...)
		chunks++
	}
	if chunks != 3 || !bytes.Equal(reassembled, big) {
		t.Fatalf("chunks=%d reassembled=%d want 3 and %d", chunks, len(reassembled), len(big))
	}

	w.Close()
	if err := w.WriteStreamFin(7); !errors.Is(err, io.ErrClosedPipe) {
		t.Fatalf("write after Close = %v, want io.ErrClosedPipe", err)
	}
}

func TestWriterConcurrentSafety(t *testing.T) {
	var buf bytes.Buffer
	fw := NewWriter(&buf)

	const goroutines = 8
	const perG = 25
	var wg sync.WaitGroup
	for g := range goroutines {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for j := range perG {
				payload := []byte{byte(id), byte(j)}
				if err := fw.WriteStreamData(uint32(id+1), payload); err != nil {
					t.Errorf("WriteStreamData error: %v", err)
				}
			}
		}(g)
	}
	wg.Wait()

	count := 0
	for {
		f, err := ReadFrame(&buf)
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			t.Fatalf("corrupted frame after %d frames: %v", count, err)
		}
		if f.Type != TypeStreamData || len(f.Body) != 2 {
			t.Fatalf("unexpected frame %+v", f)
		}
		count++
	}
	if count != goroutines*perG {
		t.Fatalf("read %d frames, want %d", count, goroutines*perG)
	}
}

func TestStreamCreditCodecAndCharge(t *testing.T) {
	if got := StreamCreditCharge(0); got != 0 {
		t.Fatalf("StreamCreditCharge(0) = %d, want 0", got)
	}
	if got := StreamCreditCharge(1); got != StreamCreditMinCharge {
		t.Fatalf("StreamCreditCharge(1) = %d, want %d", got, StreamCreditMinCharge)
	}
	if got := StreamCreditCharge(512); got != StreamCreditMinCharge {
		t.Fatalf("StreamCreditCharge(512) = %d, want %d", got, StreamCreditMinCharge)
	}
	if got := StreamCreditCharge(4096); got != 4096 {
		t.Fatalf("StreamCreditCharge(4096) = %d, want 4096", got)
	}

	var buf bytes.Buffer
	fw := NewWriter(&buf)
	if err := fw.WriteStreamCredit(9, 262144); err != nil {
		t.Fatalf("WriteStreamCredit: %v", err)
	}
	f, err := ReadFramePooled(&buf)
	if err != nil {
		t.Fatalf("ReadFramePooled: %v", err)
	}
	if !f.Pooled {
		t.Fatalf("expected pooled body for 4-byte STREAM_CREDIT frame")
	}
	defer PutBodyBuf(f.Body)
	if f.Type != TypeStreamCredit || f.StreamID != 9 {
		t.Fatalf("unexpected header: %+v", f)
	}
	grant, err := DecodeStreamCredit(f.Body)
	if err != nil || grant != 262144 {
		t.Fatalf("DecodeStreamCredit = (%d, %v), want (262144, nil)", grant, err)
	}
	if _, err := DecodeStreamCredit([]byte{0, 0, 0, 0}); !errors.Is(err, ErrInvalidCredit) {
		t.Fatalf("zero grant error = %v, want ErrInvalidCredit", err)
	}
	if _, err := DecodeStreamCredit([]byte{1, 2}); !errors.Is(err, ErrInvalidCredit) {
		t.Fatalf("short grant error = %v, want ErrInvalidCredit", err)
	}
}

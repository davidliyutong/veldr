package proto

import (
	"bytes"
	"encoding/binary"
	"errors"
	"io"
	"sync"
	"testing"
)

func TestFrameRoundtripAllTypes(t *testing.T) {
	frames := []Frame{
		{Type: FrameCmd, Lane: 0, SID: 1, Body: []byte(`{"op":"init","role":"offerer"}`)},
		{Type: FrameEvent, Lane: 0, SID: 0, Body: []byte(`{"op":"ready","protocol":1}`)},
		{Type: FrameData, Lane: LaneControl, SID: 7, Body: []byte{0, 1, 2, 3, 255}},
		{Type: FrameData, Lane: LaneEvents, SID: 7, Body: nil},
		{Type: FrameData, Lane: LaneBulk, SID: 7, Body: bytes.Repeat([]byte("A"), 65536)},
		{Type: FrameData, Lane: LaneMedia, SID: 7, Body: []byte("video-keyframe")},
		{Type: FramePause, Lane: LaneBulk, SID: 7, Body: EncodeBackpressureBody(1048576)},
		{Type: FrameDrain, Lane: LaneBulk, SID: 7, Body: EncodeBackpressureBody(16384)},
		{Type: FrameCredit, Lane: LaneBulk, SID: 7, Body: EncodeCreditBody(262144)},
	}

	var buf bytes.Buffer
	for _, f := range frames {
		if err := WriteFrame(&buf, f); err != nil {
			t.Fatalf("WriteFrame(%+v) error: %v", f.Type, err)
		}
	}

	for i, want := range frames {
		got, err := ReadFrame(&buf)
		if err != nil {
			t.Fatalf("frame %d ReadFrame error: %v", i, err)
		}
		if got.Type != want.Type || got.Lane != want.Lane || got.SID != want.SID {
			t.Fatalf("frame %d header mismatch: got (%v,%v,%d) want (%v,%v,%d)",
				i, got.Type, got.Lane, got.SID, want.Type, want.Lane, want.SID)
		}
		if !bytes.Equal(got.Body, want.Body) {
			t.Fatalf("frame %d body mismatch: got len %d want len %d", i, len(got.Body), len(want.Body))
		}
	}

	// Clean EOF at frame boundary.
	if _, err := ReadFrame(&buf); !errors.Is(err, io.EOF) {
		t.Fatalf("expected io.EOF at boundary, got %v", err)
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
				binary.BigEndian.PutUint32(b, 5)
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
			name: "unknown_type",
			wire: func() []byte {
				b := make([]byte, 10)
				binary.BigEndian.PutUint32(b[0:4], HeaderSize)
				b[4] = 0x7f
				return b
			}(),
			wantErr: ErrUnknownType,
		},
		{
			name: "invalid_lane",
			wire: func() []byte {
				b := make([]byte, 10)
				binary.BigEndian.PutUint32(b[0:4], HeaderSize)
				b[4] = byte(FrameData)
				b[5] = 4 // only 0..3 are valid
				return b
			}(),
			wantErr: ErrInvalidLane,
		},
		{
			name: "invalid_credit_lane",
			wire: func() []byte {
				b := make([]byte, 14)
				binary.BigEndian.PutUint32(b[0:4], HeaderSize+CreditBodySize)
				b[4] = byte(FrameCredit)
				b[5] = 4 // only 0..3 are valid
				binary.BigEndian.PutUint32(b[10:14], 1024)
				return b
			}(),
			wantErr: ErrInvalidLane,
		},
		{
			name: "truncated_body",
			wire: func() []byte {
				b := make([]byte, 12)
				binary.BigEndian.PutUint32(b[0:4], HeaderSize+10)
				b[4] = byte(FrameData)
				b[5] = byte(LaneControl)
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

func TestLaneHelpers(t *testing.T) {
	want := []struct {
		id   LaneID
		name string
	}{
		{LaneControl, "control"},
		{LaneEvents, "events"},
		{LaneBulk, "bulk"},
		{LaneMedia, "media"},
	}
	for _, w := range want {
		name, ok := LaneName(w.id)
		if !ok || name != w.name {
			t.Fatalf("LaneName(%d) = (%q, %v), want (%q, true)", w.id, name, ok, w.name)
		}
		id, ok := ParseLane(w.name)
		if !ok || id != w.id {
			t.Fatalf("ParseLane(%q) = (%d, %v), want (%d, true)", w.name, id, ok, w.id)
		}
		if !IsValidLane(w.id) {
			t.Fatalf("IsValidLane(%d) = false", w.id)
		}
	}
	if _, ok := LaneName(4); ok {
		t.Fatal("expected LaneName(4) to fail")
	}
	if _, ok := ParseLane("unknown"); ok {
		t.Fatal("expected ParseLane(unknown) to fail")
	}
}

func TestBackpressureBodyCodec(t *testing.T) {
	const sample uint64 = 123456789
	encoded := EncodeBackpressureBody(sample)
	got, err := DecodeBackpressureBody(encoded)
	if err != nil || got != sample {
		t.Fatalf("DecodeBackpressureBody = (%d, %v), want (%d, nil)", got, err, sample)
	}
	if got0, err := DecodeBackpressureBody(nil); err != nil || got0 != 0 {
		t.Fatalf("empty body decode = (%d, %v), want (0, nil)", got0, err)
	}
	if _, err := DecodeBackpressureBody([]byte{1, 2, 3}); err == nil {
		t.Fatal("expected error for malformed 3-byte backpressure body")
	}
}

func TestCreditBodyCodec(t *testing.T) {
	const sample uint32 = 262144
	encoded := EncodeCreditBody(sample)
	got, err := DecodeCreditBody(encoded)
	if err != nil || got != sample {
		t.Fatalf("DecodeCreditBody = (%d, %v), want (%d, nil)", got, err, sample)
	}
	if _, err := DecodeCreditBody(EncodeCreditBody(0)); !errors.Is(err, ErrInvalidCredit) {
		t.Fatalf("expected ErrInvalidCredit for zero grant, got %v", err)
	}
	if _, err := DecodeCreditBody([]byte{1, 2, 3}); !errors.Is(err, ErrInvalidCredit) {
		t.Fatalf("expected ErrInvalidCredit for 3-byte body, got %v", err)
	}

	var buf bytes.Buffer
	fw := NewFrameWriter(&buf)
	if err := fw.WriteCredit(9, LaneBulk, sample); err != nil {
		t.Fatalf("WriteCredit error: %v", err)
	}
	f, err := ReadFrame(&buf)
	if err != nil {
		t.Fatalf("ReadFrame after WriteCredit: %v", err)
	}
	if f.Type != FrameCredit || f.Lane != LaneBulk || f.SID != 9 {
		t.Fatalf("unexpected credit frame header: %+v", f)
	}
	got2, err := DecodeCreditBody(f.Body)
	if err != nil || got2 != sample {
		t.Fatalf("decoded WriteCredit body = (%d, %v), want (%d, nil)", got2, err, sample)
	}
}

func TestFrameWriterConcurrentSafety(t *testing.T) {
	var buf bytes.Buffer
	fw := NewFrameWriter(&buf)

	const goroutines = 8
	const perG = 25
	var wg sync.WaitGroup
	for g := range goroutines {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for j := range perG {
				payload := []byte{byte(id), byte(j)}
				if err := fw.WriteData(uint32(id+1), LaneID(j%4), payload); err != nil {
					t.Errorf("WriteData error: %v", err)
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
		if f.Type != FrameData || len(f.Body) != 2 {
			t.Fatalf("unexpected frame %+v", f)
		}
		count++
	}
	if count != goroutines*perG {
		t.Fatalf("read %d frames, want %d", count, goroutines*perG)
	}
}

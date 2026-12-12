package stdio

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"testing"
	"time"

	"native/rtc/internal/proto"
)

type pipeSide struct {
	inW    *io.PipeWriter
	outR   *io.PipeReader
	fw     *proto.FrameWriter
	doneCh chan error
	exited chan struct{}
	frames chan proto.Frame
}

func startRunner(t *testing.T, ctx context.Context, opts Options) (*pipeSide, *Runner) {
	t.Helper()
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	opts.LogWriter = io.Discard
	r := NewRunner(inR, outW, opts)

	side := &pipeSide{
		inW:    inW,
		outR:   outR,
		fw:     proto.NewFrameWriter(inW),
		doneCh: make(chan error, 1),
		exited: make(chan struct{}),
		frames: make(chan proto.Frame, 256),
	}

	go func() {
		err := r.Run(ctx)
		_ = outW.Close()
		side.doneCh <- err
		close(side.exited)
	}()

	go func() {
		defer close(side.frames)
		for {
			f, err := proto.ReadFrame(outR)
			if err != nil {
				return
			}
			side.frames <- f
		}
	}()

	t.Cleanup(func() {
		_ = inW.Close()
		_ = outR.Close()
		select {
		case <-side.exited:
		case <-time.After(5 * time.Second):
		}
	})

	return side, r
}

func decodeEvent(t *testing.T, f proto.Frame) proto.Event {
	t.Helper()
	var ev proto.Event
	if err := json.Unmarshal(f.Body, &ev); err != nil {
		t.Fatalf("unmarshal event: %v (body=%q)", err, string(f.Body))
	}
	return ev
}

func TestStdioRunnerEndToEndLoopbackAndICERestart(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	offerer, _ := startRunner(t, ctx, Options{AllowLoopback: true})
	answerer, _ := startRunner(t, ctx, Options{AllowLoopback: true})

	// Both sides emit ready event on sid=0.
	for name, side := range map[string]*pipeSide{"offerer": offerer, "answerer": answerer} {
		select {
		case f := <-side.frames:
			ev := decodeEvent(t, f)
			if f.SID != 0 || ev.Op != "ready" || ev.Protocol != proto.ProtocolVersion {
				t.Fatalf("%s unexpected initial frame: sid=%d ev=%+v", name, f.SID, ev)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("%s timed out waiting for ready", name)
		}
	}

	enableMedia := true
	if err := offerer.fw.WriteCommand(1, proto.Command{Op: "init", Role: "offerer", EnableMedia: &enableMedia}); err != nil {
		t.Fatal(err)
	}
	if err := answerer.fw.WriteCommand(2, proto.Command{Op: "init", Role: "answerer", EnableMedia: &enableMedia}); err != nil {
		t.Fatal(err)
	}
	if err := offerer.fw.WriteCommand(1, proto.Command{Op: "createOffer"}); err != nil {
		t.Fatal(err)
	}

	// Pump signaling events between the two stdio runners until both open.
	var offerOpen, answerOpen, answerMediaOpen bool
	dataOfferer := make(chan proto.Frame, 32)
	dataAnswerer := make(chan proto.Frame, 32)
	restartDone := make(chan proto.Event, 4)

	// Collect events using a coordinated channel so we have zero data races on booleans.
	type tagged struct {
		fromOfferer bool
		frame       proto.Frame
	}
	merged := make(chan tagged, 256)
	go func() {
		for f := range offerer.frames {
			merged <- tagged{fromOfferer: true, frame: f}
		}
	}()
	go func() {
		for f := range answerer.frames {
			merged <- tagged{fromOfferer: false, frame: f}
		}
	}()

	handleFrame := func(item tagged) {
		f := item.frame
		to := answerer
		toSID := uint32(2)
		if !item.fromOfferer {
			to = offerer
			toSID = 1
		}
		if f.Type == proto.FrameData {
			if item.fromOfferer {
				dataOfferer <- f
			} else {
				dataAnswerer <- f
			}
			return
		}
		if f.Type != proto.FrameEvent {
			return
		}
		ev := decodeEvent(t, f)
		switch ev.Op {
		case "sdp":
			_ = to.fw.WriteCommand(toSID, proto.Command{
				Op:   "setRemoteDescription",
				Type: ev.Type,
				SDP:  ev.SDP,
			})
			if ev.Type == "offer" {
				_ = to.fw.WriteCommand(toSID, proto.Command{Op: "createAnswer"})
			}
		case "iceCandidate":
			if ev.Candidate != "" {
				_ = to.fw.WriteCommand(toSID, proto.Command{
					Op:               "addIceCandidate",
					Candidate:        ev.Candidate,
					SDPMid:           ev.SDPMid,
					SDPMLineIndex:    ev.SDPMLineIndex,
					UsernameFragment: ev.UsernameFragment,
				})
			}
		case "open":
			if ev.MaxMessage < proto.MinMaxMessage {
				t.Errorf("maxMessage %d < %d", ev.MaxMessage, proto.MinMaxMessage)
			}
			if item.fromOfferer {
				offerOpen = true
			} else {
				answerOpen = true
				if ev.Media {
					answerMediaOpen = true
				}
			}
		case "laneOpen":
			if !item.fromOfferer && ev.Lane == "media" {
				answerMediaOpen = true
			}
		case "iceRestart":
			if item.fromOfferer && ev.Phase == "completed" {
				restartDone <- ev
			}
		case "error":
			t.Errorf("unexpected error event (fromOfferer=%v): %+v", item.fromOfferer, ev)
		}
	}

	deadline := time.After(15 * time.Second)
	for !(offerOpen && answerOpen && answerMediaOpen) {
		select {
		case item := <-merged:
			handleFrame(item)
		case <-deadline:
			t.Fatalf("timed out waiting for stdio loopback open (offer=%v answer=%v media=%v)", offerOpen, answerOpen, answerMediaOpen)
		}
	}

	// Send data on all 4 lanes via binary stdio DATA frames.
	for _, lane := range []proto.LaneID{proto.LaneControl, proto.LaneEvents, proto.LaneBulk, proto.LaneMedia} {
		payload := []byte("hello-stdio-lane-" + string(rune('0'+lane)))
		if err := offerer.fw.WriteData(1, lane, payload); err != nil {
			t.Fatalf("WriteData lane %d: %v", lane, err)
		}
		gotFrame := func() proto.Frame {
			for {
				select {
				case f := <-dataAnswerer:
					return f
				case item := <-merged:
					handleFrame(item)
				case <-time.After(5 * time.Second):
					t.Fatalf("timed out waiting for data on lane %d", lane)
				}
			}
		}()
		if gotFrame.SID != 2 || gotFrame.Lane != lane || !bytes.Equal(gotFrame.Body, payload) {
			t.Fatalf("lane %d frame mismatch: got sid=%d lane=%d body=%q", lane, gotFrame.SID, gotFrame.Lane, gotFrame.Body)
		}
	}

	// Trigger in-process ICE restart over stdio and verify continuity.
	if err := offerer.fw.WriteCommand(1, proto.Command{Op: "iceRestart"}); err != nil {
		t.Fatal(err)
	}
	restartDeadline := time.After(15 * time.Second)
waitRestart:
	for {
		select {
		case <-restartDone:
			break waitRestart
		case item := <-merged:
			handleFrame(item)
		case <-restartDeadline:
			t.Fatal("timed out waiting for stdio iceRestart completion")
		}
	}

	// Verify data still flows after ICE restart.
	if err := answerer.fw.WriteData(2, proto.LaneEvents, []byte("post-restart-event")); err != nil {
		t.Fatal(err)
	}
	afterDeadline := time.After(5 * time.Second)
	for {
		select {
		case f := <-dataOfferer:
			if f.Lane != proto.LaneEvents || string(f.Body) != "post-restart-event" {
				t.Fatalf("unexpected post-restart frame: %+v", f)
			}
			goto done
		case item := <-merged:
			handleFrame(item)
		case <-afterDeadline:
			t.Fatal("timed out waiting for post-restart event")
		}
	}

done:
	// Explicit graceful shutdown.
	if err := offerer.fw.WriteCommand(0, proto.Command{Op: "shutdown"}); err != nil {
		t.Fatal(err)
	}
	if err := answerer.fw.WriteCommand(0, proto.Command{Op: "shutdown"}); err != nil {
		t.Fatal(err)
	}
	for name, side := range map[string]*pipeSide{"offerer": offerer, "answerer": answerer} {
		select {
		case err := <-side.doneCh:
			if err != nil {
				t.Fatalf("%s returned error on shutdown: %v", name, err)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("%s did not exit cleanly on shutdown", name)
		}
	}
}

func TestStdioRunnerGracefulShutdownOnEOFAndContextCancel(t *testing.T) {
	t.Run("stdin_eof", func(t *testing.T) {
		ctx := context.Background()
		side, runner := startRunner(t, ctx, Options{AllowLoopback: true})
		<-side.frames // ready

		if err := side.fw.WriteCommand(1, proto.Command{Op: "init", Role: "offerer"}); err != nil {
			t.Fatal(err)
		}
		<-side.frames // ack

		if runner.ActiveSessions() != 1 {
			t.Fatalf("expected 1 active session, got %d", runner.ActiveSessions())
		}

		// Close stdin -> EOF triggers clean teardown of all sessions.
		_ = side.inW.Close()
		select {
		case err := <-side.doneCh:
			if err != nil {
				t.Fatalf("expected nil on EOF, got %v", err)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("runner hung on stdin EOF")
		}
		if runner.ActiveSessions() != 0 {
			t.Fatalf("expected 0 active sessions after EOF, got %d", runner.ActiveSessions())
		}
	})

	t.Run("context_cancel_sigterm", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		side, runner := startRunner(t, ctx, Options{AllowLoopback: true})
		<-side.frames // ready

		if err := side.fw.WriteCommand(1, proto.Command{Op: "init", Role: "offerer"}); err != nil {
			t.Fatal(err)
		}
		<-side.frames // ack

		// Cancel context while stdin remains open & blocked on read.
		cancel()
		select {
		case err := <-side.doneCh:
			if err != nil {
				t.Fatalf("expected nil on context cancel, got %v", err)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("runner hung on context cancellation while stdin open")
		}
		if runner.ActiveSessions() != 0 {
			t.Fatalf("expected 0 active sessions after cancel, got %d", runner.ActiveSessions())
		}
	})
}

func TestStdioRunnerSessionCap(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	side, _ := startRunner(t, ctx, Options{MaxSessions: 2, AllowLoopback: true})
	<-side.frames // ready

	for sid := uint32(1); sid <= 2; sid++ {
		if err := side.fw.WriteCommand(sid, proto.Command{Op: "init", Role: "offerer"}); err != nil {
			t.Fatal(err)
		}
		ev := decodeEvent(t, <-side.frames)
		if ev.Op != "ack" {
			t.Fatalf("sid %d expected ack, got %+v", sid, ev)
		}
	}

	// 3rd session must fail with max_sessions_reached.
	if err := side.fw.WriteCommand(3, proto.Command{Op: "init", Role: "offerer"}); err != nil {
		t.Fatal(err)
	}
	ev := decodeEvent(t, <-side.frames)
	if ev.Op != "error" || ev.Code != "max_sessions_reached" {
		t.Fatalf("expected max_sessions_reached error, got %+v", ev)
	}
}

func TestStdioRunnerPerLaneCreditFlow(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	offerer, _ := startRunner(t, ctx, Options{AllowLoopback: true})
	answerer, _ := startRunner(t, ctx, Options{AllowLoopback: true})
	<-offerer.frames  // ready
	<-answerer.frames // ready

	disableMedia := false
	const hwm uint64 = 64 * 1024
	const lwm uint64 = 16 * 1024
	const inboundCap uint64 = 32 * 1024

	if err := offerer.fw.WriteCommand(1, proto.Command{
		Op: "init", Role: "offerer", EnableMedia: &disableMedia, HighWaterMark: hwm, LowWaterMark: lwm,
	}); err != nil {
		t.Fatal(err)
	}
	if err := answerer.fw.WriteCommand(2, proto.Command{
		Op: "init", Role: "answerer", EnableMedia: &disableMedia, HighWaterMark: hwm, LowWaterMark: lwm, InboundCredit: inboundCap,
	}); err != nil {
		t.Fatal(err)
	}
	if err := offerer.fw.WriteCommand(1, proto.Command{Op: "createOffer"}); err != nil {
		t.Fatal(err)
	}

	type tagged struct {
		fromOfferer bool
		frame       proto.Frame
	}
	merged := make(chan tagged, 256)
	go func() {
		for f := range offerer.frames {
			merged <- tagged{fromOfferer: true, frame: f}
		}
	}()
	go func() {
		for f := range answerer.frames {
			merged <- tagged{fromOfferer: false, frame: f}
		}
	}()

	var offerOpen, answerOpen bool
	var offererBulkCredit uint64
	answererData := make(chan proto.Frame, 32)

	handleFrame := func(item tagged) {
		f := item.frame
		to := answerer
		toSID := uint32(2)
		if !item.fromOfferer {
			to = offerer
			toSID = 1
		}
		switch f.Type {
		case proto.FrameData:
			if !item.fromOfferer && f.Lane == proto.LaneBulk {
				answererData <- f
			}
		case proto.FrameCredit:
			if item.fromOfferer && f.Lane == proto.LaneBulk {
				grant, err := proto.DecodeCreditBody(f.Body)
				if err != nil {
					t.Errorf("invalid FrameCredit from offerer: %v", err)
					return
				}
				offererBulkCredit += uint64(grant)
			}
		case proto.FrameEvent:
			ev := decodeEvent(t, f)
			switch ev.Op {
			case "sdp":
				_ = to.fw.WriteCommand(toSID, proto.Command{Op: "setRemoteDescription", Type: ev.Type, SDP: ev.SDP})
				if ev.Type == "offer" {
					_ = to.fw.WriteCommand(toSID, proto.Command{Op: "createAnswer"})
				}
			case "iceCandidate":
				if ev.Candidate != "" {
					_ = to.fw.WriteCommand(toSID, proto.Command{
						Op: "addIceCandidate", Candidate: ev.Candidate, SDPMid: ev.SDPMid,
						SDPMLineIndex: ev.SDPMLineIndex, UsernameFragment: ev.UsernameFragment,
					})
				}
			case "open":
				if item.fromOfferer {
					offerOpen = true
				} else {
					answerOpen = true
				}
			case "error":
				t.Errorf("unexpected error event: %+v", ev)
			}
		}
	}

	deadline := time.After(15 * time.Second)
	for !(offerOpen && answerOpen) {
		select {
		case item := <-merged:
			handleFrame(item)
		case <-deadline:
			t.Fatal("timed out waiting for open")
		}
	}

	// Send 4 x 16 KiB frames on bulk.
	chunk := bytes.Repeat([]byte{0x7e}, 16*1024)
	for range 4 {
		if err := offerer.fw.WriteData(1, proto.LaneBulk, chunk); err != nil {
			t.Fatal(err)
		}
	}

	received := 0
	for received < 2 {
		select {
		case <-answererData:
			received++
		case item := <-merged:
			handleFrame(item)
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out receiving initial chunks: %d/2", received)
		}
	}

	// Replenish answerer inbound credit via stdio FrameCredit -> receives remaining 2 chunks.
	if err := answerer.fw.WriteCredit(2, proto.LaneBulk, uint32(inboundCap)); err != nil {
		t.Fatal(err)
	}
	for received < 4 {
		select {
		case <-answererData:
			received++
		case item := <-merged:
			handleFrame(item)
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out receiving resumed chunks: %d/4", received)
		}
	}

	// Wait for offerer to emit outbound FrameCredit on bulk.
	creditDeadline := time.After(5 * time.Second)
	for offererBulkCredit < 48*1024 {
		select {
		case item := <-merged:
			handleFrame(item)
		case <-creditDeadline:
			t.Fatalf("expected >= 48 KiB FrameCredit on offerer bulk, got %d", offererBulkCredit)
		}
	}
}

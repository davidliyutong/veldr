package peer

import (
	"bytes"
	"encoding/binary"
	"io"
	"sync"
	"testing"
	"time"

	"github.com/pion/webrtc/v4"

	"native/rtc/internal/proto"
)

type testPeerHarness struct {
	sess *Session

	openCh      chan proto.Event
	mediaOpenCh chan proto.Event
	sdpCh       chan proto.Event
	iceCh       chan proto.Event
	restartCh   chan proto.Event
	closedCh    chan string
	errorCh     chan proto.Event
	pauseCh     chan uint64
	drainCh     chan uint64
	creditCh    chan creditGrantEvent
	dataCh      [proto.TotalLaneCount]chan []byte
	closedMu    sync.Mutex
	closedCount int
}

type creditGrantEvent struct {
	lane  proto.LaneID
	grant uint32
}

func newTestHarness(t *testing.T, cfg Config) *testPeerHarness {
	t.Helper()
	h := &testPeerHarness{
		openCh:      make(chan proto.Event, 4),
		mediaOpenCh: make(chan proto.Event, 4),
		sdpCh:       make(chan proto.Event, 8),
		iceCh:       make(chan proto.Event, 128),
		restartCh:   make(chan proto.Event, 16),
		closedCh:    make(chan string, 4),
		errorCh:     make(chan proto.Event, 32),
		pauseCh:     make(chan uint64, 64),
		drainCh:     make(chan uint64, 64),
		creditCh:    make(chan creditGrantEvent, 256),
	}
	for i := range h.dataCh {
		h.dataCh[i] = make(chan []byte, 2048)
	}
	cfg.IncludeLoopback = true
	cfg.LogWriter = io.Discard

	sess, err := NewSession(cfg, Callbacks{
		OnData: func(lane proto.LaneID, payload []byte) {
			h.dataCh[lane] <- payload
		},
		OnPause: func(lane proto.LaneID, buffered uint64) {
			select {
			case h.pauseCh <- buffered:
			default:
			}
		},
		OnDrain: func(lane proto.LaneID, buffered uint64) {
			select {
			case h.drainCh <- buffered:
			default:
			}
		},
		OnCredit: func(lane proto.LaneID, grant uint32) {
			select {
			case h.creditCh <- creditGrantEvent{lane: lane, grant: grant}:
			default:
			}
		},
		OnEvent: func(ev proto.Event) {
			switch ev.Op {
			case "open":
				h.openCh <- ev
			case "laneOpen":
				if ev.Lane == "media" {
					h.mediaOpenCh <- ev
				}
			case "sdp":
				h.sdpCh <- ev
			case "iceCandidate":
				if ev.Candidate != "" {
					select {
					case h.iceCh <- ev:
					default:
					}
				}
			case "iceRestart":
				h.restartCh <- ev
			case "error":
				select {
				case h.errorCh <- ev:
				default:
				}
			}
		},
		OnClosed: func(reason string) {
			h.closedMu.Lock()
			h.closedCount++
			h.closedMu.Unlock()
			select {
			case h.closedCh <- reason:
			default:
			}
		},
	})
	if err != nil {
		t.Fatalf("NewSession(%s) failed: %v", cfg.Role, err)
	}
	h.sess = sess
	t.Cleanup(func() {
		sess.Close("test_cleanup")
	})
	return h
}

func relayICE(a, b *testPeerHarness, stop <-chan struct{}) {
	go func() {
		for {
			select {
			case <-stop:
				return
			case ev := <-a.iceCh:
				_ = b.sess.AddICECandidate(webrtc.ICECandidateInit{
					Candidate:        ev.Candidate,
					SDPMid:           ev.SDPMid,
					SDPMLineIndex:    ev.SDPMLineIndex,
					UsernameFragment: ev.UsernameFragment,
				})
			}
		}
	}()
	go func() {
		for {
			select {
			case <-stop:
				return
			case ev := <-b.iceCh:
				_ = a.sess.AddICECandidate(webrtc.ICECandidateInit{
					Candidate:        ev.Candidate,
					SDPMid:           ev.SDPMid,
					SDPMLineIndex:    ev.SDPMLineIndex,
					UsernameFragment: ev.UsernameFragment,
				})
			}
		}
	}()
}

func connectLoopbackPair(t *testing.T, offerCfg, answerCfg Config) (*testPeerHarness, *testPeerHarness, proto.Event, proto.Event) {
	t.Helper()
	offerCfg.Role = RoleOfferer
	answerCfg.Role = RoleAnswerer
	a := newTestHarness(t, offerCfg)
	b := newTestHarness(t, answerCfg)

	stopICE := make(chan struct{})
	t.Cleanup(func() { close(stopICE) })
	relayICE(a, b, stopICE)

	offer, err := a.sess.CreateOffer(false)
	if err != nil {
		t.Fatalf("CreateOffer: %v", err)
	}
	if err := b.sess.SetRemoteDescription("offer", offer.SDP); err != nil {
		t.Fatalf("answerer SetRemoteDescription(offer): %v", err)
	}
	answer, err := b.sess.CreateAnswer()
	if err != nil {
		t.Fatalf("CreateAnswer: %v", err)
	}
	if err := a.sess.SetRemoteDescription("answer", answer.SDP); err != nil {
		t.Fatalf("offerer SetRemoteDescription(answer): %v", err)
	}

	var openA, openB proto.Event
	timeout := time.After(15 * time.Second)
	for openA.Op == "" || openB.Op == "" {
		select {
		case ev := <-a.openCh:
			openA = ev
		case ev := <-b.openCh:
			openB = ev
		case reason := <-a.closedCh:
			t.Fatalf("offerer closed before open: %s", reason)
		case reason := <-b.closedCh:
			t.Fatalf("answerer closed before open: %s", reason)
		case <-timeout:
			t.Fatalf("timed out waiting for loopback WebRTC open (openA=%v openB=%v)", openA.Op != "", openB.Op != "")
		}
	}

	// If media was requested and answerer reported open before media DCEP arrived, wait for laneOpen.
	if offerCfg.EnableMedia && !openB.Media {
		select {
		case <-b.mediaOpenCh:
			openB.Media = true
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for answerer media laneOpen")
		}
	}

	return a, b, openA, openB
}

func TestLoopbackFourLanesAndReliabilityConfig(t *testing.T) {
	a, b, openA, openB := connectLoopbackPair(t,
		Config{SessionID: 1, EnableMedia: true},
		Config{SessionID: 2, EnableMedia: true},
	)

	if openA.MaxMessage < proto.MinMaxMessage || openB.MaxMessage < proto.MinMaxMessage {
		t.Fatalf("maxMessage below 64 KiB: offerer=%d answerer=%d", openA.MaxMessage, openB.MaxMessage)
	}
	if !openA.Media || !openB.Media {
		t.Fatalf("expected media lane open on both sides: offerer=%v answerer=%v", openA.Media, openB.Media)
	}

	// Verify DataChannel ordering & reliability properties on both sides.
	for _, side := range []struct {
		name string
		h    *testPeerHarness
	}{{"offerer", a}, {"answerer", b}} {
		for _, lane := range []proto.LaneID{proto.LaneControl, proto.LaneEvents, proto.LaneBulk} {
			ordered, retrans, ok := side.h.sess.DataChannelConfig(lane)
			if !ok || !ordered || retrans != nil {
				t.Fatalf("%s lane %d config mismatch: ok=%v ordered=%v retrans=%v", side.name, lane, ok, ordered, retrans)
			}
		}
		ordered, retrans, ok := side.h.sess.DataChannelConfig(proto.LaneMedia)
		if !ok || ordered || retrans == nil || *retrans != 0 {
			t.Fatalf("%s media lane must be ordered=false, maxRetransmits=0; got ok=%v ordered=%v retrans=%v",
				side.name, ok, ordered, retrans)
		}
	}

	// Verify ordered reliable delivery across control, events, bulk in both directions.
	const burst = 20
	for _, lane := range []proto.LaneID{proto.LaneControl, proto.LaneEvents, proto.LaneBulk} {
		for seq := range burst {
			msg := make([]byte, 8)
			binary.BigEndian.PutUint32(msg[0:4], uint32(lane))
			binary.BigEndian.PutUint32(msg[4:8], uint32(seq))
			if err := a.sess.Send(lane, msg); err != nil {
				t.Fatalf("offerer Send(lane %d, seq %d): %v", lane, seq, err)
			}
			if err := b.sess.Send(lane, msg); err != nil {
				t.Fatalf("answerer Send(lane %d, seq %d): %v", lane, seq, err)
			}
		}
	}

	for _, lane := range []proto.LaneID{proto.LaneControl, proto.LaneEvents, proto.LaneBulk} {
		for seq := range burst {
			want := make([]byte, 8)
			binary.BigEndian.PutUint32(want[0:4], uint32(lane))
			binary.BigEndian.PutUint32(want[4:8], uint32(seq))

			select {
			case got := <-b.dataCh[lane]:
				if !bytes.Equal(got, want) {
					t.Fatalf("answerer lane %d seq %d mismatch: got %x want %x", lane, seq, got, want)
				}
			case <-time.After(5 * time.Second):
				t.Fatalf("timed out waiting for answerer lane %d seq %d", lane, seq)
			}

			select {
			case got := <-a.dataCh[lane]:
				if !bytes.Equal(got, want) {
					t.Fatalf("offerer lane %d seq %d mismatch: got %x want %x", lane, seq, got, want)
				}
			case <-time.After(5 * time.Second):
				t.Fatalf("timed out waiting for offerer lane %d seq %d", lane, seq)
			}
		}
	}

	// Verify unreliable media lane carries video frames in both directions.
	frameA := []byte("vp8-frame-from-offerer")
	frameB := []byte("vp8-frame-from-answerer")
	if err := a.sess.Send(proto.LaneMedia, frameA); err != nil {
		t.Fatalf("offerer Send(media): %v", err)
	}
	if err := b.sess.Send(proto.LaneMedia, frameB); err != nil {
		t.Fatalf("answerer Send(media): %v", err)
	}
	select {
	case got := <-b.dataCh[proto.LaneMedia]:
		if !bytes.Equal(got, frameA) {
			t.Fatalf("answerer media mismatch: got %q want %q", got, frameA)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for answerer media frame")
	}
	select {
	case got := <-a.dataCh[proto.LaneMedia]:
		if !bytes.Equal(got, frameB) {
			t.Fatalf("offerer media mismatch: got %q want %q", got, frameB)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for offerer media frame")
	}
}

func TestLoopbackThreeLanesWithoutMedia(t *testing.T) {
	a, b, openA, openB := connectLoopbackPair(t,
		Config{SessionID: 1, EnableMedia: false},
		Config{SessionID: 2, EnableMedia: false},
	)
	if openA.Media || openB.Media {
		t.Fatalf("expected media=false when disabled, got offerer=%v answerer=%v", openA.Media, openB.Media)
	}
	if err := a.sess.Send(proto.LaneControl, []byte("ping")); err != nil {
		t.Fatalf("send control: %v", err)
	}
	select {
	case got := <-b.dataCh[proto.LaneControl]:
		if string(got) != "ping" {
			t.Fatalf("got %q want ping", got)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out receiving control message")
	}
}

func TestSCTPMaxMessageNegotiationAndEnforcement(t *testing.T) {
	const negotiated uint32 = 131072 // 128 KiB
	a, b, openA, openB := connectLoopbackPair(t,
		Config{SessionID: 1, EnableMedia: true, MaxMessageSize: negotiated, MaxMessageCap: 262144},
		Config{SessionID: 2, EnableMedia: true, MaxMessageSize: negotiated, MaxMessageCap: 262144},
	)

	if openA.MaxMessage != negotiated || openB.MaxMessage != negotiated {
		t.Fatalf("expected negotiated maxMessage=%d on both sides, got offerer=%d answerer=%d",
			negotiated, openA.MaxMessage, openB.MaxMessage)
	}

	// Sending a full 64 KiB L0 frame succeeds cleanly.
	payload64K := bytes.Repeat([]byte{0x5a}, 65536)
	if err := a.sess.Send(proto.LaneBulk, payload64K); err != nil {
		t.Fatalf("Send 64 KiB failed: %v", err)
	}
	select {
	case got := <-b.dataCh[proto.LaneBulk]:
		if !bytes.Equal(got, payload64K) {
			t.Fatalf("64 KiB payload mismatch: got len %d", len(got))
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for 64 KiB payload")
	}

	// Sending above negotiated maxMessage fails locally without corrupting the session.
	oversize := make([]byte, negotiated+1)
	if err := a.sess.Send(proto.LaneBulk, oversize); err == nil {
		t.Fatal("expected error sending payload exceeding maxMessage")
	}
}

func TestBackpressurePauseAndDrain(t *testing.T) {
	const hwm uint64 = 32 * 1024 // 32 KiB
	const lwm uint64 = 8 * 1024  // 8 KiB
	a, b, _, _ := connectLoopbackPair(t,
		Config{SessionID: 1, EnableMedia: true, HighWaterMark: hwm, LowWaterMark: lwm},
		Config{SessionID: 2, EnableMedia: true, HighWaterMark: hwm, LowWaterMark: lwm},
	)

	// Burst 16 KiB chunks rapidly on bulk until BufferedAmount crosses hwm.
	chunk := bytes.Repeat([]byte{0xab}, 16*1024)
	const count = 64
	for i := range count {
		chunkCopy := append([]byte(nil), chunk...)
		binary.BigEndian.PutUint32(chunkCopy[0:4], uint32(i))
		if err := a.sess.Send(proto.LaneBulk, chunkCopy); err != nil {
			t.Fatalf("Send burst %d: %v", i, err)
		}
	}

	// Verify PAUSE was emitted with bufferedAmount >= hwm.
	select {
	case pausedAmt := <-a.pauseCh:
		if pausedAmt < hwm {
			t.Fatalf("pause emitted below highWaterMark: got %d < %d", pausedAmt, hwm)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("expected backpressure pause signal during 1 MiB burst with 32 KiB HWM")
	}

	// Drain all received messages on answerer and verify DRAIN fires once buffered drops <= lwm.
	received := 0
	deadline := time.After(15 * time.Second)
	for received < count {
		select {
		case msg := <-b.dataCh[proto.LaneBulk]:
			seq := binary.BigEndian.Uint32(msg[0:4])
			if int(seq) != received {
				t.Fatalf("out-of-order bulk frame: got seq %d want %d", seq, received)
			}
			received++
		case <-deadline:
			t.Fatalf("timed out receiving bulk burst: got %d/%d", received, count)
		}
	}

	select {
	case drainedAmt := <-a.drainCh:
		if drainedAmt > lwm {
			t.Fatalf("drain emitted above lowWaterMark: got %d > %d", drainedAmt, lwm)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("expected backpressure drain signal after bulk burst drained")
	}
}

func TestInProcessICERestartPreservesSessionAndLanes(t *testing.T) {
	a, b, _, _ := connectLoopbackPair(t,
		Config{SessionID: 1, EnableMedia: true},
		Config{SessionID: 2, EnableMedia: true},
	)

	// Confirm traffic works prior to ICE restart.
	if err := a.sess.Send(proto.LaneControl, []byte("before-restart")); err != nil {
		t.Fatalf("Send before restart: %v", err)
	}
	select {
	case got := <-b.dataCh[proto.LaneControl]:
		if string(got) != "before-restart" {
			t.Fatalf("got %q want before-restart", got)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for pre-restart message")
	}

	ufragBefore, err := a.sess.LocalICEUsernameFragment()
	if err != nil || ufragBefore == "" {
		t.Fatalf("LocalICEUsernameFragment before restart: (%q, %v)", ufragBefore, err)
	}

	// Trigger in-process ICE restart on offerer and complete offer/answer renegotiation.
	restartOffer, err := a.sess.ICERestart()
	if err != nil {
		t.Fatalf("ICERestart: %v", err)
	}
	if err := b.sess.SetRemoteDescription("offer", restartOffer.SDP); err != nil {
		t.Fatalf("answerer SetRemoteDescription(restart offer): %v", err)
	}
	restartAnswer, err := b.sess.CreateAnswer()
	if err != nil {
		t.Fatalf("answerer CreateAnswer(restart): %v", err)
	}
	if err := a.sess.SetRemoteDescription("answer", restartAnswer.SDP); err != nil {
		t.Fatalf("offerer SetRemoteDescription(restart answer): %v", err)
	}

	// Wait for iceRestart started + completed on offerer.
	var sawStarted, sawCompleted bool
	deadline := time.After(15 * time.Second)
	for !sawStarted || !sawCompleted {
		select {
		case ev := <-a.restartCh:
			switch ev.Phase {
			case "started":
				sawStarted = true
			case "completed":
				sawCompleted = true
			case "failed":
				t.Fatalf("ICE restart failed: %s", ev.Message)
			}
		case reason := <-a.closedCh:
			t.Fatalf("offerer unexpectedly closed during ICE restart: %s", reason)
		case reason := <-b.closedCh:
			t.Fatalf("answerer unexpectedly closed during ICE restart: %s", reason)
		case <-deadline:
			t.Fatalf("timed out waiting for ICE restart completion (started=%v completed=%v)", sawStarted, sawCompleted)
		}
	}

	// Confirm ICE credentials actually rotated.
	ufragAfter, err := a.sess.LocalICEUsernameFragment()
	if err != nil || ufragAfter == "" {
		t.Fatalf("LocalICEUsernameFragment after restart: (%q, %v)", ufragAfter, err)
	}
	if ufragAfter == ufragBefore {
		t.Fatalf("expected ICE ufrag to change on ICE restart, stayed %q", ufragBefore)
	}

	// Confirm neither peer closed and all 4 lanes continue delivering messages seamlessly!
	a.closedMu.Lock()
	closedA := a.closedCount
	a.closedMu.Unlock()
	b.closedMu.Lock()
	closedB := b.closedCount
	b.closedMu.Unlock()
	if closedA != 0 || closedB != 0 {
		t.Fatalf("session closed during ICE restart: closedA=%d closedB=%d", closedA, closedB)
	}

	for _, lane := range []proto.LaneID{proto.LaneControl, proto.LaneEvents, proto.LaneBulk, proto.LaneMedia} {
		msg := []byte("after-restart-lane-" + string(rune('0'+lane)))
		if err := a.sess.Send(lane, msg); err != nil {
			t.Fatalf("post-restart Send(lane %d): %v", lane, err)
		}
		select {
		case got := <-b.dataCh[lane]:
			if !bytes.Equal(got, msg) {
				t.Fatalf("post-restart lane %d mismatch: got %q want %q", lane, got, msg)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for post-restart message on lane %d", lane)
		}
	}
}

func TestFailedConnectionEndsAfterGrace(t *testing.T) {
	h := newTestHarness(t, Config{SessionID: 1, Role: RoleAnswerer, FailedGrace: 30 * time.Millisecond})
	h.sess.handleConnectionState(webrtc.PeerConnectionStateDisconnected)
	h.sess.handleConnectionState(webrtc.PeerConnectionStateFailed)
	// A second failed report does not start another timer.
	h.sess.handleConnectionState(webrtc.PeerConnectionStateFailed)
	select {
	case reason := <-h.closedCh:
		if reason != "peer_connection_failed" {
			t.Fatalf("closed with %q, want peer_connection_failed", reason)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("a failed connection was not ended after its grace")
	}
	time.Sleep(60 * time.Millisecond)
	h.closedMu.Lock()
	defer h.closedMu.Unlock()
	if h.closedCount != 1 {
		t.Fatalf("closed %d times, want once", h.closedCount)
	}
}

func TestFailedConnectionRestartedWithinGraceStays(t *testing.T) {
	h := newTestHarness(t, Config{SessionID: 1, Role: RoleAnswerer, FailedGrace: 40 * time.Millisecond})
	h.sess.handleConnectionState(webrtc.PeerConnectionStateFailed)
	h.sess.handleConnectionState(webrtc.PeerConnectionStateConnected)
	select {
	case reason := <-h.closedCh:
		t.Fatalf("a connection that came back was closed (%q)", reason)
	case <-time.After(150 * time.Millisecond):
	}
	if h.sess.isClosed() {
		t.Fatal("session closed")
	}
	// It may fail again later: then the grace starts anew.
	h.sess.handleConnectionState(webrtc.PeerConnectionStateFailed)
	select {
	case reason := <-h.closedCh:
		if reason != "peer_connection_failed" {
			t.Fatalf("closed with %q", reason)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("a connection that failed again was not ended")
	}
}

func TestPerLaneOutboundCreditAndInboundBackpressure(t *testing.T) {
	const hwm uint64 = 64 * 1024
	const lwm uint64 = 16 * 1024
	const inboundCap uint64 = 32 * 1024 // allows 2 x 16 KiB chunks before pausing inbound
	a, b, _, _ := connectLoopbackPair(t,
		Config{SessionID: 1, EnableMedia: false, HighWaterMark: hwm, LowWaterMark: lwm},
		Config{SessionID: 2, EnableMedia: false, HighWaterMark: hwm, LowWaterMark: lwm, InboundCredit: inboundCap},
	)

	// Send 4 x 16 KiB chunks on bulk. Answerer only has 32 KiB inbound credit,
	// so chunks 0 and 1 arrive immediately while chunks 2 and 3 pause in answerer's OnMessage
	// until GrantRecvCredit replenishes credit.
	chunk := bytes.Repeat([]byte{0x42}, 16*1024)
	for i := range 4 {
		cp := append([]byte(nil), chunk...)
		binary.BigEndian.PutUint32(cp[0:4], uint32(i))
		if err := a.sess.Send(proto.LaneBulk, cp); err != nil {
			t.Fatalf("Send(%d): %v", i, err)
		}
	}

	for i := range 2 {
		select {
		case got := <-b.dataCh[proto.LaneBulk]:
			if seq := binary.BigEndian.Uint32(got[0:4]); int(seq) != i {
				t.Fatalf("chunk %d seq mismatch: got %d", i, seq)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for initial chunk %d", i)
		}
	}

	// Chunk 2 must stay paused until inbound credit is granted.
	select {
	case unexpected := <-b.dataCh[proto.LaneBulk]:
		t.Fatalf("expected inbound backpressure after 32 KiB, but got seq %d", binary.BigEndian.Uint32(unexpected[0:4]))
	case <-time.After(80 * time.Millisecond):
	}

	// Grant 32 KiB inbound credit -> remaining 2 chunks arrive in order.
	b.sess.GrantRecvCredit(proto.LaneBulk, uint32(inboundCap))
	for i := 2; i < 4; i++ {
		select {
		case got := <-b.dataCh[proto.LaneBulk]:
			if seq := binary.BigEndian.Uint32(got[0:4]); int(seq) != i {
				t.Fatalf("resumed chunk %d seq mismatch: got %d", i, seq)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for resumed chunk %d", i)
		}
	}

	// Offerer must have received outbound OnCredit replenishing at least 48 KiB
	// (64 KiB sent with 24 KiB creditBatch -> guaranteed credit emitted once drained).
	var totalCredit uint64
	deadline := time.After(5 * time.Second)
	for totalCredit < 48*1024 {
		select {
		case ev := <-a.creditCh:
			if ev.lane == proto.LaneBulk {
				totalCredit += uint64(ev.grant)
			}
		case <-deadline:
			t.Fatalf("expected >= 48 KiB outbound bulk credit, got %d", totalCredit)
		}
	}
}

// Package peer manages a single WebRTC PeerConnection using github.com/pion/webrtc/v4
// as a pure L0 hublink transport.
//
// Responsibilities (strictly L0 only; Noise IK stays end-to-end in TypeScript):
//   - Four DataChannels:
//   - control (lane 0): ordered, reliable
//   - events  (lane 1): ordered, reliable
//   - bulk    (lane 2): ordered, reliable
//   - media   (lane 3): unordered, non-retransmitting (ordered=false, maxRetransmits=0)
//   - Negotiated SCTP MaxMessageSize reported on open (>= 64 KiB).
//   - Per-lane backpressure via DataChannel BufferedAmount / BufferedAmountLowThreshold.
//   - In-process ICE restart without closing DataChannels or resetting the L0 session.
//   - A connection that stays failed (ICE lost the other side: a phone that
//     locked or left the network) ends after a grace, unless an ICE restart
//     brings it back meanwhile, so its session does not hold a slot forever.
package peer

import (
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"sync"
	"time"

	"github.com/pion/logging"
	"github.com/pion/webrtc/v4"

	"native/rtc/internal/proto"
)

const (
	DefaultHighWaterMark uint64 = 1 << 20 // 1 MiB
	DefaultLowWaterMark  uint64 = 256 << 10
	MaxCreditBatchBytes  uint64 = 256 << 10 // 256 KiB cap on per-lane credit grant batching
	MaxQueuedRemoteICE          = 128
	RoleOfferer                 = "offerer"
	RoleAnswerer                = "answerer"
	// DefaultFailedGrace is how long a connection may stay failed before its
	// session ends: time for the other side to restart ICE.
	DefaultFailedGrace = 15 * time.Second
)

// Callbacks receives events and binary frames emitted by a Session.
type Callbacks struct {
	OnData   func(lane proto.LaneID, payload []byte)
	OnPause  func(lane proto.LaneID, buffered uint64)
	OnDrain  func(lane proto.LaneID, buffered uint64)
	OnCredit func(lane proto.LaneID, grantBytes uint32)
	OnEvent  func(ev proto.Event)
	OnClosed func(reason string)
}

// Config configures a single WebRTC L0 peer session.
type Config struct {
	SessionID       uint32
	Role            string
	ICEServers      []webrtc.ICEServer
	HighWaterMark   uint64
	LowWaterMark    uint64
	InboundCredit   uint64        // Optional per-lane inbound byte credit (0 = unlimited; reliable lanes only)
	MaxMessageSize  uint32        // Optional SettingEngine.SetSCTPMaxMessageSize override (0 = Pion default)
	MaxMessageCap   uint32        // Upper cap on reported maxMessage (default 262144)
	EnableMedia     bool          // Offerer creates the 4th unordered non-retransmitting "media" DataChannel
	IncludeLoopback bool          // Allow loopback ICE candidates (for local/test environments)
	FailedGrace     time.Duration // How long the connection may stay failed before the session ends (0 = DefaultFailedGrace)
	LogWriter       io.Writer
}

type laneState struct {
	mu            sync.Mutex
	dc            *webrtc.DataChannel
	open          bool
	paused        bool
	sentBytes     uint64
	grantedCredit uint64
	recvCredit    int64
	recvNotifyCh  chan struct{}
}

// Session wraps a Pion PeerConnection with 4 hublink DataChannel lanes.
type Session struct {
	id            uint32
	role          string
	highWaterMark uint64
	lowWaterMark  uint64
	creditBatch   uint64
	inboundCredit uint64
	maxMessageCap uint32
	enableMedia   bool
	failedGrace   time.Duration
	cb            Callbacks

	pc      *webrtc.PeerConnection
	closeCh chan struct{}

	mu                sync.Mutex
	lanes             [proto.TotalLaneCount]laneState
	remoteDescSet     bool
	pendingRemoteICE  []webrtc.ICECandidateInit
	openEmitted       bool
	maxMessage        uint32
	restartGen        uint32
	restarting        bool
	restartSawNonConn bool
	failedTimer       *time.Timer
	failedGen         uint64
	closed            bool
	closeReason       string
}

func boolPtr(v bool) *bool       { return &v }
func uint16Ptr(v uint16) *uint16 { return &v }

// NewSession constructs and initializes a WebRTC PeerConnection L0 session.
func NewSession(cfg Config, cb Callbacks) (*Session, error) {
	if cfg.Role != RoleOfferer && cfg.Role != RoleAnswerer {
		return nil, fmt.Errorf("invalid role %q: must be %q or %q", cfg.Role, RoleOfferer, RoleAnswerer)
	}
	hwm := cfg.HighWaterMark
	if hwm == 0 {
		hwm = DefaultHighWaterMark
	}
	lwm := cfg.LowWaterMark
	if lwm == 0 {
		lwm = hwm / 4
		if lwm == 0 {
			lwm = 1
		}
	}
	if lwm >= hwm {
		if hwm > 1 {
			lwm = hwm - 1
		} else {
			lwm = 0
		}
	}
	maxCap := cfg.MaxMessageCap
	if maxCap == 0 {
		maxCap = proto.DefaultMaxMessageCap
	}
	if maxCap > proto.MaxFramePayload {
		maxCap = proto.MaxFramePayload
	}

	var se webrtc.SettingEngine
	loggerFactory := logging.NewDefaultLoggerFactory()
	loggerFactory.DefaultLogLevel = logging.LogLevelError
	if cfg.LogWriter != nil {
		loggerFactory.Writer = cfg.LogWriter
	} else {
		loggerFactory.Writer = os.Stderr
	}
	se.LoggerFactory = loggerFactory
	if cfg.IncludeLoopback {
		se.SetIncludeLoopbackCandidate(true)
	}
	if cfg.MaxMessageSize > 0 {
		se.SetSCTPMaxMessageSize(cfg.MaxMessageSize)
	}

	api := webrtc.NewAPI(webrtc.WithSettingEngine(se))
	pcCfg := webrtc.Configuration{
		ICEServers: cfg.ICEServers,
	}
	pc, err := api.NewPeerConnection(pcCfg)
	if err != nil {
		return nil, fmt.Errorf("create peer connection: %w", err)
	}

	grace := cfg.FailedGrace
	if grace <= 0 {
		grace = DefaultFailedGrace
	}
	creditBatch := (hwm - lwm) / 2
	if creditBatch > MaxCreditBatchBytes {
		creditBatch = MaxCreditBatchBytes
	}
	if creditBatch == 0 {
		creditBatch = 1
	}
	s := &Session{
		id:            cfg.SessionID,
		role:          cfg.Role,
		highWaterMark: hwm,
		lowWaterMark:  lwm,
		creditBatch:   creditBatch,
		inboundCredit: cfg.InboundCredit,
		maxMessageCap: maxCap,
		enableMedia:   cfg.EnableMedia,
		failedGrace:   grace,
		cb:            cb,
		pc:            pc,
		closeCh:       make(chan struct{}),
	}
	for i := range s.lanes {
		s.lanes[i].grantedCredit = hwm
		s.lanes[i].recvCredit = int64(cfg.InboundCredit)
		s.lanes[i].recvNotifyCh = make(chan struct{}, 1)
	}

	s.installPeerCallbacks()

	if cfg.Role == RoleOfferer {
		if err := s.createOffererChannels(); err != nil {
			_ = pc.Close()
			return nil, err
		}
	} else {
		pc.OnDataChannel(func(dc *webrtc.DataChannel) {
			s.handleIncomingDataChannel(dc)
		})
	}

	return s, nil
}

func (s *Session) installPeerCallbacks() {
	s.pc.OnICECandidate(func(c *webrtc.ICECandidate) {
		if s.isClosed() {
			return
		}
		if c == nil {
			s.emitEvent(proto.Event{
				Op:        "iceCandidate",
				Candidate: "",
			})
			return
		}
		init := c.ToJSON()
		s.emitEvent(proto.Event{
			Op:               "iceCandidate",
			Candidate:        init.Candidate,
			SDPMid:           init.SDPMid,
			SDPMLineIndex:    init.SDPMLineIndex,
			UsernameFragment: init.UsernameFragment,
		})
	})

	s.pc.OnICEGatheringStateChange(func(state webrtc.ICEGatheringState) {
		if s.isClosed() {
			return
		}
		s.emitState()
	})

	s.pc.OnICEConnectionStateChange(func(state webrtc.ICEConnectionState) {
		if s.isClosed() {
			return
		}
		s.emitState()

		var completedGen uint32
		var failedGen uint32
		s.mu.Lock()
		if s.restarting {
			switch state {
			case webrtc.ICEConnectionStateChecking, webrtc.ICEConnectionStateDisconnected, webrtc.ICEConnectionStateNew:
				s.restartSawNonConn = true
			case webrtc.ICEConnectionStateConnected, webrtc.ICEConnectionStateCompleted:
				// Wait for non-connected transition if we haven't seen one yet, OR complete
				// when connected fires after restart started (Pion fires Checking -> Connected).
				s.restarting = false
				s.restartSawNonConn = false
				completedGen = s.restartGen
			case webrtc.ICEConnectionStateFailed:
				s.restarting = false
				s.restartSawNonConn = false
				failedGen = s.restartGen
			}
		}
		s.mu.Unlock()

		if completedGen > 0 {
			s.emitEvent(proto.Event{
				Op:         "iceRestart",
				Phase:      "completed",
				Generation: completedGen,
			})
		} else if failedGen > 0 {
			s.emitEvent(proto.Event{
				Op:         "iceRestart",
				Phase:      "failed",
				Generation: failedGen,
				Message:    "ice connection failed during restart",
			})
		}
	})

	s.pc.OnConnectionStateChange(func(state webrtc.PeerConnectionState) {
		if s.isClosed() {
			return
		}
		s.emitState()
		s.handleConnectionState(state)
	})
}

// handleConnectionState ends the session when the connection closed, and
// when it failed and stays so for the grace; connecting again (an ICE
// restart) keeps it.
func (s *Session) handleConnectionState(state webrtc.PeerConnectionState) {
	switch state {
	case webrtc.PeerConnectionStateClosed:
		s.Close("peer_connection_closed")
	case webrtc.PeerConnectionStateFailed:
		s.mu.Lock()
		if s.closed || s.failedTimer != nil {
			s.mu.Unlock()
			return
		}
		s.failedGen++
		gen := s.failedGen
		s.failedTimer = time.AfterFunc(s.failedGrace, func() {
			s.mu.Lock()
			current := gen == s.failedGen && s.failedTimer != nil
			s.failedTimer = nil
			s.mu.Unlock()
			if current {
				s.Close("peer_connection_failed")
			}
		})
		s.mu.Unlock()
	case webrtc.PeerConnectionStateConnected:
		s.stopFailedTimer()
	}
}

func (s *Session) stopFailedTimer() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failedTimer != nil {
		s.failedTimer.Stop()
		s.failedTimer = nil
	}
	s.failedGen++
}

func (s *Session) createOffererChannels() error {
	// 3 ordered, reliable DataChannels mapping to control, events, bulk.
	ordered := &webrtc.DataChannelInit{
		Ordered: boolPtr(true),
	}
	coreLabels := []struct {
		lane  proto.LaneID
		label string
	}{
		{proto.LaneControl, "control"},
		{proto.LaneEvents, "events"},
		{proto.LaneBulk, "bulk"},
	}
	for _, spec := range coreLabels {
		dc, err := s.pc.CreateDataChannel(spec.label, ordered)
		if err != nil {
			return fmt.Errorf("create %s datachannel: %w", spec.label, err)
		}
		s.attachDataChannel(spec.lane, dc)
	}

	// Optional 4th unordered, non-retransmitting DataChannel for GUI window video frames.
	if s.enableMedia {
		unreliable := &webrtc.DataChannelInit{
			Ordered:        boolPtr(false),
			MaxRetransmits: uint16Ptr(0),
		}
		dc, err := s.pc.CreateDataChannel("media", unreliable)
		if err != nil {
			return fmt.Errorf("create media datachannel: %w", err)
		}
		s.attachDataChannel(proto.LaneMedia, dc)
	}
	return nil
}

func (s *Session) handleIncomingDataChannel(dc *webrtc.DataChannel) {
	if s.isClosed() {
		_ = dc.Close()
		return
	}
	lane, ok := proto.ParseLane(dc.Label())
	if !ok {
		_ = dc.Close()
		return
	}
	// Validate channel reliability contract per lane.
	if lane < proto.CoreLaneCount {
		if !dc.Ordered() || dc.MaxRetransmits() != nil || dc.MaxPacketLifeTime() != nil {
			_ = dc.Close()
			s.emitError("invalid_channel_config", fmt.Sprintf("core lane %q must be ordered and reliable", dc.Label()), "")
			return
		}
	} else if lane == proto.LaneMedia {
		retrans := dc.MaxRetransmits()
		if dc.Ordered() || retrans == nil || *retrans != 0 {
			_ = dc.Close()
			s.emitError("invalid_channel_config", "media lane must be unordered with maxRetransmits=0", "")
			return
		}
	}

	ls := &s.lanes[lane]
	ls.mu.Lock()
	alreadyBound := ls.dc != nil
	ls.mu.Unlock()
	if alreadyBound {
		_ = dc.Close()
		return
	}

	s.attachDataChannel(lane, dc)
}

func (s *Session) attachDataChannel(lane proto.LaneID, dc *webrtc.DataChannel) {
	ls := &s.lanes[lane]
	ls.mu.Lock()
	ls.dc = dc
	ls.mu.Unlock()

	dc.SetBufferedAmountLowThreshold(s.lowWaterMark)

	dc.OnBufferedAmountLow(func() {
		if s.isClosed() {
			return
		}
		ls.mu.Lock()
		amt := dc.BufferedAmount()
		shouldEmitDrain := ls.paused && amt <= s.lowWaterMark
		if shouldEmitDrain {
			ls.paused = false
		}
		creditGrant := s.computeCreditGrantLocked(ls, amt)
		ls.mu.Unlock()
		if creditGrant > 0 && s.cb.OnCredit != nil {
			s.cb.OnCredit(lane, creditGrant)
		}
		if shouldEmitDrain && s.cb.OnDrain != nil {
			s.cb.OnDrain(lane, amt)
		}
	})

	dc.OnMessage(func(msg webrtc.DataChannelMessage) {
		if s.isClosed() {
			return
		}
		if !s.waitRecvCredit(lane, len(msg.Data)) {
			return
		}
		if s.cb.OnData != nil {
			// Copy payload so callers may retain it safely across Pion buffer reuse.
			cp := make([]byte, len(msg.Data))
			copy(cp, msg.Data)
			s.cb.OnData(lane, cp)
		}
	})

	onOpen := func() {
		if s.isClosed() {
			return
		}
		dc.SetBufferedAmountLowThreshold(s.lowWaterMark)
		ls.mu.Lock()
		alreadyOpen := ls.open
		ls.open = true
		ls.mu.Unlock()
		if alreadyOpen {
			return
		}
		s.checkOpenReady(lane)
	}

	dc.OnOpen(onOpen)

	dc.OnClose(func() {
		ls.mu.Lock()
		ls.open = false
		ls.mu.Unlock()
		if s.isClosed() {
			return
		}
		// Closing a core lane ends the L0 session; media lane closing is non-fatal.
		if lane < proto.CoreLaneCount {
			name, _ := proto.LaneName(lane)
			s.Close("datachannel_closed:" + name)
		}
	})

	dc.OnError(func(err error) {
		if s.isClosed() || err == nil {
			return
		}
		name, _ := proto.LaneName(lane)
		s.emitError("datachannel_error", fmt.Sprintf("lane %s: %v", name, err), "")
	})

	// Incoming DataChannels on answerer may already be open by the time OnDataChannel runs.
	if dc.ReadyState() == webrtc.DataChannelStateOpen {
		onOpen()
	}
}

func (s *Session) checkOpenReady(openedLane proto.LaneID) {
	// Snapshot open flags under each lane's mutex before locking s.mu.
	var flags [proto.TotalLaneCount]bool
	for i := range s.lanes {
		s.lanes[i].mu.Lock()
		flags[i] = s.lanes[i].open
		s.lanes[i].mu.Unlock()
	}

	if !flags[proto.LaneControl] || !flags[proto.LaneEvents] || !flags[proto.LaneBulk] {
		return
	}
	// On offerer with media enabled, all locally-created channels open together when SCTP connects.
	if s.role == RoleOfferer && s.enableMedia && !flags[proto.LaneMedia] {
		return
	}

	maxMsg, err := s.negotiateMaxMessage()
	if err != nil {
		s.emitError("max_message_too_small", err.Error(), "")
		s.Close("max_message_too_small")
		return
	}

	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	alreadyEmitted := s.openEmitted
	if !alreadyEmitted {
		s.openEmitted = true
		s.maxMessage = maxMsg
	}
	s.mu.Unlock()

	if !alreadyEmitted {
		lanes := []string{"control", "events", "bulk"}
		if flags[proto.LaneMedia] {
			lanes = append(lanes, "media")
		}
		s.emitEvent(proto.Event{
			Op:         "open",
			MaxMessage: maxMsg,
			Lanes:      lanes,
			Media:      flags[proto.LaneMedia],
		})
		return
	}

	// Late-opening optional media lane (e.g., on answerer if media DCEP arrives after core 3).
	if openedLane == proto.LaneMedia && flags[proto.LaneMedia] {
		s.emitEvent(proto.Event{
			Op:         "laneOpen",
			Lane:       "media",
			MaxMessage: maxMsg,
		})
	}
}

func (s *Session) negotiateMaxMessage() (uint32, error) {
	var raw uint32
	if sctp := s.pc.SCTP(); sctp != nil {
		raw = sctp.GetCapabilities().MaxMessageSize
	}
	// RFC 8841: 0 indicates unlimited max-message-size; clamp to MaxMessageCap.
	effective := raw
	if effective == 0 {
		effective = s.maxMessageCap
	}
	if s.maxMessageCap > 0 && effective > s.maxMessageCap {
		effective = s.maxMessageCap
	}
	if effective < proto.MinMaxMessage {
		return 0, fmt.Errorf("negotiated SCTP maxMessageSize %d is below required minimum %d", effective, proto.MinMaxMessage)
	}
	return effective, nil
}

// CreateOffer creates a local SDP offer (initial or ICE restart), sets it as local description,
// and emits an "sdp" event.
func (s *Session) CreateOffer(iceRestart bool) (webrtc.SessionDescription, error) {
	if s.isClosed() {
		return webrtc.SessionDescription{}, errors.New("session closed")
	}

	var opts *webrtc.OfferOptions
	if iceRestart {
		opts = &webrtc.OfferOptions{ICERestart: true}
		s.mu.Lock()
		s.restartGen++
		gen := s.restartGen
		s.restarting = true
		s.restartSawNonConn = false
		s.mu.Unlock()
		s.emitEvent(proto.Event{
			Op:         "iceRestart",
			Phase:      "started",
			Generation: gen,
		})
	}

	offer, err := s.pc.CreateOffer(opts)
	if err != nil {
		if iceRestart {
			s.failRestart(err.Error())
		}
		return webrtc.SessionDescription{}, fmt.Errorf("create offer: %w", err)
	}
	if err := s.pc.SetLocalDescription(offer); err != nil {
		if iceRestart {
			s.failRestart(err.Error())
		}
		return webrtc.SessionDescription{}, fmt.Errorf("set local offer: %w", err)
	}

	s.emitEvent(proto.Event{
		Op:         "sdp",
		Type:       offer.Type.String(),
		SDP:        offer.SDP,
		ICERestart: iceRestart,
	})
	return offer, nil
}

// ICERestart performs an in-process ICE restart without closing DataChannels or resetting L0.
func (s *Session) ICERestart() (webrtc.SessionDescription, error) {
	return s.CreateOffer(true)
}

// CreateAnswer creates a local SDP answer, sets it as local description, and emits an "sdp" event.
func (s *Session) CreateAnswer() (webrtc.SessionDescription, error) {
	if s.isClosed() {
		return webrtc.SessionDescription{}, errors.New("session closed")
	}
	answer, err := s.pc.CreateAnswer(nil)
	if err != nil {
		return webrtc.SessionDescription{}, fmt.Errorf("create answer: %w", err)
	}
	if err := s.pc.SetLocalDescription(answer); err != nil {
		return webrtc.SessionDescription{}, fmt.Errorf("set local answer: %w", err)
	}
	s.mu.Lock()
	isRestart := s.restarting
	s.mu.Unlock()

	s.emitEvent(proto.Event{
		Op:         "sdp",
		Type:       answer.Type.String(),
		SDP:        answer.SDP,
		ICERestart: isRestart,
	})
	return answer, nil
}

// SetRemoteDescription applies a remote SDP offer or answer and flushes any queued ICE candidates.
func (s *Session) SetRemoteDescription(sdpType, sdp string) error {
	if s.isClosed() {
		return errors.New("session closed")
	}
	var t webrtc.SDPType
	switch sdpType {
	case "offer":
		t = webrtc.SDPTypeOffer
	case "answer":
		t = webrtc.SDPTypeAnswer
	default:
		return fmt.Errorf("unsupported SDP type %q", sdpType)
	}

	// Detect remote-initiated ICE restart when receiving a fresh offer on an established session.
	var remoteRestartGen uint32
	if t == webrtc.SDPTypeOffer {
		s.mu.Lock()
		if s.openEmitted && !s.restarting {
			s.restartGen++
			s.restarting = true
			s.restartSawNonConn = false
			remoteRestartGen = s.restartGen
		}
		s.mu.Unlock()
	}
	if remoteRestartGen > 0 {
		s.emitEvent(proto.Event{
			Op:         "iceRestart",
			Phase:      "started",
			Generation: remoteRestartGen,
		})
	}

	if err := s.pc.SetRemoteDescription(webrtc.SessionDescription{
		Type: t,
		SDP:  sdp,
	}); err != nil {
		if remoteRestartGen > 0 {
			s.failRestart(err.Error())
		}
		return fmt.Errorf("set remote description: %w", err)
	}

	s.mu.Lock()
	s.remoteDescSet = true
	queued := s.pendingRemoteICE
	s.pendingRemoteICE = nil
	s.mu.Unlock()

	for _, c := range queued {
		if err := s.pc.AddICECandidate(c); err != nil {
			s.emitError("ice_candidate_error", err.Error(), "addIceCandidate")
		}
	}
	return nil
}

// AddICECandidate adds a remote ICE candidate (buffering up to MaxQueuedRemoteICE before remote SDP).
func (s *Session) AddICECandidate(init webrtc.ICECandidateInit) error {
	if s.isClosed() {
		return errors.New("session closed")
	}
	if init.Candidate == "" {
		return nil
	}
	s.mu.Lock()
	if !s.remoteDescSet {
		if len(s.pendingRemoteICE) >= MaxQueuedRemoteICE {
			s.mu.Unlock()
			return errors.New("remote ICE candidate queue full")
		}
		s.pendingRemoteICE = append(s.pendingRemoteICE, init)
		s.mu.Unlock()
		return nil
	}
	s.mu.Unlock()

	if err := s.pc.AddICECandidate(init); err != nil {
		return fmt.Errorf("add ice candidate: %w", err)
	}
	return nil
}

// Send writes a raw binary L0 message onto the specified lane DataChannel and evaluates
// BufferedAmount backpressure.
func (s *Session) Send(lane proto.LaneID, payload []byte) error {
	if s.isClosed() {
		return errors.New("session closed")
	}
	if !proto.IsValidLane(lane) {
		return fmt.Errorf("%w: %d", proto.ErrInvalidLane, lane)
	}

	s.mu.Lock()
	maxMsg := s.maxMessage
	s.mu.Unlock()
	if maxMsg > 0 && uint32(len(payload)) > maxMsg {
		return fmt.Errorf("payload %d exceeds maxMessage %d", len(payload), maxMsg)
	}

	ls := &s.lanes[lane]
	ls.mu.Lock()
	dc := ls.dc
	open := ls.open
	ls.mu.Unlock()

	if dc == nil || !open {
		name, _ := proto.LaneName(lane)
		return fmt.Errorf("lane %s not open", name)
	}

	// Send outside ls.mu so Pion callbacks can never deadlock with ls.mu.
	if err := dc.Send(payload); err != nil {
		return fmt.Errorf("send on lane %d: %w", lane, err)
	}

	// Evaluate per-lane byte credit and BufferedAmount backpressure against highWaterMark / lowWaterMark.
	var emitPause, emitDrain bool
	var pauseAmt, drainAmt uint64
	var creditGrant uint32

	ls.mu.Lock()
	ls.sentBytes += uint64(len(payload))
	amt := dc.BufferedAmount()
	if !ls.paused && amt >= s.highWaterMark {
		ls.paused = true
		emitPause = true
		pauseAmt = amt
		// Re-check immediately in case SCTP already drained below lowWaterMark
		// before ls.paused became visible to OnBufferedAmountLow.
		amt2 := dc.BufferedAmount()
		if amt2 <= s.lowWaterMark {
			ls.paused = false
			emitDrain = true
			drainAmt = amt2
			amt = amt2
		}
	}
	creditGrant = s.computeCreditGrantLocked(ls, amt)
	ls.mu.Unlock()

	if emitPause && s.cb.OnPause != nil {
		s.cb.OnPause(lane, pauseAmt)
	}
	if creditGrant > 0 && s.cb.OnCredit != nil {
		s.cb.OnCredit(lane, creditGrant)
	}
	if emitDrain && s.cb.OnDrain != nil {
		s.cb.OnDrain(lane, drainAmt)
	}
	return nil
}

// GrantRecvCredit replenishes per-lane inbound byte credit for reliable lanes,
// unblocking a backpressured DataChannel OnMessage loop for this session.
func (s *Session) GrantRecvCredit(lane proto.LaneID, grant uint32) {
	if !proto.IsValidLane(lane) || grant == 0 || s.inboundCredit == 0 || lane >= proto.CoreLaneCount {
		return
	}
	ls := &s.lanes[lane]
	ls.mu.Lock()
	ls.recvCredit += int64(grant)
	notify := ls.recvNotifyCh
	ls.mu.Unlock()
	select {
	case notify <- struct{}{}:
	default:
	}
}

func (s *Session) computeCreditGrantLocked(ls *laneState, amt uint64) uint32 {
	var drained uint64
	if ls.sentBytes > amt {
		drained = ls.sentBytes - amt
	}
	target := drained + s.highWaterMark
	if target <= ls.grantedCredit {
		return 0
	}
	delta := target - ls.grantedCredit
	if delta < s.creditBatch {
		return 0
	}
	if delta > math.MaxUint32 {
		delta = math.MaxUint32
	}
	ls.grantedCredit += delta
	return uint32(delta)
}

func (s *Session) waitRecvCredit(lane proto.LaneID, n int) bool {
	if s.inboundCredit == 0 || lane >= proto.CoreLaneCount || n <= 0 {
		return !s.isClosed()
	}
	ls := &s.lanes[lane]
	need := int64(n)
	for {
		ls.mu.Lock()
		if ls.recvCredit >= need || (ls.recvCredit > 0 && need > int64(s.inboundCredit)) {
			ls.recvCredit -= need
			ls.mu.Unlock()
			return true
		}
		notify := ls.recvNotifyCh
		ls.mu.Unlock()

		select {
		case <-s.closeCh:
			return false
		case <-notify:
		}
	}
}

// MaxMessage returns the negotiated SCTP maxMessageSize (0 until open).
func (s *Session) MaxMessage() uint32 {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.maxMessage
}

// LocalICEUsernameFragment returns the current ICE local ufrag for diagnostics and testing.
func (s *Session) LocalICEUsernameFragment() (string, error) {
	if s.pc.SCTP() == nil || s.pc.SCTP().Transport() == nil || s.pc.SCTP().Transport().ICETransport() == nil {
		return "", errors.New("ice transport unavailable")
	}
	params, err := s.pc.SCTP().Transport().ICETransport().GetLocalParameters()
	if err != nil {
		return "", err
	}
	return params.UsernameFragment, nil
}

// LaneBufferedAmount returns the current DataChannel BufferedAmount for a lane.
func (s *Session) LaneBufferedAmount(lane proto.LaneID) uint64 {
	if !proto.IsValidLane(lane) {
		return 0
	}
	ls := &s.lanes[lane]
	ls.mu.Lock()
	dc := ls.dc
	ls.mu.Unlock()
	if dc == nil {
		return 0
	}
	return dc.BufferedAmount()
}

// DataChannelConfig returns (ordered, maxRetransmits) for an attached lane (for inspection/tests).
func (s *Session) DataChannelConfig(lane proto.LaneID) (ordered bool, maxRetransmits *uint16, ok bool) {
	if !proto.IsValidLane(lane) {
		return false, nil, false
	}
	ls := &s.lanes[lane]
	ls.mu.Lock()
	dc := ls.dc
	ls.mu.Unlock()
	if dc == nil {
		return false, nil, false
	}
	return dc.Ordered(), dc.MaxRetransmits(), true
}

// Close shuts down the PeerConnection and invokes OnClosed exactly once.
func (s *Session) Close(reason string) {
	if reason == "" {
		reason = "closed"
	}
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.closed = true
	s.closeReason = reason
	close(s.closeCh)
	s.pendingRemoteICE = nil
	if s.failedTimer != nil {
		s.failedTimer.Stop()
		s.failedTimer = nil
	}
	s.mu.Unlock()

	_ = s.pc.Close()

	if s.cb.OnClosed != nil {
		s.cb.OnClosed(reason)
	}
}

func (s *Session) isClosed() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.closed
}

func (s *Session) failRestart(msg string) {
	s.mu.Lock()
	gen := s.restartGen
	s.restarting = false
	s.restartSawNonConn = false
	s.mu.Unlock()
	s.emitEvent(proto.Event{
		Op:         "iceRestart",
		Phase:      "failed",
		Generation: gen,
		Message:    msg,
	})
}

func (s *Session) emitState() {
	s.emitEvent(proto.Event{
		Op:                 "state",
		ConnectionState:    s.pc.ConnectionState().String(),
		ICEConnectionState: s.pc.ICEConnectionState().String(),
		ICEGatheringState:  s.pc.ICEGatheringState().String(),
	})
}

func (s *Session) emitEvent(ev proto.Event) {
	if s.cb.OnEvent != nil {
		s.cb.OnEvent(ev)
	}
}

func (s *Session) emitError(code, msg, opRef string) {
	s.emitEvent(proto.Event{
		Op:      "error",
		Code:    code,
		Message: msg,
		OpRef:   opRef,
	})
}

package session

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"sync"
	"time"

	"github.com/quic-go/quic-go"

	"native/quic/internal/frame"
	"native/quic/internal/tlsutil"
)

type sessionState uint8

const (
	stateListening sessionState = iota + 1
	stateDialing
	stateConnected
	stateClosed
)

// ListenInfo describes the bound ephemeral UDP socket.
type ListenInfo struct {
	Port       uint16
	Addr       string
	SPKISHA256 string
}

// Callbacks receives lifecycle, stream, and datagram notifications from a Session.
type Callbacks struct {
	OnListening    func(info ListenInfo)
	OnConnected    func(remoteAddr string, datagrams bool)
	OnStreamOpened func(streamID uint32, initiator string, reqID *uint32)
	OnStreamData   func(streamID uint32, data []byte)
	OnStreamFin    func(streamID uint32)
	OnStreamReset  func(streamID uint32, code string)
	OnStreamCredit func(streamID, grantBytes uint32)
	OnDatagram     func(data []byte)
	OnClosed       func(reason string)
	OnError        func(reqID *uint32, code, message string)
	OnFinished     func()
}

// ListenConfig configures a single-shot ephemeral QUIC listener.
type ListenConfig struct {
	Bind          string
	Identity      *tlsutil.Identity
	PeerSPKI      [sha256.Size]byte
	Token         []byte
	AcceptTimeout time.Duration
	ReqID         *uint32
	LogWriter     io.Writer
}

// DialConfig configures an outbound QUIC dialer.
type DialConfig struct {
	Addr      string
	Identity  *tlsutil.Identity
	PeerSPKI  [sha256.Size]byte
	Token     []byte
	Timeout   time.Duration
	ReqID     *uint32
	LogWriter io.Writer
}

type writeOp struct {
	data   []byte
	charge uint32
	pooled bool
	fin    bool
}

type muxStream struct {
	id               uint32
	qstream          *quic.Stream
	writeNotify      chan struct{}
	readCreditNotify chan struct{}
	resetCh          chan struct{}

	mu                 sync.Mutex
	writeQueue         []writeOp
	writeHead          int
	writeQueued        uint32
	writeCap           uint32
	writeCreditPending uint32
	writeCreditBatch   uint32
	readCredit         uint32
	readDone           bool
	writeDone          bool
	writeFinQueued     bool
	localReset         bool
	remoteResetSent    bool
	resetOnce          sync.Once
}

func newMuxStream(id uint32, qs *quic.Stream, creditWindow uint32) *muxStream {
	if creditWindow < frame.StreamCreditMinCharge {
		creditWindow = frame.StreamCreditInitialBytes
	}
	batch := creditWindow / 4
	if batch > frame.StreamCreditBatchBytes {
		batch = frame.StreamCreditBatchBytes
	}
	if batch < frame.StreamCreditMinCharge {
		batch = frame.StreamCreditMinCharge
	}
	return &muxStream{
		id:               id,
		qstream:          qs,
		writeNotify:      make(chan struct{}, 1),
		readCreditNotify: make(chan struct{}, 1),
		resetCh:          make(chan struct{}),
		writeCap:         creditWindow,
		writeCreditBatch: batch,
		readCredit:       creditWindow,
	}
}

func (ms *muxStream) notifyWrite() {
	select {
	case ms.writeNotify <- struct{}{}:
	default:
	}
}

func (ms *muxStream) notifyReadCredit() {
	select {
	case ms.readCreditNotify <- struct{}{}:
	default:
	}
}

func (ms *muxStream) clearWriteQueueLocked() []writeOp {
	if ms.writeHead >= len(ms.writeQueue) {
		ms.writeQueue = nil
		ms.writeHead = 0
		ms.writeQueued = 0
		return nil
	}
	dropped := append([]writeOp(nil), ms.writeQueue[ms.writeHead:]...)
	for i := ms.writeHead; i < len(ms.writeQueue); i++ {
		ms.writeQueue[i] = writeOp{}
	}
	ms.writeQueue = nil
	ms.writeHead = 0
	ms.writeQueued = 0
	return dropped
}

func releaseWriteOps(ops []writeOp) {
	for _, op := range ops {
		if op.pooled {
			frame.PutBodyBuf(op.data)
		}
	}
}

func (ms *muxStream) signalReset() {
	ms.resetOnce.Do(func() {
		close(ms.resetCh)
	})
}

func (ms *muxStream) isLocalReset() bool {
	ms.mu.Lock()
	defer ms.mu.Unlock()
	return ms.localReset
}

func (ms *muxStream) claimRemoteResetEmit() bool {
	ms.mu.Lock()
	defer ms.mu.Unlock()
	if ms.localReset || ms.remoteResetSent {
		return false
	}
	ms.remoteResetSent = true
	return true
}

// Session manages a single QUIC listener or connection, its multiplexed streams,
// and RFC 9221 datagrams.
type Session struct {
	ctx       context.Context
	cancel    context.CancelFunc
	cb        Callbacks
	logMu     sync.Mutex
	logWriter io.Writer

	mu            sync.Mutex
	state         sessionState
	closed        bool
	pc            net.PacketConn
	tr            *quic.Transport
	ln            *quic.Listener
	conn          *quic.Conn
	nextStreamID  uint32
	streams       map[uint32]*muxStream
	lastRejectErr error

	// ioWG tracks stream reader/writer loops, openStream, acceptStreams, and receiveDatagrams.
	// watchWG tracks background acceptLoop, dialLoop, and watchConnCloseLoop.
	// Keeping watchWG separate allows watchConnCloseLoop to wait on ioWG before emitting closed.
	ioWG    sync.WaitGroup
	watchWG sync.WaitGroup
}

func newSession(parentCtx context.Context, state sessionState, pc net.PacketConn, tr *quic.Transport, ln *quic.Listener, cb Callbacks, logWriter io.Writer) *Session {
	ctx, cancel := context.WithCancel(parentCtx)
	if logWriter == nil {
		logWriter = io.Discard
	}
	return &Session{
		ctx:          ctx,
		cancel:       cancel,
		cb:           cb,
		logWriter:    logWriter,
		state:        state,
		pc:           pc,
		tr:           tr,
		ln:           ln,
		nextStreamID: 1,
		streams:      make(map[uint32]*muxStream),
	}
}

func listenUDP(bind string) (net.PacketConn, error) {
	if bind == "" {
		pc, err := net.ListenPacket("udp", ":0")
		if err != nil {
			pc, err = net.ListenPacket("udp4", "0.0.0.0:0")
		}
		return pc, err
	}
	return net.ListenPacket("udp", bind)
}

func newTransport(pc net.PacketConn) *quic.Transport {
	var resetKey quic.StatelessResetKey
	_, _ = rand.Read(resetKey[:])
	return &quic.Transport{
		Conn:               pc,
		ConnectionIDLength: 8,
		StatelessResetKey:  &resetKey,
	}
}

func datagramsSupported(conn *quic.Conn) bool {
	cs := conn.ConnectionState()
	return cs.SupportsDatagrams.Local && cs.SupportsDatagrams.Remote
}

// Listen binds an ephemeral UDP port, emits OnListening synchronously, and begins
// accepting at most one mutual-SPKI + token authenticated peer before acceptTimeout.
func Listen(parentCtx context.Context, cfg ListenConfig, cb Callbacks) (*Session, ListenInfo, error) {
	if cfg.Identity == nil {
		return nil, ListenInfo{}, errors.New("identity is required")
	}
	if len(cfg.Token) == 0 || len(cfg.Token) > MaxTokenBytes {
		return nil, ListenInfo{}, ErrInvalidToken
	}
	acceptTimeout := cfg.AcceptTimeout
	if acceptTimeout <= 0 {
		acceptTimeout = DefaultAcceptTimeout
	}

	pc, err := listenUDP(cfg.Bind)
	if err != nil {
		return nil, ListenInfo{}, fmt.Errorf("bind UDP %q: %w", cfg.Bind, err)
	}
	udpAddr, ok := pc.LocalAddr().(*net.UDPAddr)
	if !ok {
		_ = pc.Close()
		return nil, ListenInfo{}, fmt.Errorf("unexpected packet addr type %T", pc.LocalAddr())
	}

	tr := newTransport(pc)
	s := newSession(parentCtx, stateListening, pc, tr, nil, cb, cfg.LogWriter)
	onReject := func(rejectErr error) {
		s.mu.Lock()
		s.lastRejectErr = rejectErr
		s.mu.Unlock()
		s.logf("quic-helper: rejected peer handshake: %v\n", rejectErr)
	}
	tlsCfg := tlsutil.ServerTLSConfig(cfg.Identity, cfg.PeerSPKI, onReject)
	ln, err := tr.Listen(tlsCfg, defaultQUICConfig())
	if err != nil {
		s.cancel()
		_ = tr.Close()
		_ = pc.Close()
		return nil, ListenInfo{}, fmt.Errorf("quic listen: %w", err)
	}
	s.mu.Lock()
	s.ln = ln
	s.mu.Unlock()

	info := ListenInfo{
		Port:       uint16(udpAddr.Port),
		Addr:       udpAddr.String(),
		SPKISHA256: cfg.Identity.SPKISHA256Hex,
	}

	// Emit listening synchronously BEFORE starting acceptLoop so listening always
	// precedes any accept_timeout, auth_failed, or connected event.
	if cb.OnListening != nil {
		cb.OnListening(info)
	}

	tokenCopy := make([]byte, len(cfg.Token))
	copy(tokenCopy, cfg.Token)

	s.watchWG.Add(1)
	go s.acceptLoop(ln, acceptTimeout, tokenCopy, cfg.ReqID)
	return s, info, nil
}

func (s *Session) acceptLoop(ln *quic.Listener, acceptTimeout time.Duration, expectedToken []byte, reqID *uint32) {
	defer s.watchWG.Done()

	acceptCtx, acceptCancel := context.WithTimeout(s.ctx, acceptTimeout)
	defer acceptCancel()

	conn, err := ln.Accept(acceptCtx)
	if err != nil {
		var rejectErr error
		s.mu.Lock()
		alreadyClosed := s.closed
		rejectErr = s.lastRejectErr
		if !alreadyClosed {
			s.closed = true
			s.state = stateClosed
		}
		tr := s.tr
		pc := s.pc
		s.ln = nil
		s.tr = nil
		s.pc = nil
		s.mu.Unlock()

		_ = ln.Close()
		if tr != nil {
			_ = tr.Close()
		}
		if pc != nil {
			_ = pc.Close()
		}
		if alreadyClosed || s.ctx.Err() != nil {
			return
		}
		// Free the runner's slot before the host hears of the end, so that
		// a listen it sends at once is not refused as busy.
		s.notifyFinished()
		if errors.Is(err, context.DeadlineExceeded) || acceptCtx.Err() == context.DeadlineExceeded {
			msg := "accept timeout exceeded"
			if rejectErr != nil {
				msg = fmt.Sprintf("accept timeout exceeded (last handshake rejection: %v)", rejectErr)
			}
			s.emitError(reqID, "accept_timeout", msg)
		} else {
			s.emitError(reqID, "accept_failed", err.Error())
		}
		return
	}

	// Verify one-time auth token on internal stream 0 before accepting connection.
	if err := performServerAuth(s.ctx, conn, expectedToken); err != nil {
		_ = conn.CloseWithError(AppErrAuthFailed, "invalid auth token")

		s.mu.Lock()
		alreadyClosed := s.closed
		if !alreadyClosed {
			s.closed = true
			s.state = stateClosed
		}
		tr := s.tr
		pc := s.pc
		s.ln = nil
		s.tr = nil
		s.pc = nil
		s.mu.Unlock()

		_ = ln.Close()
		if tr != nil {
			_ = tr.Close()
		}
		if pc != nil {
			_ = pc.Close()
		}
		if !alreadyClosed {
			code := "auth_failed"
			var te *quic.TransportError
			if errors.As(err, &te) && isCryptoError(te.ErrorCode) {
				code = "spki_mismatch"
			}
			s.notifyFinished()
			s.emitError(reqID, code, err.Error())
		}
		return
	}

	// Close listener immediately so no other peer can connect on this UDP port.
	_ = ln.Close()

	s.activateConn(conn)
}

// Dial asynchronously connects to a remote QUIC listener, verifying mutual SPKI
// pinning and internal stream-0 token authentication.
func Dial(parentCtx context.Context, cfg DialConfig, cb Callbacks) (*Session, error) {
	if cfg.Identity == nil {
		return nil, errors.New("identity is required")
	}
	if cfg.Addr == "" {
		return nil, errors.New("addr is required")
	}
	if len(cfg.Token) == 0 || len(cfg.Token) > MaxTokenBytes {
		return nil, ErrInvalidToken
	}
	timeout := cfg.Timeout
	if timeout <= 0 {
		timeout = DefaultDialTimeout
	}

	raddr, err := net.ResolveUDPAddr("udp", cfg.Addr)
	if err != nil {
		return nil, fmt.Errorf("resolve UDP addr %q: %w", cfg.Addr, err)
	}

	var pc net.PacketConn
	if raddr.IP != nil && raddr.IP.To4() != nil {
		pc, err = net.ListenPacket("udp4", "0.0.0.0:0")
	} else {
		pc, err = net.ListenPacket("udp6", "[::]:0")
		if err != nil {
			pc, err = net.ListenPacket("udp", ":0")
		}
	}
	if err != nil {
		return nil, fmt.Errorf("bind local UDP socket: %w", err)
	}

	tr := newTransport(pc)
	s := newSession(parentCtx, stateDialing, pc, tr, nil, cb, cfg.LogWriter)

	tokenCopy := make([]byte, len(cfg.Token))
	copy(tokenCopy, cfg.Token)

	s.watchWG.Add(1)
	go s.dialLoop(tr, raddr, cfg.Identity, cfg.PeerSPKI, tokenCopy, timeout, cfg.ReqID)
	return s, nil
}

func (s *Session) dialLoop(tr *quic.Transport, raddr *net.UDPAddr, id *tlsutil.Identity, peerSPKI [sha256.Size]byte, token []byte, timeout time.Duration, reqID *uint32) {
	defer s.watchWG.Done()

	onReject := func(rejectErr error) {
		s.mu.Lock()
		s.lastRejectErr = rejectErr
		s.mu.Unlock()
		s.logf("quic-helper: rejected server certificate: %v\n", rejectErr)
	}
	tlsCfg := tlsutil.ClientTLSConfig(id, peerSPKI, onReject)

	dialCtx, dialCancel := context.WithTimeout(s.ctx, timeout)
	defer dialCancel()

	conn, err := tr.Dial(dialCtx, raddr, tlsCfg, defaultQUICConfig())
	if err != nil {
		var rejectErr error
		s.mu.Lock()
		alreadyClosed := s.closed
		rejectErr = s.lastRejectErr
		if !alreadyClosed {
			s.closed = true
			s.state = stateClosed
		}
		pc := s.pc
		s.tr = nil
		s.pc = nil
		s.mu.Unlock()

		_ = tr.Close()
		if pc != nil {
			_ = pc.Close()
		}
		if alreadyClosed || s.ctx.Err() != nil {
			return
		}
		code := "dial_failed"
		var te *quic.TransportError
		if errors.Is(err, tlsutil.ErrSPKIMismatch) || errors.Is(rejectErr, tlsutil.ErrSPKIMismatch) ||
			(errors.As(err, &te) && isCryptoError(te.ErrorCode)) {
			code = "spki_mismatch"
		} else if errors.Is(err, context.DeadlineExceeded) || dialCtx.Err() == context.DeadlineExceeded {
			code = "dial_timeout"
		}
		s.notifyFinished()
		s.emitError(reqID, code, err.Error())
		return
	}

	if err := performClientAuth(dialCtx, conn, token); err != nil {
		_ = conn.CloseWithError(AppErrAuthFailed, "auth failed")

		s.mu.Lock()
		alreadyClosed := s.closed
		if !alreadyClosed {
			s.closed = true
			s.state = stateClosed
		}
		pc := s.pc
		s.tr = nil
		s.pc = nil
		s.mu.Unlock()

		_ = tr.Close()
		if pc != nil {
			_ = pc.Close()
		}
		if !alreadyClosed {
			code := "auth_failed"
			var te *quic.TransportError
			if errors.As(err, &te) && isCryptoError(te.ErrorCode) {
				code = "spki_mismatch"
			}
			s.notifyFinished()
			s.emitError(reqID, code, err.Error())
		}
		return
	}

	s.activateConn(conn)
}

func (s *Session) activateConn(conn *quic.Conn) {
	s.mu.Lock()
	if s.closed {
		tr := s.tr
		pc := s.pc
		s.ln = nil
		s.tr = nil
		s.pc = nil
		s.mu.Unlock()
		_ = conn.CloseWithError(AppErrNormalClose, "closed")
		if tr != nil {
			_ = tr.Close()
		}
		if pc != nil {
			_ = pc.Close()
		}
		return
	}
	s.ln = nil
	s.conn = conn
	s.state = stateConnected
	hasDatagrams := datagramsSupported(conn)
	remoteAddr := conn.RemoteAddr().String()
	// Reserve ioWG and watchWG counts while holding s.mu so Close() cannot call Wait() early.
	s.ioWG.Add(1) // acceptStreamsLoop
	if hasDatagrams {
		s.ioWG.Add(1) // receiveDatagramsLoop
	}
	s.watchWG.Add(1) // watchConnCloseLoop
	s.mu.Unlock()

	// Emit connected synchronously BEFORE launching accept/datagram loops so
	// connected strictly precedes any remote streamOpened or DATAGRAM frame.
	if s.cb.OnConnected != nil {
		s.cb.OnConnected(remoteAddr, hasDatagrams)
	}

	go s.acceptStreamsLoop(conn)
	if hasDatagrams {
		go s.receiveDatagramsLoop(conn)
	}
	go s.watchConnCloseLoop(conn)
}

func (s *Session) acceptStreamsLoop(conn *quic.Conn) {
	defer s.ioWG.Done()

	for {
		qs, err := conn.AcceptStream(s.ctx)
		if err != nil {
			return
		}
		s.registerStream(qs, "remote", nil)
	}
}

func (s *Session) receiveDatagramsLoop(conn *quic.Conn) {
	defer s.ioWG.Done()

	for {
		data, err := conn.ReceiveDatagram(s.ctx)
		if err != nil {
			return
		}
		if s.cb.OnDatagram != nil {
			s.cb.OnDatagram(data)
		}
	}
}

func (s *Session) watchConnCloseLoop(conn *quic.Conn) {
	defer s.watchWG.Done()

	select {
	case <-conn.Context().Done():
	case <-s.ctx.Done():
		return
	}

	reason := classifyCloseReason(context.Cause(conn.Context()))

	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.closed = true
	s.state = stateClosed
	tr := s.tr
	pc := s.pc
	streams := s.drainStreamsLocked()
	s.conn = nil
	s.tr = nil
	s.pc = nil
	s.mu.Unlock()

	s.cancel()
	for _, ms := range streams {
		ms.mu.Lock()
		dropped := ms.clearWriteQueueLocked()
		ms.mu.Unlock()
		releaseWriteOps(dropped)
		ms.signalReset()
		ms.qstream.CancelRead(StreamErrReset)
		ms.qstream.CancelWrite(StreamErrReset)
	}
	if tr != nil {
		_ = tr.Close()
	}
	if pc != nil {
		_ = pc.Close()
	}

	// Wait for all stream/datagram I/O goroutines to finish before emitting closed.
	s.ioWG.Wait()

	s.notifyFinished()
	if s.cb.OnClosed != nil {
		s.cb.OnClosed(reason)
	}
}

func isCryptoError(code quic.TransportErrorCode) bool {
	// RFC 9000 Section 20.1: CRYPTO_ERROR occupies 0x0100..0x01ff (0x0100 + TLS alert).
	return code >= 0x0100 && code <= 0x01ff
}

func classifyCloseReason(cause error) string {
	if cause == nil {
		return "closed"
	}
	var appErr *quic.ApplicationError
	if errors.As(cause, &appErr) {
		if appErr.ErrorCode == AppErrNormalClose && appErr.ErrorMessage != "" {
			return appErr.ErrorMessage
		}
		if appErr.ErrorMessage != "" {
			return fmt.Sprintf("app_error:%d:%s", appErr.ErrorCode, appErr.ErrorMessage)
		}
		return fmt.Sprintf("app_error:%d", appErr.ErrorCode)
	}
	var idleErr *quic.IdleTimeoutError
	if errors.As(cause, &idleErr) {
		return "idle_timeout"
	}
	var srErr *quic.StatelessResetError
	if errors.As(cause, &srErr) {
		return "stateless_reset"
	}
	var te *quic.TransportError
	if errors.As(cause, &te) {
		return fmt.Sprintf("transport_error:%s", te.ErrorCode.String())
	}
	return cause.Error()
}

// OpenStream opens a new local bidirectional QUIC stream asynchronously so
// stream credit pressure never blocks the stdin command loop.
func (s *Session) OpenStream(reqID *uint32) {
	s.mu.Lock()
	if s.closed || s.state != stateConnected || s.conn == nil {
		s.mu.Unlock()
		s.emitError(reqID, "not_connected", "session is not connected")
		return
	}
	conn := s.conn
	s.ioWG.Add(1)
	s.mu.Unlock()

	go func() {
		defer s.ioWG.Done()
		qs, err := conn.OpenStreamSync(s.ctx)
		if err != nil {
			if !s.isClosed() {
				s.emitError(reqID, "open_stream_failed", err.Error())
			}
			return
		}
		s.registerStream(qs, "local", reqID)
	}()
}

func (s *Session) allocStreamIDLocked() uint32 {
	for {
		id := s.nextStreamID
		s.nextStreamID++
		if id == 0 {
			continue
		}
		if _, exists := s.streams[id]; !exists {
			return id
		}
	}
}

func (s *Session) registerStream(qs *quic.Stream, initiator string, reqID *uint32) {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		qs.CancelRead(StreamErrReset)
		qs.CancelWrite(StreamErrReset)
		return
	}
	id := s.allocStreamIDLocked()
	ms := newMuxStream(id, qs, frame.StreamCreditInitialBytes)
	s.streams[id] = ms
	s.ioWG.Add(2) // readerLoop + writerLoop
	s.mu.Unlock()

	// Emit streamOpened synchronously BEFORE launching readerLoop so streamOpened
	// always arrives on stdout before any STREAM_DATA/FIN/RESET for id.
	if s.cb.OnStreamOpened != nil {
		s.cb.OnStreamOpened(id, initiator, reqID)
	}

	go s.writerLoop(ms)
	go s.readerLoop(ms)
}

// WriteStream enqueues raw payload bytes onto the logical stream's byte-bounded
// writer queue without blocking. Callers retain ownership of data's backing slice.
func (s *Session) WriteStream(streamID uint32, data []byte) {
	s.WriteStreamPooled(streamID, data, false)
}

// WriteStreamPooled enqueues raw payload bytes onto the logical stream's
// byte-bounded writer queue without blocking, taking ownership of pooled buffers.
// Exceeding the stream's byte credit resets only that stream and emits an error
// instead of blocking the stdio reader loop.
func (s *Session) WriteStreamPooled(streamID uint32, data []byte, pooled bool) {
	if len(data) == 0 {
		if pooled {
			frame.PutBodyBuf(data)
		}
		return
	}
	ms := s.getStream(streamID)
	if ms == nil {
		if pooled {
			frame.PutBodyBuf(data)
		}
		return
	}
	charge := frame.StreamCreditCharge(len(data))

	ms.mu.Lock()
	if ms.writeDone || ms.writeFinQueued || ms.localReset {
		ms.mu.Unlock()
		if pooled {
			frame.PutBodyBuf(data)
		}
		return
	}
	if uint64(ms.writeQueued)+uint64(charge) > uint64(ms.writeCap) {
		queued := ms.writeQueued
		capBytes := ms.writeCap
		ms.mu.Unlock()
		if pooled {
			frame.PutBodyBuf(data)
		}
		s.resetStreamOverflow(streamID, queued, charge, capBytes)
		return
	}
	ms.writeQueued += charge
	ms.writeQueue = append(ms.writeQueue, writeOp{data: data, charge: charge, pooled: pooled})
	ms.mu.Unlock()
	ms.notifyWrite()
}

// FinStream enqueues a half-close FIN after all previously queued data on streamID
// without blocking the stdio reader loop.
func (s *Session) FinStream(streamID uint32) {
	ms := s.getStream(streamID)
	if ms == nil {
		return
	}
	ms.mu.Lock()
	if ms.writeDone || ms.writeFinQueued || ms.localReset {
		ms.mu.Unlock()
		return
	}
	ms.writeFinQueued = true
	ms.writeQueue = append(ms.writeQueue, writeOp{fin: true})
	ms.mu.Unlock()
	ms.notifyWrite()
}

// GrantStreamCredit adds incremental host receive credit to streamID, waking
// readerLoop if it was paused waiting for per-stream credit.
func (s *Session) GrantStreamCredit(streamID, grantBytes uint32) {
	if grantBytes == 0 {
		return
	}
	ms := s.getStream(streamID)
	if ms == nil {
		return
	}
	ms.mu.Lock()
	if ms.readDone || ms.localReset {
		ms.mu.Unlock()
		return
	}
	next := uint64(ms.readCredit) + uint64(grantBytes)
	if next > math.MaxUint32 {
		next = math.MaxUint32
	}
	ms.readCredit = uint32(next)
	ms.mu.Unlock()
	ms.notifyReadCredit()
}

func (s *Session) resetStreamOverflow(streamID, queued, charge, capBytes uint32) {
	s.mu.Lock()
	ms := s.streams[streamID]
	delete(s.streams, streamID)
	s.mu.Unlock()
	if ms != nil {
		ms.mu.Lock()
		ms.localReset = true
		ms.readDone = true
		ms.writeDone = true
		dropped := ms.clearWriteQueueLocked()
		ms.mu.Unlock()
		releaseWriteOps(dropped)

		ms.signalReset()
		ms.qstream.CancelRead(StreamErrReset)
		ms.qstream.CancelWrite(StreamErrReset)
	}
	if !s.isClosed() {
		if s.cb.OnStreamReset != nil {
			s.cb.OnStreamReset(streamID, "credit_overflow")
		}
		s.emitError(nil, "stream_credit_overflow",
			fmt.Sprintf("stream %d exceeded pipe write credit (%d + %d > %d)", streamID, queued, charge, capBytes))
	}
}

// ResetStream aborts both directions of streamID immediately without blocking.
func (s *Session) ResetStream(streamID uint32) {
	s.mu.Lock()
	ms := s.streams[streamID]
	delete(s.streams, streamID)
	s.mu.Unlock()
	if ms == nil {
		return
	}

	ms.mu.Lock()
	ms.localReset = true
	ms.readDone = true
	ms.writeDone = true
	dropped := ms.clearWriteQueueLocked()
	ms.mu.Unlock()
	releaseWriteOps(dropped)

	ms.signalReset()
	ms.qstream.CancelRead(StreamErrReset)
	ms.qstream.CancelWrite(StreamErrReset)
}

// SendDatagram transmits an unreliable RFC 9221 datagram if connected and supported.
func (s *Session) SendDatagram(data []byte) {
	s.mu.Lock()
	if s.closed || s.state != stateConnected || s.conn == nil {
		s.mu.Unlock()
		return
	}
	conn := s.conn
	s.mu.Unlock()

	if err := conn.SendDatagram(data); err != nil {
		s.logf("quic-helper: send datagram failed: %v\n", err)
	}
}

func (s *Session) popWriteOp(ms *muxStream) (writeOp, bool) {
	for {
		ms.mu.Lock()
		if ms.localReset || ms.writeDone {
			dropped := ms.clearWriteQueueLocked()
			ms.mu.Unlock()
			releaseWriteOps(dropped)
			return writeOp{}, false
		}
		if ms.writeHead < len(ms.writeQueue) {
			op := ms.writeQueue[ms.writeHead]
			ms.writeQueue[ms.writeHead] = writeOp{}
			ms.writeHead++
			if ms.writeHead == len(ms.writeQueue) {
				ms.writeQueue = ms.writeQueue[:0]
				ms.writeHead = 0
			} else if ms.writeHead >= 32 && ms.writeHead*2 >= len(ms.writeQueue) {
				remaining := copy(ms.writeQueue, ms.writeQueue[ms.writeHead:])
				for i := remaining; i < len(ms.writeQueue); i++ {
					ms.writeQueue[i] = writeOp{}
				}
				ms.writeQueue = ms.writeQueue[:remaining]
				ms.writeHead = 0
			}
			ms.mu.Unlock()
			return op, true
		}
		ms.mu.Unlock()

		select {
		case <-ms.writeNotify:
		case <-ms.resetCh:
			return writeOp{}, false
		case <-s.ctx.Done():
			return writeOp{}, false
		}
	}
}

func (s *Session) writerLoop(ms *muxStream) {
	defer s.ioWG.Done()

	for {
		op, ok := s.popWriteOp(ms)
		if !ok {
			s.markStreamWriteDone(ms)
			return
		}
		if op.fin {
			_ = ms.qstream.Close()
			s.markStreamWriteDone(ms)
			return
		}
		if len(op.data) == 0 {
			if op.pooled {
				frame.PutBodyBuf(op.data)
			}
			continue
		}
		_, err := ms.qstream.Write(op.data)
		if op.pooled {
			frame.PutBodyBuf(op.data)
		}
		if err != nil {
			ms.mu.Lock()
			dropped := ms.clearWriteQueueLocked()
			ms.mu.Unlock()
			releaseWriteOps(dropped)

			var se *quic.StreamError
			if errors.As(err, &se) && se.Remote && !s.isClosed() {
				if ms.claimRemoteResetEmit() && s.cb.OnStreamReset != nil {
					s.cb.OnStreamReset(ms.id, fmt.Sprintf("reset:%d", se.ErrorCode))
				}
				ms.qstream.CancelRead(StreamErrReset)
				ms.signalReset()
				s.removeStream(ms.id)
			}
			s.markStreamWriteDone(ms)
			return
		}

		// Decrement writeQueued ONLY after qstream.Write succeeded and BEFORE
		// granting STREAM_CREDIT back to the host, so the host can never observe
		// credit before Go has released the corresponding queue budget.
		var grant uint32
		ms.mu.Lock()
		if op.charge >= ms.writeQueued {
			ms.writeQueued = 0
		} else {
			ms.writeQueued -= op.charge
		}
		ms.writeCreditPending += op.charge
		if !ms.localReset && !ms.writeDone && !ms.writeFinQueued && ms.writeCreditPending >= ms.writeCreditBatch {
			grant = ms.writeCreditPending
			ms.writeCreditPending = 0
		}
		ms.mu.Unlock()

		if grant > 0 && !s.isClosed() && s.cb.OnStreamCredit != nil {
			s.cb.OnStreamCredit(ms.id, grant)
		}
	}
}

func (s *Session) waitReadCredit(ms *muxStream) uint32 {
	for {
		ms.mu.Lock()
		if ms.localReset || ms.readDone {
			ms.mu.Unlock()
			return 0
		}
		if ms.readCredit >= frame.StreamCreditMinCharge {
			avail := ms.readCredit
			ms.mu.Unlock()
			return avail
		}
		ms.mu.Unlock()

		select {
		case <-ms.readCreditNotify:
		case <-ms.resetCh:
			return 0
		case <-s.ctx.Done():
			return 0
		}
	}
}

func (s *Session) readerLoop(ms *muxStream) {
	defer s.ioWG.Done()

	buf := make([]byte, frame.MaxStreamChunk)
	for {
		avail := s.waitReadCredit(ms)
		if avail == 0 {
			s.markStreamReadDone(ms)
			return
		}
		readLen := len(buf)
		if int(avail) < readLen {
			readLen = int(avail)
		}
		n, err := ms.qstream.Read(buf[:readLen])
		if n > 0 && !ms.isLocalReset() && !s.isClosed() {
			charge := frame.StreamCreditCharge(n)
			ms.mu.Lock()
			if charge >= ms.readCredit {
				ms.readCredit = 0
			} else {
				ms.readCredit -= charge
			}
			ms.mu.Unlock()
			if s.cb.OnStreamData != nil {
				s.cb.OnStreamData(ms.id, buf[:n])
			}
		}
		if err != nil {
			if errors.Is(err, io.EOF) {
				if !ms.isLocalReset() && !s.isClosed() && s.cb.OnStreamFin != nil {
					s.cb.OnStreamFin(ms.id)
				}
				s.markStreamReadDone(ms)
				return
			}
			var se *quic.StreamError
			if errors.As(err, &se) && se.Remote && !s.isClosed() {
				if ms.claimRemoteResetEmit() && s.cb.OnStreamReset != nil {
					s.cb.OnStreamReset(ms.id, fmt.Sprintf("reset:%d", se.ErrorCode))
				}
				ms.qstream.CancelWrite(StreamErrReset)
				ms.signalReset()
				s.removeStream(ms.id)
			}
			s.markStreamReadDone(ms)
			return
		}
	}
}

func (s *Session) markStreamReadDone(ms *muxStream) {
	ms.mu.Lock()
	ms.readDone = true
	bothDone := ms.readDone && ms.writeDone
	ms.mu.Unlock()
	if bothDone {
		s.removeStream(ms.id)
	}
}

func (s *Session) markStreamWriteDone(ms *muxStream) {
	ms.mu.Lock()
	ms.writeDone = true
	bothDone := ms.readDone && ms.writeDone
	ms.mu.Unlock()
	if bothDone {
		s.removeStream(ms.id)
	}
}

func (s *Session) getStream(id uint32) *muxStream {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.streams[id]
}

func (s *Session) removeStream(id uint32) {
	s.mu.Lock()
	delete(s.streams, id)
	s.mu.Unlock()
}

func (s *Session) drainStreamsLocked() []*muxStream {
	out := make([]*muxStream, 0, len(s.streams))
	for id, ms := range s.streams {
		out = append(out, ms)
		delete(s.streams, id)
	}
	return out
}

// ActiveStreams returns the number of currently tracked logical streams (for tests).
func (s *Session) ActiveStreams() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.streams)
}

// Close gracefully closes any active QUIC connection, listener, and UDP socket,
// waits for all background goroutines to exit, and invokes OnClosed at most once.
func (s *Session) Close(reason string) {
	if reason == "" {
		reason = "closed"
	}

	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		s.ioWG.Wait()
		s.watchWG.Wait()
		return
	}
	s.closed = true
	s.state = stateClosed
	ln := s.ln
	conn := s.conn
	tr := s.tr
	pc := s.pc
	streams := s.drainStreamsLocked()
	s.ln = nil
	s.conn = nil
	s.tr = nil
	s.pc = nil
	s.mu.Unlock()

	s.cancel()
	if ln != nil {
		_ = ln.Close()
	}
	if conn != nil {
		_ = conn.CloseWithError(AppErrNormalClose, reason)
	}
	for _, ms := range streams {
		ms.mu.Lock()
		dropped := ms.clearWriteQueueLocked()
		ms.mu.Unlock()
		releaseWriteOps(dropped)
		ms.signalReset()
	}
	if tr != nil {
		_ = tr.Close()
	}
	if pc != nil {
		_ = pc.Close()
	}

	s.ioWG.Wait()
	s.watchWG.Wait()

	s.notifyFinished()
	if s.cb.OnClosed != nil {
		s.cb.OnClosed(reason)
	}
}

func (s *Session) isClosed() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.closed
}

func (s *Session) emitError(reqID *uint32, code, msg string) {
	if s.cb.OnError != nil {
		s.cb.OnError(reqID, code, msg)
	}
}

func (s *Session) notifyFinished() {
	if s.cb.OnFinished != nil {
		s.cb.OnFinished()
	}
}

func (s *Session) logf(format string, args ...any) {
	s.logMu.Lock()
	defer s.logMu.Unlock()
	fmt.Fprintf(s.logWriter, format, args...)
}

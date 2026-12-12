package session

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"sync"
	"time"

	"native/quic/internal/frame"
	"native/quic/internal/tlsutil"
)

const (
	// Version is the helper release version printed by --version.
	Version = "0.1.0"
)

// RunnerOptions configures a stdio Runner.
type RunnerOptions struct {
	LogWriter io.Writer
}

type activeSlot struct {
	sess     *Session
	finished bool
}

// Runner drives the length-prefixed binary stdio loop for the quic-go helper.
type Runner struct {
	in        io.Reader
	fw        *frame.Writer
	logWriter io.Writer

	mu       sync.Mutex
	identity *tlsutil.Identity
	slot     *activeSlot
	closing  bool
}

// NewRunner creates a Runner reading binary frames from in and writing frames to out.
func NewRunner(in io.Reader, out io.Writer, opts RunnerOptions) *Runner {
	lw := opts.LogWriter
	if lw == nil {
		lw = io.Discard
	}
	return &Runner{
		in:        in,
		fw:        frame.NewWriter(out),
		logWriter: lw,
	}
}

type readResult struct {
	frame frame.Frame
	err   error
}

// Run generates the helper's ephemeral Ed25519 identity, emits the ready event,
// and serves commands, streams, and datagrams until stdin EOF, ctx cancellation,
// or an explicit shutdown command.
func (r *Runner) Run(ctx context.Context) error {
	defer r.closeAll("helper_shutdown")

	id, err := tlsutil.GenerateIdentity()
	if err != nil {
		return fmt.Errorf("generate ephemeral identity: %w", err)
	}
	r.mu.Lock()
	r.identity = id
	r.mu.Unlock()

	if err := r.fw.WriteEvent(frame.Event{
		Event:      "ready",
		Version:    frame.ProtocolVersion,
		SPKISHA256: id.SPKISHA256Hex,
	}); err != nil {
		return fmt.Errorf("write ready event: %w", err)
	}

	readCh := make(chan readResult, 16)
	go func() {
		br := bufio.NewReaderSize(r.in, frame.StdioBufSize)
		for {
			f, readErr := frame.ReadFramePooled(br)
			readCh <- readResult{frame: f, err: readErr}
			if readErr != nil {
				close(readCh)
				return
			}
		}
	}()

	for {
		select {
		case <-ctx.Done():
			return nil
		case res, ok := <-readCh:
			if !ok {
				return nil
			}
			if res.err != nil {
				if errors.Is(res.err, io.EOF) {
					return nil
				}
				r.sendError(nil, "framing_error", res.err.Error())
				return res.err
			}
			if shutdown := r.dispatch(ctx, res.frame); shutdown {
				return nil
			}
		}
	}
}

// HasActiveSession reports whether a listen, dial, or connected session is active.
func (r *Runner) HasActiveSession() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.slot != nil
}

func (r *Runner) dispatch(ctx context.Context, f frame.Frame) (shutdown bool) {
	releaseBuf := true
	defer func() {
		if releaseBuf && f.Pooled {
			frame.PutBodyBuf(f.Body)
		}
	}()

	switch f.Type {
	case frame.TypeCmd:
		var cmd frame.Command
		if err := json.Unmarshal(f.Body, &cmd); err != nil {
			r.sendError(nil, "invalid_json", err.Error())
			return false
		}
		return r.handleCommand(ctx, cmd)
	case frame.TypeStreamData:
		if f.StreamID == 0 {
			return false
		}
		if sess := r.getActive(); sess != nil {
			releaseBuf = false
			sess.WriteStreamPooled(f.StreamID, f.Body, f.Pooled)
		}
		return false
	case frame.TypeStreamFin:
		if f.StreamID == 0 {
			return false
		}
		if sess := r.getActive(); sess != nil {
			sess.FinStream(f.StreamID)
		}
		return false
	case frame.TypeStreamReset:
		if f.StreamID == 0 {
			return false
		}
		if sess := r.getActive(); sess != nil {
			sess.ResetStream(f.StreamID)
		}
		return false
	case frame.TypeStreamCredit:
		if f.StreamID == 0 {
			r.sendError(nil, "invalid_credit", "STREAM_CREDIT requires non-zero streamId")
			return false
		}
		grant, err := frame.DecodeStreamCredit(f.Body)
		if err != nil {
			r.sendError(nil, "invalid_credit", err.Error())
			return false
		}
		if sess := r.getActive(); sess != nil {
			sess.GrantStreamCredit(f.StreamID, grant)
		}
		return false
	case frame.TypeDatagram:
		if sess := r.getActive(); sess != nil {
			sess.SendDatagram(f.Body)
		}
		return false
	default:
		r.sendError(nil, "unexpected_frame_type", fmt.Sprintf("host sent unexpected frame type 0x%02x", byte(f.Type)))
		return false
	}
}

func (r *Runner) handleCommand(ctx context.Context, cmd frame.Command) (shutdown bool) {
	switch cmd.Op {
	case "shutdown":
		return true
	case "init":
		r.handleInit(cmd)
	case "listen":
		r.handleListen(ctx, cmd)
	case "dial":
		r.handleDial(ctx, cmd)
	case "openStream":
		sess := r.getActive()
		if sess == nil {
			r.sendError(cmd.ReqID, "not_connected", "no active session")
			return false
		}
		sess.OpenStream(cmd.ReqID)
	case "close":
		r.handleClose(cmd)
	default:
		r.sendError(cmd.ReqID, "unknown_op", fmt.Sprintf("unknown command op %q", cmd.Op))
	}
	return false
}

func (r *Runner) handleInit(cmd frame.Command) {
	r.mu.Lock()
	if r.closing {
		r.mu.Unlock()
		r.sendError(cmd.ReqID, "shutting_down", "helper is shutting down")
		return
	}
	if r.slot != nil {
		r.mu.Unlock()
		r.sendError(cmd.ReqID, "session_active", "cannot regenerate identity while session is active")
		return
	}
	r.mu.Unlock()

	id, err := tlsutil.GenerateIdentity()
	if err != nil {
		r.sendError(cmd.ReqID, "identity_failed", err.Error())
		return
	}

	r.mu.Lock()
	if r.slot != nil || r.closing {
		r.mu.Unlock()
		r.sendError(cmd.ReqID, "session_active", "session became active during init")
		return
	}
	r.identity = id
	r.mu.Unlock()

	_ = r.fw.WriteEvent(frame.Event{
		Event:      "identity",
		SPKISHA256: id.SPKISHA256Hex,
		ReqID:      cmd.ReqID,
	})
}

func (r *Runner) resolveIdentity(certPEM, keyPEM string) (*tlsutil.Identity, error) {
	if certPEM != "" || keyPEM != "" {
		if certPEM == "" || keyPEM == "" {
			return nil, errors.New("both certPem and keyPem must be provided together")
		}
		return tlsutil.IdentityFromPEM(certPEM, keyPEM)
	}
	r.mu.Lock()
	id := r.identity
	r.mu.Unlock()
	if id == nil {
		return nil, errors.New("ephemeral identity not initialized")
	}
	return id, nil
}

func (r *Runner) sessionCallbacks(slot *activeSlot) Callbacks {
	return Callbacks{
		OnListening: func(info ListenInfo) {
			_ = r.fw.WriteEvent(frame.Event{
				Event:      "listening",
				Port:       info.Port,
				Addr:       info.Addr,
				SPKISHA256: info.SPKISHA256,
			})
		},
		OnConnected: func(remoteAddr string, datagrams bool) {
			_ = r.fw.WriteEvent(frame.Event{
				Event:      "connected",
				RemoteAddr: remoteAddr,
				Datagrams:  frame.BoolPtr(datagrams),
			})
		},
		OnStreamOpened: func(streamID uint32, initiator string, reqID *uint32) {
			_ = r.fw.WriteEvent(frame.Event{
				Event:     "streamOpened",
				StreamID:  streamID,
				Initiator: initiator,
				ReqID:     reqID,
			})
		},
		OnStreamData: func(streamID uint32, data []byte) {
			_ = r.fw.WriteStreamData(streamID, data)
		},
		OnStreamFin: func(streamID uint32) {
			_ = r.fw.WriteStreamFin(streamID)
		},
		OnStreamReset: func(streamID uint32, code string) {
			_ = r.fw.WriteStreamReset(streamID, code)
		},
		OnStreamCredit: func(streamID, grantBytes uint32) {
			_ = r.fw.WriteStreamCredit(streamID, grantBytes)
		},
		OnDatagram: func(data []byte) {
			_ = r.fw.WriteDatagram(data)
		},
		OnClosed: func(reason string) {
			_ = r.fw.WriteEvent(frame.Event{
				Event:  "closed",
				Reason: reason,
			})
		},
		OnError: func(reqID *uint32, code, message string) {
			r.sendError(reqID, code, message)
		},
		OnFinished: func() {
			r.mu.Lock()
			slot.finished = true
			if r.slot == slot {
				r.slot = nil
			}
			r.mu.Unlock()
		},
	}
}

func (r *Runner) claimSlot(reqID *uint32) *activeSlot {
	r.mu.Lock()
	if r.closing {
		r.mu.Unlock()
		r.sendError(reqID, "shutting_down", "helper is shutting down")
		return nil
	}
	if r.slot != nil {
		r.mu.Unlock()
		r.sendError(reqID, "session_active", "a session is already active")
		return nil
	}
	slot := &activeSlot{}
	r.slot = slot
	r.mu.Unlock()
	return slot
}

func (r *Runner) releaseSlot(slot *activeSlot) {
	r.mu.Lock()
	slot.finished = true
	if r.slot == slot {
		r.slot = nil
	}
	r.mu.Unlock()
}

func (r *Runner) attachSession(slot *activeSlot, sess *Session) {
	r.mu.Lock()
	if slot.finished || r.closing || r.slot != slot {
		r.mu.Unlock()
		sess.Close("helper_shutdown")
		return
	}
	slot.sess = sess
	r.mu.Unlock()
}

func (r *Runner) handleListen(ctx context.Context, cmd frame.Command) {
	peerSPKI, err := tlsutil.ParseSPKISHA256(cmd.PeerSPKISHA256)
	if err != nil {
		r.sendError(cmd.ReqID, "invalid_spki", err.Error())
		return
	}
	tokenBytes, err := validateToken(cmd.Token)
	if err != nil {
		r.sendError(cmd.ReqID, "invalid_token", err.Error())
		return
	}
	id, err := r.resolveIdentity(cmd.CertPEM, cmd.KeyPEM)
	if err != nil {
		r.sendError(cmd.ReqID, "invalid_identity", err.Error())
		return
	}

	slot := r.claimSlot(cmd.ReqID)
	if slot == nil {
		return
	}

	cfg := ListenConfig{
		Bind:          cmd.Bind,
		Identity:      id,
		PeerSPKI:      peerSPKI,
		Token:         tokenBytes,
		AcceptTimeout: time.Duration(cmd.AcceptTimeoutMs) * time.Millisecond,
		ReqID:         cmd.ReqID,
		LogWriter:     r.logWriter,
	}

	sess, _, err := Listen(ctx, cfg, r.sessionCallbacks(slot))
	if err != nil {
		r.releaseSlot(slot)
		r.sendError(cmd.ReqID, "listen_failed", err.Error())
		return
	}
	r.attachSession(slot, sess)
}

func (r *Runner) handleDial(ctx context.Context, cmd frame.Command) {
	if cmd.Addr == "" {
		r.sendError(cmd.ReqID, "invalid_addr", "addr is required")
		return
	}
	peerSPKI, err := tlsutil.ParseSPKISHA256(cmd.PeerSPKISHA256)
	if err != nil {
		r.sendError(cmd.ReqID, "invalid_spki", err.Error())
		return
	}
	tokenBytes, err := validateToken(cmd.Token)
	if err != nil {
		r.sendError(cmd.ReqID, "invalid_token", err.Error())
		return
	}
	id, err := r.resolveIdentity(cmd.CertPEM, cmd.KeyPEM)
	if err != nil {
		r.sendError(cmd.ReqID, "invalid_identity", err.Error())
		return
	}

	slot := r.claimSlot(cmd.ReqID)
	if slot == nil {
		return
	}

	cfg := DialConfig{
		Addr:      cmd.Addr,
		Identity:  id,
		PeerSPKI:  peerSPKI,
		Token:     tokenBytes,
		Timeout:   time.Duration(cmd.TimeoutMs) * time.Millisecond,
		ReqID:     cmd.ReqID,
		LogWriter: r.logWriter,
	}

	sess, err := Dial(ctx, cfg, r.sessionCallbacks(slot))
	if err != nil {
		r.releaseSlot(slot)
		r.sendError(cmd.ReqID, "dial_failed", err.Error())
		return
	}
	r.attachSession(slot, sess)
}

func (r *Runner) handleClose(cmd frame.Command) {
	reason := cmd.Reason
	if reason == "" {
		reason = "closed"
	}
	sess := r.detachActive()
	if sess == nil {
		_ = r.fw.WriteEvent(frame.Event{
			Event:  "closed",
			Reason: reason,
		})
		return
	}
	sess.Close(reason)
}

func (r *Runner) getActive() *Session {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.slot == nil {
		return nil
	}
	return r.slot.sess
}

func (r *Runner) detachActive() *Session {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.slot == nil {
		return nil
	}
	sess := r.slot.sess
	r.slot.finished = true
	r.slot = nil
	return sess
}

func (r *Runner) closeAll(reason string) {
	r.mu.Lock()
	r.closing = true
	var sess *Session
	if r.slot != nil {
		sess = r.slot.sess
		r.slot.finished = true
		r.slot = nil
	}
	r.mu.Unlock()

	if sess != nil {
		sess.Close(reason)
	}
	r.fw.Close()
}

func (r *Runner) sendError(reqID *uint32, code, msg string) {
	_ = r.fw.WriteEvent(frame.Event{
		Event:   "error",
		ReqID:   reqID,
		Code:    code,
		Message: msg,
	})
}

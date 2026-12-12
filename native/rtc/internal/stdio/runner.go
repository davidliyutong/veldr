// Package stdio drives the private length-prefixed binary stdio loop for the
// WebRTC L0 transport helper, multiplexing bounded PeerConnection sessions
// keyed by session ID (sid) and tearing down cleanly on stdin EOF, SIGTERM,
// or an explicit shutdown command.
package stdio

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"sync"

	"github.com/pion/webrtc/v4"

	"native/rtc/internal/peer"
	"native/rtc/internal/proto"
)

const (
	// Version is reported in the initial ready event.
	Version = "0.1.0"

	// DefaultMaxSessions bounds concurrent WebRTC sessions in a single helper process.
	DefaultMaxSessions = 64

	// AbsoluteMaxSessions is the hard ceiling on --max-sessions.
	AbsoluteMaxSessions = 256
)

// Options configures a Runner.
type Options struct {
	MaxSessions   int
	AllowLoopback bool
	LogWriter     io.Writer
}

// Runner owns the stdio transport loop and active WebRTC peer sessions.
type Runner struct {
	in            io.Reader
	fw            *proto.FrameWriter
	maxSessions   int
	allowLoopback bool
	logWriter     io.Writer

	mu       sync.Mutex
	sessions map[uint32]*peer.Session
	closing  bool
}

// NewRunner creates a Runner reading frames from in and writing frames to out.
func NewRunner(in io.Reader, out io.Writer, opts Options) *Runner {
	maxSess := opts.MaxSessions
	if maxSess <= 0 {
		maxSess = DefaultMaxSessions
	}
	if maxSess > AbsoluteMaxSessions {
		maxSess = AbsoluteMaxSessions
	}
	return &Runner{
		in:            in,
		fw:            proto.NewFrameWriter(out),
		maxSessions:   maxSess,
		allowLoopback: opts.AllowLoopback,
		logWriter:     opts.LogWriter,
		sessions:      make(map[uint32]*peer.Session),
	}
}

type readResult struct {
	frame proto.Frame
	err   error
}

// Run serves commands and data frames until stdin EOF, ctx cancellation,
// or an explicit shutdown command. Always closes all active sessions before returning.
func (r *Runner) Run(ctx context.Context) error {
	defer r.closeAll("helper_shutdown")

	if err := r.fw.WriteEvent(0, proto.Event{
		Op:       "ready",
		Protocol: proto.ProtocolVersion,
		Version:  Version,
		MaxFrame: proto.MaxFramePayload,
	}); err != nil {
		return fmt.Errorf("write ready event: %w", err)
	}

	readCh := make(chan readResult, 16)
	go func() {
		br := bufio.NewReaderSize(r.in, proto.StdioBufSize)
		for {
			frame, err := proto.ReadFrame(br)
			readCh <- readResult{frame: frame, err: err}
			if err != nil {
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
				_ = r.fw.WriteEvent(0, proto.Event{
					Op:      "error",
					Code:    "framing_error",
					Message: res.err.Error(),
				})
				return res.err
			}
			if shutdown := r.dispatch(res.frame); shutdown {
				return nil
			}
		}
	}
}

// ActiveSessions returns the number of currently registered peer sessions.
func (r *Runner) ActiveSessions() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.sessions)
}

func (r *Runner) dispatch(f proto.Frame) (shutdown bool) {
	switch f.Type {
	case proto.FrameCmd:
		var cmd proto.Command
		if err := json.Unmarshal(f.Body, &cmd); err != nil {
			r.sendError(f.SID, "invalid_json", err.Error(), "")
			return false
		}
		return r.handleCommand(f.SID, cmd)
	case proto.FrameData:
		sess := r.getSession(f.SID)
		if sess == nil {
			r.sendError(f.SID, "unknown_session", fmt.Sprintf("session %d not found", f.SID), "data")
			return false
		}
		if err := sess.Send(f.Lane, f.Body); err != nil {
			r.sendError(f.SID, "send_failed", err.Error(), "data")
		}
		return false
	case proto.FrameCredit:
		grant, err := proto.DecodeCreditBody(f.Body)
		if err != nil {
			r.sendError(f.SID, "invalid_credit", err.Error(), "credit")
			return false
		}
		sess := r.getSession(f.SID)
		if sess == nil {
			// Credit may arrive concurrently with session teardown; ignore cleanly.
			return false
		}
		sess.GrantRecvCredit(f.Lane, grant)
		return false
	default:
		r.sendError(f.SID, "unexpected_frame_type", fmt.Sprintf("host sent unexpected frame type 0x%02x", f.Type), "")
		return false
	}
}

func (r *Runner) handleCommand(sid uint32, cmd proto.Command) (shutdown bool) {
	if cmd.Op == "shutdown" {
		return true
	}
	if sid == 0 {
		r.sendError(0, "invalid_session_id", "session command requires sid > 0", cmd.Op)
		return false
	}

	switch cmd.Op {
	case "init":
		r.handleInit(sid, cmd)
	case "createOffer":
		sess := r.getSession(sid)
		if sess == nil {
			r.sendError(sid, "unknown_session", fmt.Sprintf("session %d not found", sid), cmd.Op)
			return false
		}
		if _, err := sess.CreateOffer(cmd.ICERestart); err != nil {
			r.sendError(sid, "offer_failed", err.Error(), cmd.Op)
		}
	case "createAnswer":
		sess := r.getSession(sid)
		if sess == nil {
			r.sendError(sid, "unknown_session", fmt.Sprintf("session %d not found", sid), cmd.Op)
			return false
		}
		if _, err := sess.CreateAnswer(); err != nil {
			r.sendError(sid, "answer_failed", err.Error(), cmd.Op)
		}
	case "setRemoteDescription":
		sess := r.getSession(sid)
		if sess == nil {
			r.sendError(sid, "unknown_session", fmt.Sprintf("session %d not found", sid), cmd.Op)
			return false
		}
		if err := sess.SetRemoteDescription(cmd.Type, cmd.SDP); err != nil {
			r.sendError(sid, "remote_desc_failed", err.Error(), cmd.Op)
		} else {
			_ = r.fw.WriteEvent(sid, proto.Event{Op: "ack", OpRef: cmd.Op})
		}
	case "addIceCandidate":
		sess := r.getSession(sid)
		if sess == nil {
			r.sendError(sid, "unknown_session", fmt.Sprintf("session %d not found", sid), cmd.Op)
			return false
		}
		init := webrtc.ICECandidateInit{
			Candidate:        cmd.Candidate,
			SDPMid:           cmd.SDPMid,
			SDPMLineIndex:    cmd.SDPMLineIndex,
			UsernameFragment: cmd.UsernameFragment,
		}
		if err := sess.AddICECandidate(init); err != nil {
			r.sendError(sid, "ice_candidate_failed", err.Error(), cmd.Op)
		}
	case "iceRestart":
		sess := r.getSession(sid)
		if sess == nil {
			r.sendError(sid, "unknown_session", fmt.Sprintf("session %d not found", sid), cmd.Op)
			return false
		}
		if _, err := sess.ICERestart(); err != nil {
			r.sendError(sid, "ice_restart_failed", err.Error(), cmd.Op)
		}
	case "close":
		sess := r.removeSession(sid)
		if sess == nil {
			_ = r.fw.WriteEvent(sid, proto.Event{Op: "closed", Reason: cmd.Reason})
			return false
		}
		reason := cmd.Reason
		if reason == "" {
			reason = "closed"
		}
		sess.Close(reason)
	default:
		r.sendError(sid, "unknown_op", fmt.Sprintf("unknown command op %q", cmd.Op), cmd.Op)
	}
	return false
}

func (r *Runner) handleInit(sid uint32, cmd proto.Command) {
	r.mu.Lock()
	if r.closing {
		r.mu.Unlock()
		r.sendError(sid, "shutting_down", "helper is shutting down", "init")
		return
	}
	if _, exists := r.sessions[sid]; exists {
		r.mu.Unlock()
		r.sendError(sid, "duplicate_session", fmt.Sprintf("session %d already exists", sid), "init")
		return
	}
	if len(r.sessions) >= r.maxSessions {
		r.mu.Unlock()
		r.sendError(sid, "max_sessions_reached", fmt.Sprintf("session limit %d reached", r.maxSessions), "init")
		return
	}
	r.mu.Unlock()

	iceServers := make([]webrtc.ICEServer, 0, len(cmd.ICEServers))
	for _, srv := range cmd.ICEServers {
		iceServers = append(iceServers, webrtc.ICEServer{
			URLs:           srv.URLs,
			Username:       srv.Username,
			Credential:     srv.Credential,
			CredentialType: webrtc.ICECredentialTypePassword,
		})
	}

	enableMedia := true
	if cmd.EnableMedia != nil {
		enableMedia = *cmd.EnableMedia
	}

	cfg := peer.Config{
		SessionID:       sid,
		Role:            cmd.Role,
		ICEServers:      iceServers,
		HighWaterMark:   cmd.HighWaterMark,
		LowWaterMark:    cmd.LowWaterMark,
		InboundCredit:   cmd.InboundCredit,
		MaxMessageSize:  cmd.MaxMessageSize,
		MaxMessageCap:   cmd.MaxMessageCap,
		EnableMedia:     enableMedia,
		IncludeLoopback: r.allowLoopback || cmd.IncludeLoopback,
		LogWriter:       r.logWriter,
	}

	cb := peer.Callbacks{
		OnData: func(lane proto.LaneID, payload []byte) {
			_ = r.fw.WriteData(sid, lane, payload)
		},
		OnPause: func(lane proto.LaneID, buffered uint64) {
			_ = r.fw.WritePause(sid, lane, buffered)
		},
		OnDrain: func(lane proto.LaneID, buffered uint64) {
			_ = r.fw.WriteDrain(sid, lane, buffered)
		},
		OnCredit: func(lane proto.LaneID, grant uint32) {
			_ = r.fw.WriteCredit(sid, lane, grant)
		},
		OnEvent: func(ev proto.Event) {
			_ = r.fw.WriteEvent(sid, ev)
		},
		OnClosed: func(reason string) {
			r.removeSession(sid)
			_ = r.fw.WriteEvent(sid, proto.Event{
				Op:     "closed",
				Reason: reason,
			})
		},
	}

	sess, err := peer.NewSession(cfg, cb)
	if err != nil {
		r.sendError(sid, "init_failed", err.Error(), "init")
		return
	}

	r.mu.Lock()
	if r.closing {
		r.mu.Unlock()
		sess.Close("helper_shutdown")
		return
	}
	r.sessions[sid] = sess
	r.mu.Unlock()

	_ = r.fw.WriteEvent(sid, proto.Event{Op: "ack", OpRef: "init"})
}

func (r *Runner) getSession(sid uint32) *peer.Session {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.sessions[sid]
}

func (r *Runner) removeSession(sid uint32) *peer.Session {
	r.mu.Lock()
	defer r.mu.Unlock()
	sess := r.sessions[sid]
	delete(r.sessions, sid)
	return sess
}

func (r *Runner) closeAll(reason string) {
	r.mu.Lock()
	r.closing = true
	sessions := make([]*peer.Session, 0, len(r.sessions))
	for sid, sess := range r.sessions {
		sessions = append(sessions, sess)
		delete(r.sessions, sid)
	}
	r.mu.Unlock()

	for _, sess := range sessions {
		sess.Close(reason)
	}
	r.fw.Close()
}

func (r *Runner) sendError(sid uint32, code, msg, opRef string) {
	_ = r.fw.WriteEvent(sid, proto.Event{
		Op:      "error",
		Code:    code,
		Message: msg,
		OpRef:   opRef,
	})
}

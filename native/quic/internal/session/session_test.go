package session

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"net"
	"sync"
	"testing"
	"time"

	"native/quic/internal/frame"
	"native/quic/internal/tlsutil"
)

type testHelper struct {
	t      *testing.T
	inW    *io.PipeWriter
	outR   *io.PipeReader
	fw     *frame.Writer
	runner *Runner
	frames chan frame.Frame
	doneCh chan error
	exited chan struct{}
	spki   string
}

func startHelper(t *testing.T, ctx context.Context) *testHelper {
	t.Helper()
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()

	r := NewRunner(inR, outW, RunnerOptions{LogWriter: io.Discard})
	h := &testHelper{
		t:      t,
		inW:    inW,
		outR:   outR,
		fw:     frame.NewWriter(inW),
		runner: r,
		frames: make(chan frame.Frame, 512),
		doneCh: make(chan error, 1),
		exited: make(chan struct{}),
	}

	go func() {
		err := r.Run(ctx)
		_ = outW.Close()
		h.doneCh <- err
		close(h.exited)
	}()

	go func() {
		defer close(h.frames)
		for {
			f, err := frame.ReadFrame(outR)
			if err != nil {
				return
			}
			h.frames <- f
		}
	}()

	t.Cleanup(func() {
		_ = inW.Close()
		_ = outR.Close()
		select {
		case <-h.exited:
		case <-time.After(5 * time.Second):
			t.Errorf("helper did not exit cleanly during cleanup")
		}
	})

	ready := h.expectEvent(5*time.Second, "ready")
	if ready.Version != frame.ProtocolVersion {
		t.Fatalf("ready version = %d, want %d", ready.Version, frame.ProtocolVersion)
	}
	if len(ready.SPKISHA256) != 64 {
		t.Fatalf("ready spkiSha256 length = %d, want 64", len(ready.SPKISHA256))
	}
	h.spki = ready.SPKISHA256
	return h
}

func decodeEvent(t *testing.T, f frame.Frame) frame.Event {
	t.Helper()
	if f.Type != frame.TypeEvent {
		t.Fatalf("expected TypeEvent (0x02), got 0x%02x (streamId=%d)", byte(f.Type), f.StreamID)
	}
	if f.StreamID != 0 {
		t.Fatalf("expected EVENT streamId=0, got %d", f.StreamID)
	}
	var ev frame.Event
	if err := json.Unmarshal(f.Body, &ev); err != nil {
		t.Fatalf("unmarshal event: %v (body=%q)", err, string(f.Body))
	}
	return ev
}

func (h *testHelper) nextFrame(timeout time.Duration) frame.Frame {
	h.t.Helper()
	select {
	case f, ok := <-h.frames:
		if !ok {
			h.t.Fatal("helper stdout closed unexpectedly")
		}
		return f
	case <-time.After(timeout):
		h.t.Fatalf("timed out after %v waiting for frame", timeout)
		return frame.Frame{}
	}
}

func (h *testHelper) expectEvent(timeout time.Duration, wantEvent string) frame.Event {
	h.t.Helper()
	f := h.nextFrame(timeout)
	ev := decodeEvent(h.t, f)
	if ev.Event != wantEvent {
		h.t.Fatalf("got event %q (%+v), want %q", ev.Event, ev, wantEvent)
	}
	return ev
}

func randomTokenHex(t *testing.T) string {
	t.Helper()
	var b [32]byte
	if _, err := rand.Read(b[:]); err != nil {
		t.Fatal(err)
	}
	return hex.EncodeToString(b[:])
}

// connectPair starts a listener and dialer helper pair on 127.0.0.1:0 and completes mutual auth.
func connectPair(t *testing.T, ctx context.Context) (srv, cli *testHelper, listenAddr string) {
	t.Helper()
	srv = startHelper(t, ctx)
	cli = startHelper(t, ctx)
	tok := randomTokenHex(t)

	if err := srv.fw.WriteCommand(frame.Command{
		Op:              "listen",
		Bind:            "127.0.0.1:0",
		PeerSPKISHA256:  cli.spki,
		Token:           tok,
		AcceptTimeoutMs: 5000,
	}); err != nil {
		t.Fatal(err)
	}
	listening := srv.expectEvent(5*time.Second, "listening")
	if listening.Port == 0 || listening.Addr == "" || listening.SPKISHA256 != srv.spki {
		t.Fatalf("unexpected listening event: %+v", listening)
	}

	if err := cli.fw.WriteCommand(frame.Command{
		Op:             "dial",
		Addr:           listening.Addr,
		PeerSPKISHA256: srv.spki,
		Token:          tok,
		TimeoutMs:      5000,
	}); err != nil {
		t.Fatal(err)
	}

	srvConn := srv.expectEvent(5*time.Second, "connected")
	cliConn := cli.expectEvent(5*time.Second, "connected")
	if srvConn.Datagrams == nil || !*srvConn.Datagrams {
		t.Fatalf("server expected datagrams=true, got %+v", srvConn)
	}
	if cliConn.Datagrams == nil || !*cliConn.Datagrams {
		t.Fatalf("client expected datagrams=true, got %+v", cliConn)
	}
	if srvConn.RemoteAddr == "" || cliConn.RemoteAddr == "" {
		t.Fatalf("expected non-empty remoteAddr: srv=%+v cli=%+v", srvConn, cliConn)
	}
	return srv, cli, listening.Addr
}

func TestLoopbackConnectAndSingleShotListenerClose(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	srv, cli, addr := connectPair(t, ctx)

	// Because the listener immediately closed its QUIC listener after accepting cli,
	// a second dialer attempting to connect to addr must be rejected.
	intruder := startHelper(t, ctx)
	if err := intruder.fw.WriteCommand(frame.Command{
		Op:             "dial",
		Addr:           addr,
		PeerSPKISHA256: srv.spki,
		Token:          randomTokenHex(t),
		TimeoutMs:      600,
	}); err != nil {
		t.Fatal(err)
	}
	ev := intruder.expectEvent(5*time.Second, "error")
	if ev.Code != "dial_failed" && ev.Code != "dial_timeout" {
		t.Fatalf("expected second dialer rejection, got %+v", ev)
	}

	// Verify the established session still passes data after intruder rejection.
	if err := cli.fw.WriteCommand(frame.Command{Op: "openStream", ReqID: frame.Uint32Ptr(1)}); err != nil {
		t.Fatal(err)
	}
	cliOpened := cli.expectEvent(5*time.Second, "streamOpened")
	if cliOpened.Initiator != "local" || cliOpened.ReqID == nil || *cliOpened.ReqID != 1 || cliOpened.StreamID == 0 {
		t.Fatalf("unexpected local streamOpened: %+v", cliOpened)
	}
	if err := cli.fw.WriteStreamData(cliOpened.StreamID, []byte("ping")); err != nil {
		t.Fatal(err)
	}
	srvOpened := srv.expectEvent(5*time.Second, "streamOpened")
	if srvOpened.Initiator != "remote" || srvOpened.StreamID == 0 {
		t.Fatalf("unexpected remote streamOpened: %+v", srvOpened)
	}
	f := srv.nextFrame(5 * time.Second)
	if f.Type != frame.TypeStreamData || f.StreamID != srvOpened.StreamID || string(f.Body) != "ping" {
		t.Fatalf("unexpected data frame: %+v", f)
	}
}

func TestInitRotatesIdentityAndExplicitPEMOverride(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	t.Run("init_rotates_identity", func(t *testing.T) {
		srv := startHelper(t, ctx)
		cli := startHelper(t, ctx)

		if err := cli.fw.WriteCommand(frame.Command{Op: "init", ReqID: frame.Uint32Ptr(7)}); err != nil {
			t.Fatal(err)
		}
		idEv := cli.expectEvent(5*time.Second, "identity")
		if len(idEv.SPKISHA256) != 64 || idEv.SPKISHA256 == cli.spki {
			t.Fatalf("expected fresh identity SPKI, got %+v (old=%s)", idEv, cli.spki)
		}
		if idEv.ReqID == nil || *idEv.ReqID != 7 {
			t.Fatalf("expected reqId=7 on identity event, got %+v", idEv)
		}

		tok := randomTokenHex(t)
		if err := srv.fw.WriteCommand(frame.Command{
			Op:              "listen",
			Bind:            "127.0.0.1:0",
			PeerSPKISHA256:  idEv.SPKISHA256,
			Token:           tok,
			AcceptTimeoutMs: 5000,
		}); err != nil {
			t.Fatal(err)
		}
		listening := srv.expectEvent(5*time.Second, "listening")

		if err := cli.fw.WriteCommand(frame.Command{
			Op:             "dial",
			Addr:           listening.Addr,
			PeerSPKISHA256: srv.spki,
			Token:          tok,
			TimeoutMs:      5000,
		}); err != nil {
			t.Fatal(err)
		}
		srv.expectEvent(5*time.Second, "connected")
		cli.expectEvent(5*time.Second, "connected")
	})

	t.Run("explicit_pem_override", func(t *testing.T) {
		srv := startHelper(t, ctx)
		cli := startHelper(t, ctx)

		customID, err := tlsutil.GenerateIdentity()
		if err != nil {
			t.Fatal(err)
		}
		pkcs8, err := x509.MarshalPKCS8PrivateKey(customID.Cert.PrivateKey)
		if err != nil {
			t.Fatal(err)
		}
		certPEM := string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: customID.Cert.Certificate[0]}))
		keyPEM := string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: pkcs8}))

		tok := randomTokenHex(t)
		if err := srv.fw.WriteCommand(frame.Command{
			Op:              "listen",
			Bind:            "127.0.0.1:0",
			PeerSPKISHA256:  customID.SPKISHA256Hex,
			Token:           tok,
			AcceptTimeoutMs: 5000,
		}); err != nil {
			t.Fatal(err)
		}
		listening := srv.expectEvent(5*time.Second, "listening")

		if err := cli.fw.WriteCommand(frame.Command{
			Op:             "dial",
			Addr:           listening.Addr,
			PeerSPKISHA256: srv.spki,
			Token:          tok,
			TimeoutMs:      5000,
			CertPEM:        certPEM,
			KeyPEM:         keyPEM,
		}); err != nil {
			t.Fatal(err)
		}
		srv.expectEvent(5*time.Second, "connected")
		cli.expectEvent(5*time.Second, "connected")
	})
}

func TestBadServerSPKIRejected(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	srv := startHelper(t, ctx)
	cli := startHelper(t, ctx)
	wrongID, err := tlsutil.GenerateIdentity()
	if err != nil {
		t.Fatal(err)
	}
	tok := randomTokenHex(t)

	if err := srv.fw.WriteCommand(frame.Command{
		Op:              "listen",
		Bind:            "127.0.0.1:0",
		PeerSPKISHA256:  cli.spki,
		Token:           tok,
		AcceptTimeoutMs: 5000,
	}); err != nil {
		t.Fatal(err)
	}
	listening := srv.expectEvent(5*time.Second, "listening")

	if err := cli.fw.WriteCommand(frame.Command{
		Op:             "dial",
		Addr:           listening.Addr,
		PeerSPKISHA256: wrongID.SPKISHA256Hex,
		Token:          tok,
		TimeoutMs:      3000,
	}); err != nil {
		t.Fatal(err)
	}

	ev := cli.expectEvent(5*time.Second, "error")
	if ev.Code != "spki_mismatch" {
		t.Fatalf("expected spki_mismatch error, got %+v", ev)
	}
}

func TestBadClientSPKIRejected(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	srv := startHelper(t, ctx)
	badCli := startHelper(t, ctx)
	goodCli := startHelper(t, ctx)
	tok := randomTokenHex(t)

	if err := srv.fw.WriteCommand(frame.Command{
		Op:              "listen",
		Bind:            "127.0.0.1:0",
		PeerSPKISHA256:  goodCli.spki,
		Token:           tok,
		AcceptTimeoutMs: 5000,
	}); err != nil {
		t.Fatal(err)
	}
	listening := srv.expectEvent(5*time.Second, "listening")

	// Unauthorized client presents wrong SPKI -> server rejects handshake immediately.
	if err := badCli.fw.WriteCommand(frame.Command{
		Op:             "dial",
		Addr:           listening.Addr,
		PeerSPKISHA256: srv.spki,
		Token:          tok,
		TimeoutMs:      3000,
	}); err != nil {
		t.Fatal(err)
	}
	errEv := badCli.expectEvent(5*time.Second, "error")
	if errEv.Code != "spki_mismatch" {
		t.Fatalf("expected spki_mismatch for bad client SPKI, got %+v", errEv)
	}

	// Legitimate client with pinned SPKI still connects cleanly (no DoS by bad client).
	if err := goodCli.fw.WriteCommand(frame.Command{
		Op:             "dial",
		Addr:           listening.Addr,
		PeerSPKISHA256: srv.spki,
		Token:          tok,
		TimeoutMs:      3000,
	}); err != nil {
		t.Fatal(err)
	}
	srv.expectEvent(5*time.Second, "connected")
	goodCli.expectEvent(5*time.Second, "connected")
}

func TestBadTokenRejected(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	srv := startHelper(t, ctx)
	cli := startHelper(t, ctx)
	goodTok := randomTokenHex(t)
	badTok := randomTokenHex(t)

	if err := srv.fw.WriteCommand(frame.Command{
		Op:              "listen",
		Bind:            "127.0.0.1:0",
		PeerSPKISHA256:  cli.spki,
		Token:           goodTok,
		AcceptTimeoutMs: 5000,
	}); err != nil {
		t.Fatal(err)
	}
	listening := srv.expectEvent(5*time.Second, "listening")

	if err := cli.fw.WriteCommand(frame.Command{
		Op:             "dial",
		Addr:           listening.Addr,
		PeerSPKISHA256: srv.spki,
		Token:          badTok,
		TimeoutMs:      3000,
	}); err != nil {
		t.Fatal(err)
	}

	srvErr := srv.expectEvent(5*time.Second, "error")
	if srvErr.Code != "auth_failed" {
		t.Fatalf("server expected auth_failed, got %+v", srvErr)
	}
	cliErr := cli.expectEvent(5*time.Second, "error")
	if cliErr.Code != "auth_failed" {
		t.Fatalf("client expected auth_failed, got %+v", cliErr)
	}
}

func TestConcurrentClientAndServerStreams(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	srv, cli, _ := connectPair(t, ctx)

	const streamsPerSide = 12

	// Echo server for remote-opened streams on both sides + collector for local-opened streams.
	type sideHarness struct {
		h            *testHelper
		localOpened  map[uint32]uint32 // reqId -> streamId
		localReqByID map[uint32]uint32 // streamId -> reqId
		recvBuf      map[uint32]*bytes.Buffer
		recvFin      map[uint32]chan []byte
		openCh       map[uint32]chan uint32
		mu           sync.Mutex
	}

	newHarness := func(h *testHelper) *sideHarness {
		sh := &sideHarness{
			h:            h,
			localOpened:  make(map[uint32]uint32),
			localReqByID: make(map[uint32]uint32),
			recvBuf:      make(map[uint32]*bytes.Buffer),
			recvFin:      make(map[uint32]chan []byte),
			openCh:       make(map[uint32]chan uint32),
		}
		go func() {
			remoteStreams := make(map[uint32]*bytes.Buffer)
			for f := range h.frames {
				switch f.Type {
				case frame.TypeEvent:
					var ev frame.Event
					if err := json.Unmarshal(f.Body, &ev); err != nil {
						continue
					}
					if ev.Event == "streamOpened" {
						if ev.Initiator == "remote" {
							remoteStreams[ev.StreamID] = &bytes.Buffer{}
						} else if ev.Initiator == "local" && ev.ReqID != nil {
							sh.mu.Lock()
							sh.localOpened[*ev.ReqID] = ev.StreamID
							sh.localReqByID[ev.StreamID] = *ev.ReqID
							sh.recvBuf[ev.StreamID] = &bytes.Buffer{}
							ch := sh.openCh[*ev.ReqID]
							sh.mu.Unlock()
							if ch != nil {
								ch <- ev.StreamID
							}
						}
					}
				case frame.TypeStreamData:
					if buf, isRemote := remoteStreams[f.StreamID]; isRemote {
						buf.Write(f.Body)
					} else {
						sh.mu.Lock()
						if b, ok := sh.recvBuf[f.StreamID]; ok {
							b.Write(f.Body)
						}
						sh.mu.Unlock()
					}
				case frame.TypeStreamFin:
					if buf, isRemote := remoteStreams[f.StreamID]; isRemote {
						reply := append([]byte("echo:"), buf.Bytes()...)
						delete(remoteStreams, f.StreamID)
						_ = h.fw.WriteStreamData(f.StreamID, reply)
						_ = h.fw.WriteStreamFin(f.StreamID)
					} else {
						sh.mu.Lock()
						reqID := sh.localReqByID[f.StreamID]
						data := append([]byte(nil), sh.recvBuf[f.StreamID].Bytes()...)
						ch := sh.recvFin[reqID]
						sh.mu.Unlock()
						if ch != nil {
							ch <- data
						}
					}
				}
			}
		}()
		return sh
	}

	srvH := newHarness(srv)
	cliH := newHarness(cli)

	var wg sync.WaitGroup
	runDirection := func(name string, sh *sideHarness) {
		for i := range streamsPerSide {
			reqID := uint32(i + 1)
			openCh := make(chan uint32, 1)
			finCh := make(chan []byte, 1)
			sh.mu.Lock()
			sh.openCh[reqID] = openCh
			sh.recvFin[reqID] = finCh
			sh.mu.Unlock()

			wg.Add(1)
			go func(id uint32) {
				defer wg.Done()
				if err := sh.h.fw.WriteCommand(frame.Command{Op: "openStream", ReqID: frame.Uint32Ptr(id)}); err != nil {
					t.Errorf("%s openStream %d: %v", name, id, err)
					return
				}
				var sid uint32
				select {
				case sid = <-openCh:
				case <-time.After(5 * time.Second):
					t.Errorf("%s req %d timed out waiting for streamOpened", name, id)
					return
				}
				msg := []byte(fmt.Sprintf("%s-stream-%02d-payload", name, id))
				if err := sh.h.fw.WriteStreamData(sid, msg); err != nil {
					t.Errorf("%s write %d: %v", name, id, err)
					return
				}
				if err := sh.h.fw.WriteStreamFin(sid); err != nil {
					t.Errorf("%s fin %d: %v", name, id, err)
					return
				}
				select {
				case got := <-finCh:
					want := append([]byte("echo:"), msg...)
					if !bytes.Equal(got, want) {
						t.Errorf("%s req %d mismatch: got %q want %q", name, id, got, want)
					}
				case <-time.After(5 * time.Second):
					t.Errorf("%s req %d timed out waiting for echo", name, id)
				}
			}(reqID)
		}
	}

	runDirection("cli", cliH)
	runDirection("srv", srvH)
	wg.Wait()
}

func TestMultiMiBTransferAndChunkCap(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	srv, cli, _ := connectPair(t, ctx)

	const totalBytes = 4 << 20 // 4 MiB
	payload := make([]byte, totalBytes)
	if _, err := rand.Read(payload); err != nil {
		t.Fatal(err)
	}
	wantSum := sha256.Sum256(payload)

	if err := cli.fw.WriteCommand(frame.Command{Op: "openStream", ReqID: frame.Uint32Ptr(1)}); err != nil {
		t.Fatal(err)
	}
	opened := cli.expectEvent(5*time.Second, "streamOpened")

	// Stream sender in background so receiver drains concurrently.
	sendDone := make(chan error, 1)
	go func() {
		if err := cli.fw.WriteStreamData(opened.StreamID, payload); err != nil {
			sendDone <- err
			return
		}
		sendDone <- cli.fw.WriteStreamFin(opened.StreamID)
	}()

	srvOpened := srv.expectEvent(5*time.Second, "streamOpened")
	h := sha256.New()
	received := 0
	pendingCredit := uint32(0)
	deadline := time.After(15 * time.Second)
	for {
		select {
		case f := <-srv.frames:
			if f.Type == frame.TypeStreamData {
				if f.StreamID != srvOpened.StreamID {
					t.Fatalf("unexpected streamId %d want %d", f.StreamID, srvOpened.StreamID)
				}
				if len(f.Body) > frame.MaxStreamChunk {
					t.Fatalf("outbound STREAM_DATA chunk exceeded 64 KiB: %d", len(f.Body))
				}
				h.Write(f.Body)
				received += len(f.Body)
				pendingCredit += frame.StreamCreditCharge(len(f.Body))
				if pendingCredit >= frame.StreamCreditBatchBytes {
					if err := srv.fw.WriteStreamCredit(srvOpened.StreamID, pendingCredit); err != nil {
						t.Fatalf("WriteStreamCredit: %v", err)
					}
					pendingCredit = 0
				}
			} else if f.Type == frame.TypeStreamFin {
				if f.StreamID != srvOpened.StreamID {
					t.Fatalf("unexpected fin streamId %d", f.StreamID)
				}
				goto verify
			} else {
				t.Fatalf("unexpected frame type 0x%02x", byte(f.Type))
			}
		case <-deadline:
			t.Fatalf("timed out after receiving %d / %d bytes", received, totalBytes)
		}
	}

verify:
	if err := <-sendDone; err != nil {
		t.Fatalf("sender error: %v", err)
	}
	if received != totalBytes {
		t.Fatalf("received %d bytes, want %d", received, totalBytes)
	}
	var gotSum [sha256.Size]byte
	copy(gotSum[:], h.Sum(nil))
	if gotSum != wantSum {
		t.Fatal("4 MiB transfer SHA-256 mismatch")
	}
}

func TestHalfCloseFinPreservesReverseDirection(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	srv, cli, _ := connectPair(t, ctx)

	if err := cli.fw.WriteCommand(frame.Command{Op: "openStream", ReqID: frame.Uint32Ptr(1)}); err != nil {
		t.Fatal(err)
	}
	cliOpened := cli.expectEvent(5*time.Second, "streamOpened")

	// Client writes request and half-closes its write side immediately.
	if err := cli.fw.WriteStreamData(cliOpened.StreamID, []byte("request-body")); err != nil {
		t.Fatal(err)
	}
	if err := cli.fw.WriteStreamFin(cliOpened.StreamID); err != nil {
		t.Fatal(err)
	}

	// Server reads request + FIN.
	srvOpened := srv.expectEvent(5*time.Second, "streamOpened")
	var reqBuf bytes.Buffer
	for {
		f := srv.nextFrame(5 * time.Second)
		if f.Type == frame.TypeStreamData {
			reqBuf.Write(f.Body)
		} else if f.Type == frame.TypeStreamFin {
			break
		} else {
			t.Fatalf("unexpected server frame: %+v", f)
		}
	}
	if reqBuf.String() != "request-body" {
		t.Fatalf("server got %q, want request-body", reqBuf.String())
	}

	// Server writes response AFTER receiving client FIN, then sends its own FIN.
	if err := srv.fw.WriteStreamData(srvOpened.StreamID, []byte("response-after-fin")); err != nil {
		t.Fatal(err)
	}
	if err := srv.fw.WriteStreamFin(srvOpened.StreamID); err != nil {
		t.Fatal(err)
	}

	// Client reads response + FIN on the still-open read half.
	var respBuf bytes.Buffer
	for {
		f := cli.nextFrame(5 * time.Second)
		if f.Type == frame.TypeStreamData {
			respBuf.Write(f.Body)
		} else if f.Type == frame.TypeStreamFin {
			break
		} else {
			t.Fatalf("unexpected client frame: %+v", f)
		}
	}
	if respBuf.String() != "response-after-fin" {
		t.Fatalf("client got %q, want response-after-fin", respBuf.String())
	}
}

func TestStreamResetIsolatesSiblingStream(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	srv, cli, _ := connectPair(t, ctx)

	// Open two streams from client: stream A will be reset, stream B must keep flowing.
	if err := cli.fw.WriteCommand(frame.Command{Op: "openStream", ReqID: frame.Uint32Ptr(1)}); err != nil {
		t.Fatal(err)
	}
	cliA := cli.expectEvent(5*time.Second, "streamOpened").StreamID
	if err := cli.fw.WriteStreamData(cliA, []byte("A-initial")); err != nil {
		t.Fatal(err)
	}
	srvA := srv.expectEvent(5*time.Second, "streamOpened").StreamID
	gotA := srv.nextFrame(5 * time.Second)
	if gotA.Type != frame.TypeStreamData || string(gotA.Body) != "A-initial" {
		t.Fatalf("unexpected A frame: %+v", gotA)
	}

	if err := cli.fw.WriteCommand(frame.Command{Op: "openStream", ReqID: frame.Uint32Ptr(2)}); err != nil {
		t.Fatal(err)
	}
	cliB := cli.expectEvent(5*time.Second, "streamOpened").StreamID
	if err := cli.fw.WriteStreamData(cliB, []byte("B-hello")); err != nil {
		t.Fatal(err)
	}
	srvB := srv.expectEvent(5*time.Second, "streamOpened").StreamID
	gotB := srv.nextFrame(5 * time.Second)
	if gotB.Type != frame.TypeStreamData || string(gotB.Body) != "B-hello" {
		t.Fatalf("unexpected B frame: %+v", gotB)
	}

	// Client resets stream A.
	if err := cli.fw.WriteStreamReset(cliA, "user_abort"); err != nil {
		t.Fatal(err)
	}

	// Server observes STREAM_RESET for srvA.
	rst := srv.nextFrame(5 * time.Second)
	if rst.Type != frame.TypeStreamReset || rst.StreamID != srvA {
		t.Fatalf("expected STREAM_RESET for srvA=%d, got %+v", srvA, rst)
	}

	// Stream B continues bidirectionally with zero interruption.
	if err := srv.fw.WriteStreamData(srvB, []byte("B-reply")); err != nil {
		t.Fatal(err)
	}
	replyB := cli.nextFrame(5 * time.Second)
	if replyB.Type != frame.TypeStreamData || replyB.StreamID != cliB || string(replyB.Body) != "B-reply" {
		t.Fatalf("unexpected B reply: %+v", replyB)
	}
}

func TestRFC9221DatagramsBidirectional(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	srv, cli, _ := connectPair(t, ctx)

	// Send 5 datagrams client -> server and 5 server -> client (typical GUI video packets).
	for i := range 5 {
		c2s := []byte(fmt.Sprintf("gui-frame-c2s-%d", i))
		if err := cli.fw.WriteDatagram(c2s); err != nil {
			t.Fatal(err)
		}
		got := srv.nextFrame(5 * time.Second)
		if got.Type != frame.TypeDatagram || got.StreamID != 0 || !bytes.Equal(got.Body, c2s) {
			t.Fatalf("c2s datagram %d mismatch: %+v", i, got)
		}

		s2c := []byte(fmt.Sprintf("gui-frame-s2c-%d", i))
		if err := srv.fw.WriteDatagram(s2c); err != nil {
			t.Fatal(err)
		}
		got2 := cli.nextFrame(5 * time.Second)
		if got2.Type != frame.TypeDatagram || got2.StreamID != 0 || !bytes.Equal(got2.Body, s2c) {
			t.Fatalf("s2c datagram %d mismatch: %+v", i, got2)
		}
	}
}

func TestAcceptDeadlineCleanupReleasesUDPSocket(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	srv := startHelper(t, ctx)
	peerID, err := tlsutil.GenerateIdentity()
	if err != nil {
		t.Fatal(err)
	}

	if err := srv.fw.WriteCommand(frame.Command{
		Op:              "listen",
		Bind:            "127.0.0.1:0",
		PeerSPKISHA256:  peerID.SPKISHA256Hex,
		Token:           randomTokenHex(t),
		AcceptTimeoutMs: 150,
	}); err != nil {
		t.Fatal(err)
	}
	listening := srv.expectEvent(5*time.Second, "listening")
	errEv := srv.expectEvent(5*time.Second, "error")
	if errEv.Code != "accept_timeout" {
		t.Fatalf("expected accept_timeout, got %+v", errEv)
	}

	// Verify the UDP port was closed and can be re-bound immediately.
	pc, err := net.ListenPacket("udp", listening.Addr)
	if err != nil {
		t.Fatalf("UDP socket %s was not released after accept timeout: %v", listening.Addr, err)
	}
	_ = pc.Close()

	if srv.runner.HasActiveSession() {
		t.Fatal("expected HasActiveSession() == false after accept timeout")
	}
}

func TestInvalidCommandsAndSessionGuards(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	h := startHelper(t, ctx)

	// openStream when not connected -> not_connected with matching reqId.
	if err := h.fw.WriteCommand(frame.Command{Op: "openStream", ReqID: frame.Uint32Ptr(99)}); err != nil {
		t.Fatal(err)
	}
	ev := h.expectEvent(5*time.Second, "error")
	if ev.Code != "not_connected" || ev.ReqID == nil || *ev.ReqID != 99 {
		t.Fatalf("expected not_connected reqId=99, got %+v", ev)
	}

	// Unknown op -> unknown_op.
	if err := h.fw.WriteCommand(frame.Command{Op: "bogus", ReqID: frame.Uint32Ptr(100)}); err != nil {
		t.Fatal(err)
	}
	ev = h.expectEvent(5*time.Second, "error")
	if ev.Code != "unknown_op" || ev.ReqID == nil || *ev.ReqID != 100 {
		t.Fatalf("expected unknown_op reqId=100, got %+v", ev)
	}

	// Invalid SPKI on listen -> invalid_spki.
	if err := h.fw.WriteCommand(frame.Command{Op: "listen", PeerSPKISHA256: "not-hex", Token: "abc"}); err != nil {
		t.Fatal(err)
	}
	ev = h.expectEvent(5*time.Second, "error")
	if ev.Code != "invalid_spki" {
		t.Fatalf("expected invalid_spki, got %+v", ev)
	}

	// Empty token on dial -> invalid_token.
	if err := h.fw.WriteCommand(frame.Command{Op: "dial", Addr: "127.0.0.1:1234", PeerSPKISHA256: h.spki, Token: ""}); err != nil {
		t.Fatal(err)
	}
	ev = h.expectEvent(5*time.Second, "error")
	if ev.Code != "invalid_token" {
		t.Fatalf("expected invalid_token, got %+v", ev)
	}

	// Start a listener, then verify duplicate listen and init return session_active.
	if err := h.fw.WriteCommand(frame.Command{
		Op:              "listen",
		Bind:            "127.0.0.1:0",
		PeerSPKISHA256:  h.spki,
		Token:           randomTokenHex(t),
		AcceptTimeoutMs: 5000,
	}); err != nil {
		t.Fatal(err)
	}
	h.expectEvent(5*time.Second, "listening")

	if err := h.fw.WriteCommand(frame.Command{
		Op:              "listen",
		Bind:            "127.0.0.1:0",
		PeerSPKISHA256:  h.spki,
		Token:           randomTokenHex(t),
		AcceptTimeoutMs: 5000,
	}); err != nil {
		t.Fatal(err)
	}
	ev = h.expectEvent(5*time.Second, "error")
	if ev.Code != "session_active" {
		t.Fatalf("expected session_active, got %+v", ev)
	}

	if err := h.fw.WriteCommand(frame.Command{Op: "init"}); err != nil {
		t.Fatal(err)
	}
	ev = h.expectEvent(5*time.Second, "error")
	if ev.Code != "session_active" {
		t.Fatalf("expected session_active on init while listening, got %+v", ev)
	}

	// Close clears the active session cleanly.
	if err := h.fw.WriteCommand(frame.Command{Op: "close"}); err != nil {
		t.Fatal(err)
	}
	h.expectEvent(5*time.Second, "closed")
	if h.runner.HasActiveSession() {
		t.Fatal("expected HasActiveSession() == false after close")
	}
}

func TestGracefulCloseShutdownEOFAndCancel(t *testing.T) {
	t.Run("close_notifies_peer_and_shutdown", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()

		srv, cli, _ := connectPair(t, ctx)

		if err := cli.fw.WriteCommand(frame.Command{Op: "close", Reason: "done"}); err != nil {
			t.Fatal(err)
		}
		cliClosed := cli.expectEvent(5*time.Second, "closed")
		if cliClosed.Reason != "done" {
			t.Fatalf("client closed reason = %q, want done", cliClosed.Reason)
		}
		srvClosed := srv.expectEvent(5*time.Second, "closed")
		if srvClosed.Reason != "done" {
			t.Fatalf("server closed reason = %q, want done", srvClosed.Reason)
		}

		// Explicit shutdown exits cleanly with nil error.
		if err := cli.fw.WriteCommand(frame.Command{Op: "shutdown"}); err != nil {
			t.Fatal(err)
		}
		if err := srv.fw.WriteCommand(frame.Command{Op: "shutdown"}); err != nil {
			t.Fatal(err)
		}
		for name, h := range map[string]*testHelper{"cli": cli, "srv": srv} {
			select {
			case err := <-h.doneCh:
				if err != nil {
					t.Fatalf("%s shutdown returned error: %v", name, err)
				}
			case <-time.After(5 * time.Second):
				t.Fatalf("%s timed out on shutdown", name)
			}
		}
	})

	t.Run("stdin_eof", func(t *testing.T) {
		ctx := context.Background()
		srv := startHelper(t, ctx)
		peerID, err := tlsutil.GenerateIdentity()
		if err != nil {
			t.Fatal(err)
		}
		if err := srv.fw.WriteCommand(frame.Command{
			Op:              "listen",
			Bind:            "127.0.0.1:0",
			PeerSPKISHA256:  peerID.SPKISHA256Hex,
			Token:           randomTokenHex(t),
			AcceptTimeoutMs: 10000,
		}); err != nil {
			t.Fatal(err)
		}
		srv.expectEvent(5*time.Second, "listening")

		_ = srv.inW.Close()
		select {
		case err := <-srv.doneCh:
			if err != nil {
				t.Fatalf("expected nil on stdin EOF, got %v", err)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("runner hung on stdin EOF")
		}
		if srv.runner.HasActiveSession() {
			t.Fatal("expected active session cleared after stdin EOF")
		}
	})

	t.Run("context_cancel", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		srv := startHelper(t, ctx)
		peerID, err := tlsutil.GenerateIdentity()
		if err != nil {
			t.Fatal(err)
		}
		if err := srv.fw.WriteCommand(frame.Command{
			Op:              "listen",
			Bind:            "127.0.0.1:0",
			PeerSPKISHA256:  peerID.SPKISHA256Hex,
			Token:           randomTokenHex(t),
			AcceptTimeoutMs: 10000,
		}); err != nil {
			t.Fatal(err)
		}
		srv.expectEvent(5*time.Second, "listening")

		cancel()
		select {
		case err := <-srv.doneCh:
			if err != nil {
				t.Fatalf("expected nil on context cancel, got %v", err)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("runner hung on context cancel")
		}
	})
}

func TestStreamReadCreditBackpressureIsolatesSiblingAndAllowsReset(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	srv, cli, _ := connectPair(t, ctx)

	// Open Stream A from server and push 6 MiB (> 4 MiB initial credit) while client
	// drains Stream A frames from stdout without ever sending STREAM_CREDIT back.
	if err := srv.fw.WriteCommand(frame.Command{Op: "openStream", ReqID: frame.Uint32Ptr(1)}); err != nil {
		t.Fatal(err)
	}
	srvA := srv.expectEvent(5*time.Second, "streamOpened").StreamID
	if err := srv.fw.WriteStreamData(srvA, bytes.Repeat([]byte("A"), 16*1024)); err != nil {
		t.Fatal(err)
	}
	cliA := cli.expectEvent(5*time.Second, "streamOpened").StreamID

	// Send Stream A data from server honoring server-side STREAM_CREDIT grants.
	srvSendDone := make(chan struct{})
	srvStop := make(chan struct{})
	srvFrames := make(chan frame.Frame, 512)
	go func() {
		defer close(srvSendDone)
		credit := uint32(frame.StreamCreditInitialBytes) - 16*1024
		chunk := bytes.Repeat([]byte("A"), frame.MaxStreamChunk)
		sentTotal := 16 * 1024
		const target = 6 << 20
		for sentTotal < target {
			for credit < uint32(len(chunk)) {
				select {
				case f, ok := <-srv.frames:
					if !ok {
						return
					}
					if f.Type == frame.TypeStreamCredit && f.StreamID == srvA {
						if g, err := frame.DecodeStreamCredit(f.Body); err == nil {
							credit += g
						}
					} else {
						srvFrames <- f
					}
				case <-srvStop:
					return
				case <-ctx.Done():
					return
				}
			}
			if err := srv.fw.WriteStreamData(srvA, chunk); err != nil {
				return
			}
			credit -= uint32(len(chunk))
			sentTotal += len(chunk)
		}
		_ = srv.fw.WriteStreamFin(srvA)
	}()

	// Drain Stream A frames arriving on client up to the 4 MiB initial read credit
	// (without sending STREAM_CREDIT back to cli).
	cliACharged := uint32(0)
	idleTimer := time.NewTimer(150 * time.Millisecond)
	defer idleTimer.Stop()
	for {
		select {
		case f := <-cli.frames:
			if f.Type == frame.TypeStreamData && f.StreamID == cliA {
				cliACharged += frame.StreamCreditCharge(len(f.Body))
				if !idleTimer.Stop() {
					select {
					case <-idleTimer.C:
					default:
					}
				}
				idleTimer.Reset(150 * time.Millisecond)
			}
		case <-idleTimer.C:
			goto stalled
		}
	}

stalled:
	if cliACharged == 0 || cliACharged > frame.StreamCreditInitialBytes {
		t.Fatalf("expected paused Stream A charged bytes in (0, %d], got %d", frame.StreamCreditInitialBytes, cliACharged)
	}

	// While Stream A is credit-stalled on client, open Stream B and exchange data + datagrams.
	if err := cli.fw.WriteCommand(frame.Command{Op: "openStream", ReqID: frame.Uint32Ptr(2)}); err != nil {
		t.Fatal(err)
	}
	var cliB uint32
	deadline := time.After(5 * time.Second)
	for cliB == 0 {
		select {
		case f := <-cli.frames:
			if f.Type == frame.TypeEvent {
				ev := decodeEvent(t, f)
				if ev.Event == "streamOpened" && ev.ReqID != nil && *ev.ReqID == 2 {
					cliB = ev.StreamID
				}
			}
		case <-deadline:
			t.Fatal("timed out opening sibling Stream B while Stream A paused")
		}
	}
	if err := cli.fw.WriteStreamData(cliB, []byte("hello-B")); err != nil {
		t.Fatal(err)
	}
	if err := cli.fw.WriteDatagram([]byte("dg-while-stalled")); err != nil {
		t.Fatal(err)
	}

	// Stop server bulk pusher so we can inspect server frames cleanly.
	close(srvStop)
	<-srvSendDone

	readSrvFrame := func() frame.Frame {
		select {
		case f := <-srvFrames:
			return f
		case f := <-srv.frames:
			return f
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for server frame")
			return frame.Frame{}
		}
	}

	gotBData := false
	gotDG := false
	for !(gotBData && gotDG) {
		f := readSrvFrame()
		switch f.Type {
		case frame.TypeStreamData:
			if string(f.Body) == "hello-B" {
				gotBData = true
			}
		case frame.TypeDatagram:
			if string(f.Body) == "dg-while-stalled" {
				gotDG = true
			}
		}
	}

	// Resetting paused Stream A from client completes immediately and propagates to server.
	if err := cli.fw.WriteStreamReset(cliA, "client_cancel"); err != nil {
		t.Fatal(err)
	}
	gotReset := false
	resetDeadline := time.After(5 * time.Second)
	for !gotReset {
		select {
		case f := <-srvFrames:
			if f.Type == frame.TypeStreamReset && f.StreamID == srvA {
				gotReset = true
			}
		case f := <-srv.frames:
			if f.Type == frame.TypeStreamReset && f.StreamID == srvA {
				gotReset = true
			}
		case <-resetDeadline:
			t.Fatal("timed out waiting for STREAM_RESET on paused Stream A")
		}
	}
}

func TestStreamWriteCreditOverflowSmallChunksDoesNotBlockRunner(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	srv, cli, _ := connectPair(t, ctx)

	// Open Stream A from client and never read/grant credit on server so QUIC stream flow
	// control fills up, then pump > 4 MiB worth of 1-byte chunks (each charged 1 KiB).
	if err := cli.fw.WriteCommand(frame.Command{Op: "openStream", ReqID: frame.Uint32Ptr(1)}); err != nil {
		t.Fatal(err)
	}
	cliA := cli.expectEvent(5*time.Second, "streamOpened").StreamID
	if err := cli.fw.WriteStreamData(cliA, []byte("seed")); err != nil {
		t.Fatal(err)
	}
	_ = srv.expectEvent(5*time.Second, "streamOpened")

	// Send enough tiny frames to guarantee exceeding both QUIC stream window and 4 MiB pipe writeCap
	// (using 1 KiB min charge per frame: 32000 frames = 32 MiB charged, ~32 KiB actual bytes!).
	// Because WriteStreamPooled is strictly non-blocking, Runner.Run() resets Stream A with
	// credit_overflow instead of blocking.
	overflowed := make(chan bool, 1)
	go func() {
		gotReset := false
		gotErr := false
		for f := range cli.frames {
			if f.Type == frame.TypeStreamReset && f.StreamID == cliA && string(f.Body) == "credit_overflow" {
				gotReset = true
			} else if f.Type == frame.TypeEvent {
				var ev frame.Event
				if json.Unmarshal(f.Body, &ev) == nil && ev.Event == "error" && ev.Code == "stream_credit_overflow" {
					gotErr = true
				}
			}
			if gotReset && gotErr {
				overflowed <- true
				return
			}
		}
		overflowed <- false
	}()

	// Write 1-byte STREAM_DATA frames directly until overflow triggers (well below cap if QUIC drains
	// some initial bytes, so send 64 KiB chunks first to fill QUIC's initial stream flow window, then
	// blast tiny 1-byte frames to exercise the 1 KiB minimum charge cap).
	big := bytes.Repeat([]byte("Z"), frame.MaxStreamChunk)
	for range 128 {
		_ = cli.fw.WriteStreamData(cliA, big)
	}
	for range 5000 {
		select {
		case ok := <-overflowed:
			if !ok {
				t.Fatal("helper stdout closed before credit_overflow")
			}
			goto afterOverflow
		default:
		}
		_ = cli.fw.Write(frame.Frame{Type: frame.TypeStreamData, StreamID: cliA, Body: []byte{0x42}})
	}

	select {
	case ok := <-overflowed:
		if !ok {
			t.Fatal("helper stdout closed before credit_overflow")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for stream_credit_overflow reset")
	}

afterOverflow:
	// Runner must still be responsive and healthy for datagrams after Stream A overflowed.
	if err := cli.fw.WriteDatagram([]byte("alive-after-overflow")); err != nil {
		t.Fatal(err)
	}
	deadline := time.After(5 * time.Second)
	for {
		select {
		case f := <-srv.frames:
			if f.Type == frame.TypeDatagram && string(f.Body) == "alive-after-overflow" {
				return
			}
		case <-deadline:
			t.Fatal("timed out waiting for datagram after credit overflow")
		}
	}
}

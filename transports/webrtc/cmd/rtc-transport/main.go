// Command rtc-transport is the standalone Go/Pion WebRTC L0 transport helper
// shared by the headless Hub and the Electron desktop app.
//
// It implements L0 transport ONLY over private length-prefixed binary stdio:
//   - 3 ordered, reliable DataChannels (control, events, bulk)
//   - 1 unordered, non-retransmitting DataChannel (media) for GUI window video
//   - SCTP MaxMessageSize reporting, BufferedAmount backpressure/drain,
//     in-process ICE restart, and graceful teardown on stdin EOF / SIGTERM.
//
// Noise IK encryption and authentication stay strictly end-to-end in TypeScript.
package main

import (
	"context"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"syscall"

	"rtc-transport/internal/stdio"
)

func main() {
	showVersion := flag.Bool("version", false, "print helper version and exit")
	maxSessions := flag.Int("max-sessions", stdio.DefaultMaxSessions, "maximum concurrent WebRTC peer sessions")
	allowLoopback := flag.Bool("allow-loopback", false, "allow loopback ICE candidates")
	flag.Parse()

	if *showVersion {
		fmt.Fprintln(os.Stdout, stdio.Version)
		os.Exit(0)
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()

	runner := stdio.NewRunner(os.Stdin, os.Stdout, stdio.Options{
		MaxSessions:   *maxSessions,
		AllowLoopback: *allowLoopback,
		LogWriter:     os.Stderr,
	})

	if err := runner.Run(ctx); err != nil {
		fmt.Fprintf(os.Stderr, "rtc-transport: %v\n", err)
		os.Exit(1)
	}
}

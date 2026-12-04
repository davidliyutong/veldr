// Command quic-helper is the standalone pure-Go (CGO_ENABLED=0) QUIC transport
// helper using github.com/quic-go/quic-go for high-performance Hub <-> Node
// connections over UDP (RFC 9000/9001/9221).
//
// It communicates exclusively over length-prefixed binary stdio frames and writes
// all diagnostics strictly to stderr.
package main

import (
	"context"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"syscall"

	"quic-transport/internal/session"
)

func main() {
	showVersion := flag.Bool("version", false, "print helper version and exit")
	flag.Parse()

	if *showVersion {
		fmt.Fprintln(os.Stdout, session.Version)
		os.Exit(0)
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()

	runner := session.NewRunner(os.Stdin, os.Stdout, session.RunnerOptions{
		LogWriter: os.Stderr,
	})

	if err := runner.Run(ctx); err != nil {
		fmt.Fprintf(os.Stderr, "quic-helper: %v\n", err)
		os.Exit(1)
	}
}

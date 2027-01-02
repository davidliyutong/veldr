#ifndef PTY_HOLDER_PROTOCOL_H
#define PTY_HOLDER_PROTOCOL_H

#include <stddef.h>
#include <stdint.h>

/*
 * Framed binary control protocol over the per-PTY unix domain socket
 * (<run>/pty/<addr>.sock, mode 0600, same-UID peer credential checked).
 *
 * Frame layout:
 *   [u8 kind][u32be length][payload (0 .. PTY_HOLDER_MAX_PAYLOAD bytes)]
 *
 * Client -> Holder frames:
 *   0x01 INPUT      : raw bytes written to the PTY master FD
 *   0x02 RESIZE     : [u16be cols][u16be rows] -> ioctl(TIOCSWINSZ)
 *   0x03 SIGNAL     : [u32be signo] -> kill(-child_pgid, signo) (allowlisted)
 *   0x04 REPLAY     : [u64be from_seq] -> replay ring bytes from
 *                     max(from_seq, ring_start_seq), then REPLAY_END (0x84)
 *   0x05 STATUS     : empty payload -> triggers a HELLO (0x81) snapshot
 *   0x06 STOP       : empty payload -> SIGTERM -> grace -> terminal hangup
 *                     (interactive PTY only) -> SIGKILL if still running,
 *                     unlink socket, and exit.
 *                     The same frame in every protocol version: a node
 *                     sends it without reading HELLO to end a holder whose
 *                     version it does not speak.
 *
 *   0x07 DISPLAY    : cell width and height (u16be each), then fg/bg/cursor
 *                     (three RGB triples), presence flags (1 fg, 2 bg,
 *                     4 cursor, 8 cell) for terminal query replies.
 *
 * Holder -> Client frames:
 *   0x81 HELLO      : UTF-8 JSON object:
 *                     {"v":1,"snapshot":true,"pid":...,"pgid":...,"cols":...,"rows":...,
 *                      "exited":bool,"exit_code":int,"signal":int,
 *                      "ring_start_seq":u64,"ring_end_seq":u64}
 *                     When exited is false: exit_code=0, signal=0.
 *                     When exited normally: exit_code=WEXITSTATUS, signal=0.
 *                     When killed by signal: exit_code=-1, signal=WTERMSIG.
 *   0x82 DATA       : [u64be seq][raw PTY output bytes]
 *                     seq is the monotonic 64-bit byte cursor immediately
 *                     AFTER the payload bytes (chunk spans [seq - len, seq)).
 *                     Passing seq to REPLAY resumes strictly after this chunk.
 *   0x83 EXITED     : UTF-8 JSON object: {"exit_code":int,"signal":int}
 *   0x84 REPLAY_END : [u64be ring_end_seq]
 *                     Also sent unasked when a client that fell behind by
 *                     its whole queue was fed from the ring and caught up
 *   0x85 CHECKPOINT : [u64be seq][u32be size][u32be offset][snapshot bytes]
 *   0x86 GRID       : [u64be seq][u16be cols][u16be rows]
 *
 * A terminal holder advertises snapshot in HELLO. Its output starts on
 * REPLAY. Each resize occupies one sequence position and invalidates the
 * byte ring. If a cursor predates the ring, the holder first supplies an
 * atomic Ghostty checkpoint, then continues from its exact cursor. A raw
 * command (machine.exec) has no emulator and uses only the byte ring.
 */

#define PTY_HOLDER_PROTO_VERSION       1u
#define PTY_HOLDER_HEADER_SIZE         5u
#define PTY_HOLDER_MAX_PAYLOAD         (1024u * 1024u)

#define PTY_HOLDER_DEFAULT_RING_BYTES  (2u * 1024u * 1024u)
#define PTY_HOLDER_MIN_RING_BYTES      (64u * 1024u)
#define PTY_HOLDER_MAX_RING_BYTES      (4u * 1024u * 1024u)

#define PTY_HOLDER_DEFAULT_COLS        80u
#define PTY_HOLDER_DEFAULT_ROWS        24u
#define PTY_HOLDER_DEFAULT_EXIT_GRACE  5000u
#define PTY_HOLDER_MAX_EXIT_GRACE      300000u

/* The exit record: a program's exit no stop asked for, left beside the
 * socket (its path with ".sock" replaced by this suffix) as
 * "<exit_code> <signal> <pid>\n" before any client is told, for a node that
 * comes back after the holder is gone. A contract across releases, as the
 * frames are; a holder of an earlier release leaves none. */
#define PTY_HOLDER_EXIT_SUFFIX         ".exit"
/* Pre-reserved file created at startup (64 bytes allocated) so writing the
 * exit record succeeds even when the filesystem fills up before exit; renamed
 * atomically to PTY_HOLDER_EXIT_SUFFIX on child exit. */
#define PTY_HOLDER_EXIT_RES_SUFFIX     ".exitres"
#define PTY_HOLDER_EXIT_RES_BYTES      64u

/* Client -> Holder message kinds */
#define PTY_MSG_INPUT                  0x01u
#define PTY_MSG_RESIZE                 0x02u
#define PTY_MSG_SIGNAL                 0x03u
#define PTY_MSG_REPLAY                 0x04u
#define PTY_MSG_STATUS                 0x05u
#define PTY_MSG_STOP                   0x06u
#define PTY_MSG_DISPLAY                0x07u

/* Holder -> Client message kinds */
#define PTY_MSG_HELLO                  0x81u
#define PTY_MSG_DATA                   0x82u
#define PTY_MSG_EXITED                 0x83u
#define PTY_MSG_REPLAY_END             0x84u
#define PTY_MSG_CHECKPOINT             0x85u
#define PTY_MSG_GRID                   0x86u

static inline void pty_put_u16be(uint8_t *dst, uint16_t v) {
    dst[0] = (uint8_t)(v >> 8);
    dst[1] = (uint8_t)(v & 0xffu);
}

static inline void pty_put_u32be(uint8_t *dst, uint32_t v) {
    dst[0] = (uint8_t)(v >> 24);
    dst[1] = (uint8_t)((v >> 16) & 0xffu);
    dst[2] = (uint8_t)((v >> 8) & 0xffu);
    dst[3] = (uint8_t)(v & 0xffu);
}

static inline void pty_put_u64be(uint8_t *dst, uint64_t v) {
    dst[0] = (uint8_t)(v >> 56);
    dst[1] = (uint8_t)((v >> 48) & 0xffu);
    dst[2] = (uint8_t)((v >> 40) & 0xffu);
    dst[3] = (uint8_t)((v >> 32) & 0xffu);
    dst[4] = (uint8_t)((v >> 24) & 0xffu);
    dst[5] = (uint8_t)((v >> 16) & 0xffu);
    dst[6] = (uint8_t)((v >> 8) & 0xffu);
    dst[7] = (uint8_t)(v & 0xffu);
}

static inline uint16_t pty_get_u16be(const uint8_t *src) {
    return (uint16_t)(((uint16_t)src[0] << 8) | (uint16_t)src[1]);
}

static inline uint32_t pty_get_u32be(const uint8_t *src) {
    return ((uint32_t)src[0] << 24) |
           ((uint32_t)src[1] << 16) |
           ((uint32_t)src[2] << 8) |
           (uint32_t)src[3];
}

static inline uint64_t pty_get_u64be(const uint8_t *src) {
    return ((uint64_t)src[0] << 56) |
           ((uint64_t)src[1] << 48) |
           ((uint64_t)src[2] << 40) |
           ((uint64_t)src[3] << 32) |
           ((uint64_t)src[4] << 24) |
           ((uint64_t)src[5] << 16) |
           ((uint64_t)src[6] << 8) |
           (uint64_t)src[7];
}

static inline void pty_encode_header(uint8_t out[PTY_HOLDER_HEADER_SIZE], uint8_t kind, uint32_t length) {
    out[0] = kind;
    pty_put_u32be(out + 1, length);
}

static inline void pty_decode_header(const uint8_t in[PTY_HOLDER_HEADER_SIZE], uint8_t *kind, uint32_t *length) {
    *kind = in[0];
    *length = pty_get_u32be(in + 1);
}

#endif /* PTY_HOLDER_PROTOCOL_H */

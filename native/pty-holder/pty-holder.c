#if defined(__APPLE__)
#  define _DARWIN_C_SOURCE
#elif defined(__linux__)
#  define _GNU_SOURCE
#else
#  define _POSIX_C_SOURCE 200809L
#  define _DEFAULT_SOURCE
#endif

#include "protocol.h"
#include <ghostty/vt.h>

#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <limits.h>
#include <poll.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <termios.h>
#include <time.h>
#include <unistd.h>

#if defined(__APPLE__)
#  include <dlfcn.h>
#  include <spawn.h>
extern char **environ;
/* dyld's; declared here for the same reason as openpty below. */
int _NSGetExecutablePath(char *buf, uint32_t *bufsize);
/* Declared here rather than from <util.h>, which zig cc's macOS headers
 * lack: the build then reads no SDK, and its bytes do not depend on the
 * host (libSystem exports openpty). */
struct winsize;
int openpty(int *amaster, int *aslave, char *name, struct termios *termp, struct winsize *winp);
#elif defined(__linux__)
#  include <pty.h>
#elif defined(__FreeBSD__)
#  include <libutil.h>
#else
#  include <util.h>
#endif

/* Tunables */
#define CLIENT_OUTBUF_MAX        (512u * 1024u)
#define CLIENT_STALL_TIMEOUT_MS  5000
#define REPLAY_CHUNK_SIZE        (32u * 1024u)
#define REPLAY_HIGH_WATER        (128u * 1024u)
#define PTY_INBUF_MAX            (2u * 1024u * 1024u)
#define STOP_SIGTERM_WAIT_MS     500
#define STOP_SIGKILL_WAIT_MS     500
/* How often a holder nobody is attached to looks whether its socket is
 * still the one it bound: without it no node can ever attach again. */
#define SOCK_CHECK_INTERVAL_MS   30000

/* Global self-pipe write end for async-signal-safe wakeup. */
static volatile sig_atomic_t g_sig_write_fd = -1;

static void on_signal(int signo) {
    int saved = errno;
    int fd = (int)g_sig_write_fd;
    if (fd >= 0) {
        char b = (signo == SIGCHLD) ? 'C' : 'T';
        if (write(fd, &b, 1) < 0) {
            /* Best-effort wakeup; EAGAIN means a byte is already pending. */
        }
    }
    errno = saved;
}

static int64_t now_ms(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) {
        return 0;
    }
    return (int64_t)ts.tv_sec * 1000 + (int64_t)(ts.tv_nsec / 1000000);
}

static int set_cloexec(int fd) {
    int flags = fcntl(fd, F_GETFD);
    if (flags < 0) return -1;
    return fcntl(fd, F_SETFD, flags | FD_CLOEXEC);
}

static int set_nonblock(int fd) {
    int flags = fcntl(fd, F_GETFL);
    if (flags < 0) return -1;
    return fcntl(fd, F_SETFL, flags | O_NONBLOCK);
}

static bool write_all_fd(int fd, const void *buf, size_t len) {
    const uint8_t *p = (const uint8_t *)buf;
    while (len > 0) {
        ssize_t n = write(fd, p, len);
        if (n < 0) {
            if (errno == EINTR) continue;
            return false;
        }
        p += (size_t)n;
        len -= (size_t)n;
    }
    return true;
}

/* Append a JSON-escaped string (without surrounding quotes) into dst. */
static size_t json_escape_str(char *dst, size_t dst_cap, const char *src) {
    size_t out = 0;
    for (const unsigned char *p = (const unsigned char *)src; *p != '\0'; p++) {
        unsigned char c = *p;
        if (c == '"' || c == '\\') {
            if (out + 2 >= dst_cap) break;
            dst[out++] = '\\';
            dst[out++] = (char)c;
        } else if (c < 0x20u) {
            if (out + 6 >= dst_cap) break;
            int n = snprintf(dst + out, dst_cap - out, "\\u%04x", (unsigned)c);
            if (n > 0) out += (size_t)n;
        } else {
            if (out + 1 >= dst_cap) break;
            dst[out++] = (char)c;
        }
    }
    if (dst_cap > 0) {
        dst[out < dst_cap ? out : dst_cap - 1] = '\0';
    }
    return out;
}

typedef enum {
    STAGE_UNKNOWN = 0,
    STAGE_ARGS = 1,
    STAGE_OPENPTY = 2,
    STAGE_SOCK_BIND = 3,
    STAGE_EXIT_RESERVE = 4,
    STAGE_FORK = 5,
    STAGE_SETSID = 6,
    STAGE_TIOCSCTTY = 7,
    STAGE_DUP2 = 8,
    STAGE_CHDIR = 9,
    STAGE_EXECVP = 10,
    STAGE_NONBLOCK = 11
} StartupStage;

typedef struct {
    uint16_t stage;
    int32_t errnum;
} ExecError;

static const char *stage_name(StartupStage stage) {
    switch (stage) {
        case STAGE_ARGS:         return "args";
        case STAGE_OPENPTY:      return "openpty";
        case STAGE_SOCK_BIND:    return "sock_bind";
        case STAGE_EXIT_RESERVE: return "exit_reserve";
        case STAGE_FORK:         return "fork";
        case STAGE_SETSID:       return "setsid";
        case STAGE_TIOCSCTTY:    return "tiocsctty";
        case STAGE_DUP2:         return "dup2";
        case STAGE_CHDIR:        return "chdir";
        case STAGE_EXECVP:       return "execvp";
        case STAGE_NONBLOCK:     return "nonblock";
        default:                 return "startup";
    }
}

static const char *errno_symbol(int errnum) {
    switch (errnum) {
        case ENOSPC:       return "ENOSPC";
#ifdef EDQUOT
        case EDQUOT:       return "EDQUOT";
#endif
        case EROFS:        return "EROFS";
        case EACCES:       return "EACCES";
        case EPERM:        return "EPERM";
        case ENOENT:       return "ENOENT";
        case EMFILE:       return "EMFILE";
        case ENFILE:       return "ENFILE";
        case EAGAIN:       return "EAGAIN";
        case ENAMETOOLONG: return "ENAMETOOLONG";
        case EBUSY:        return "EBUSY";
        case EADDRINUSE:   return "EADDRINUSE";
        case ENOMEM:       return "ENOMEM";
        case ENOTDIR:      return "ENOTDIR";
        default:           return NULL;
    }
}

static void report_startup_error_stage(int ready_fd, StartupStage stage, const char *msg, int errnum) {
    char raw[512];
    if (errnum != 0) {
        snprintf(raw, sizeof(raw), "%s: %s", msg, strerror(errnum));
    } else {
        snprintf(raw, sizeof(raw), "%s", msg);
    }
    if (ready_fd >= 0) {
        char escaped[768];
        char line[1024];
        json_escape_str(escaped, sizeof(escaped), raw);
        const char *sym = errno_symbol(errnum);
        int n;
        if (sym) {
            n = snprintf(
                line, sizeof(line),
                "{\"ok\":false,\"stage\":\"%s\",\"errno\":\"%s\",\"errnum\":%d,\"error\":\"%s\"}\n",
                stage_name(stage), sym, errnum, escaped
            );
        } else {
            n = snprintf(
                line, sizeof(line),
                "{\"ok\":false,\"stage\":\"%s\",\"errnum\":%d,\"error\":\"%s\"}\n",
                stage_name(stage), errnum, escaped
            );
        }
        if (n > 0) {
            size_t len = (size_t)n < sizeof(line) ? (size_t)n : sizeof(line) - 1;
            (void)write_all_fd(ready_fd, line, len);
        }
    } else {
        fprintf(stderr, "pty-holder: %s\n", raw);
    }
}

static void report_startup_error(int ready_fd, const char *msg, int errnum) {
    report_startup_error_stage(ready_fd, STAGE_UNKNOWN, msg, errnum);
}

/* -------------------------------------------------------------------------- */
/* Bounded circular ring buffer                                               */
/* -------------------------------------------------------------------------- */

typedef struct {
    uint8_t *buf;
    size_t cap;
    size_t head;
    size_t len;
    uint64_t end_seq;
} RingBuf;

static bool ring_init(RingBuf *r, size_t cap) {
    r->buf = (uint8_t *)calloc(1, cap);
    if (!r->buf) return false;
    r->cap = cap;
    r->head = 0;
    r->len = 0;
    r->end_seq = 0;
    return true;
}

static void ring_free(RingBuf *r) {
    free(r->buf);
    r->buf = NULL;
    r->cap = 0;
    r->head = 0;
    r->len = 0;
}

static uint64_t ring_start_seq(const RingBuf *r) {
    return r->end_seq - (uint64_t)r->len;
}

static void ring_append(RingBuf *r, const uint8_t *data, size_t n) {
    if (n == 0) return;
    if (n >= r->cap) {
        memcpy(r->buf, data + (n - r->cap), r->cap);
        r->head = 0;
        r->len = r->cap;
        r->end_seq += (uint64_t)n;
        return;
    }
    size_t first = r->cap - r->head;
    if (first > n) first = n;
    memcpy(r->buf + r->head, data, first);
    if (n > first) {
        memcpy(r->buf, data + first, n - first);
    }
    r->head = (r->head + n) % r->cap;
    r->len = (r->len + n > r->cap) ? r->cap : (r->len + n);
    r->end_seq += (uint64_t)n;
}

/* Return contiguous slice starting at seq (caller ensures ring_start_seq <= seq < end_seq). */
static const uint8_t *ring_slice(const RingBuf *r, uint64_t seq, size_t max_len, size_t *out_len) {
    uint64_t start = ring_start_seq(r);
    size_t skip = (size_t)(seq - start);
    size_t avail = (size_t)(r->end_seq - seq);
    size_t oldest = (r->head + r->cap - r->len) % r->cap;
    size_t pos = (oldest + skip) % r->cap;
    size_t contig = r->cap - pos;
    size_t take = avail < contig ? avail : contig;
    if (take > max_len) take = max_len;
    *out_len = take;
    return r->buf + pos;
}

/* -------------------------------------------------------------------------- */
/* Dynamic byte queue for PTY stdin & client I/O                              */
/* -------------------------------------------------------------------------- */

typedef struct {
    uint8_t *buf;
    size_t off;
    size_t len;
    size_t cap;
} ByteQueue;

static void bq_free(ByteQueue *q) {
    free(q->buf);
    q->buf = NULL;
    q->off = 0;
    q->len = 0;
    q->cap = 0;
}

static size_t bq_pending(const ByteQueue *q) {
    return q->len - q->off;
}

static void bq_consume(ByteQueue *q, size_t n) {
    q->off += n;
    if (q->off >= q->len) {
        q->off = 0;
        q->len = 0;
        if (q->cap > 65536u) {
            bq_free(q);
        }
    } else if (q->off >= q->cap / 2u && q->off > 4096u) {
        size_t rem = q->len - q->off;
        memmove(q->buf, q->buf + q->off, rem);
        q->off = 0;
        q->len = rem;
    }
}

static bool bq_reserve(ByteQueue *q, size_t add, size_t max_cap) {
    size_t pend = q->len - q->off;
    if (add > max_cap || pend > max_cap - add) return false;
    if (q->cap - q->len >= add) return true;
    if (q->off > 0) {
        memmove(q->buf, q->buf + q->off, pend);
        q->off = 0;
        q->len = pend;
        if (q->cap - q->len >= add) return true;
    }
    size_t need = pend + add;
    size_t new_cap = q->cap ? q->cap : 16384u;
    while (new_cap < need) {
        if (new_cap >= max_cap / 2u) {
            new_cap = max_cap;
            break;
        }
        new_cap *= 2u;
    }
    if (new_cap < need) new_cap = need;
    if (new_cap > max_cap) return false;
    uint8_t *nb = (uint8_t *)realloc(q->buf, new_cap);
    if (!nb) return false;
    q->buf = nb;
    q->cap = new_cap;
    return true;
}

static bool bq_append(ByteQueue *q, const void *data, size_t len, size_t max_cap) {
    if (len == 0) return true;
    if (!bq_reserve(q, len, max_cap)) return false;
    memcpy(q->buf + q->len, data, len);
    q->len += len;
    return true;
}

/* -------------------------------------------------------------------------- */
/* Client connection state                                                    */
/* -------------------------------------------------------------------------- */

typedef struct {
    int fd;
    ByteQueue in;
    ByteQueue out;
    enum { LIVE, AWAIT_REPLAY, REPLAY } flow;
    uint8_t *snapshot;
    size_t snapshot_len, snapshot_off;
    uint64_t replay_cursor;
    int64_t last_write_ms;
    bool connected_while_alive;
    bool exited_queued;
    uint64_t total_out_queued;
    uint64_t total_out_written;
    uint64_t exited_flush_mark;
} ClientState;

static void client_init(ClientState *c) {
    memset(c, 0, sizeof(*c));
    c->fd = -1;
}

static void client_close(ClientState *c) {
    if (c->fd >= 0) {
        close(c->fd);
        c->fd = -1;
    }
    bq_free(&c->in);
    bq_free(&c->out);
    if (c->snapshot) ghostty_free(NULL, c->snapshot, c->snapshot_len);
    c->snapshot = NULL;
    c->flow = LIVE;
    c->replay_cursor = 0;
    c->last_write_ms = 0;
    c->connected_while_alive = false;
    c->exited_queued = false;
    c->total_out_queued = 0;
    c->total_out_written = 0;
    c->exited_flush_mark = 0;
}

static bool client_exited_flushed(const ClientState *c) {
    return c->exited_queued && c->total_out_written >= c->exited_flush_mark;
}

/* -------------------------------------------------------------------------- */
/* Holder state                                                               */
/* -------------------------------------------------------------------------- */

typedef struct {
    const char *sock_path;
    dev_t sock_dev;
    ino_t sock_ino;
    bool sock_bound;
    int exit_res_fd;
    char exit_res_path[PATH_MAX];

    int listen_fd;
    int master_fd;
    int sig_read_fd;
    int sig_write_fd;

    pid_t child_pid;
    pid_t child_pgid;
    uint16_t cols;
    uint16_t rows;
    uint32_t exit_grace_ms;

    bool child_exited;
    int exit_code;
    int exit_signal;
    int64_t exit_grace_deadline_ms;

    bool stopping;
    bool sigkill_sent;
    int64_t stop_kill_deadline_ms;
    bool done;
    int64_t next_sock_check_ms;

    GhosttyTerminal vt;
    GhosttySizeReportSize display;
    GhosttyColorScheme scheme;
    RingBuf ring;
    ByteQueue pty_in;
    ClientState client;
} HolderState;

static bool is_allowed_signal(int signo) {
    switch (signo) {
        case SIGHUP:
        case SIGINT:
        case SIGQUIT:
        case SIGTERM:
        case SIGKILL:
        case SIGTSTP:
        case SIGCONT:
        case SIGWINCH:
        case SIGUSR1:
        case SIGUSR2:
            return true;
        default:
            return false;
    }
}

static bool verify_peer_uid(int client_fd) {
#if defined(__APPLE__) || defined(__FreeBSD__) || defined(__OpenBSD__) || defined(__NetBSD__)
    uid_t peer_uid = (uid_t)-1;
    gid_t peer_gid = (gid_t)-1;
    if (getpeereid(client_fd, &peer_uid, &peer_gid) != 0) {
        return false;
    }
    return peer_uid == geteuid();
#elif defined(__linux__)
    struct ucred cred;
    socklen_t len = (socklen_t)sizeof(cred);
    memset(&cred, 0, sizeof(cred));
    if (getsockopt(client_fd, SOL_SOCKET, SO_PEERCRED, &cred, &len) != 0 ||
        len != (socklen_t)sizeof(cred)) {
        return false;
    }
    return cred.uid == geteuid();
#else
#  error "Unsupported platform: unix socket peer credential check is required"
#endif
}

/* Flush queued bytes to client_fd. Closes client on fatal write error. */
static void client_flush(HolderState *st) {
    ClientState *c = &st->client;
    while (c->fd >= 0 && bq_pending(&c->out) > 0) {
        ssize_t n = write(c->fd, c->out.buf + c->out.off, bq_pending(&c->out));
        if (n > 0) {
            bq_consume(&c->out, (size_t)n);
            c->total_out_written += (uint64_t)n;
            c->last_write_ms = now_ms();
            continue;
        }
        if (n < 0 && errno == EINTR) continue;
        if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
            break;
        }
        /* Broken pipe / connection reset / other socket error. */
        bool exit_now = st->child_exited && c->connected_while_alive && client_exited_flushed(c);
        client_close(c);
        if (exit_now) st->done = true;
        return;
    }
}

/* Enqueue a raw frame (header + optional prefix + payload) into client.out.
 * Returns false if the client would exceed CLIENT_OUTBUF_MAX even after a flush. */
static bool client_queue_frame2(HolderState *st, uint8_t kind,
                                const void *p1, size_t l1,
                                const void *p2, size_t l2) {
    ClientState *c = &st->client;
    if (c->fd < 0) return false;
    size_t payload_len = l1 + l2;
    if (payload_len > PTY_HOLDER_MAX_PAYLOAD) return false;
    size_t total = PTY_HOLDER_HEADER_SIZE + payload_len;

    if (bq_pending(&c->out) + total > CLIENT_OUTBUF_MAX) {
        client_flush(st);
        if (c->fd < 0) return false;
        if (bq_pending(&c->out) + total > CLIENT_OUTBUF_MAX) {
            return false;
        }
    }

    bool was_empty = (bq_pending(&c->out) == 0);
    if (!bq_reserve(&c->out, total, CLIENT_OUTBUF_MAX)) return false;

    uint8_t hdr[PTY_HOLDER_HEADER_SIZE];
    pty_encode_header(hdr, kind, (uint32_t)payload_len);
    memcpy(c->out.buf + c->out.len, hdr, PTY_HOLDER_HEADER_SIZE);
    c->out.len += PTY_HOLDER_HEADER_SIZE;
    if (l1 > 0) {
        memcpy(c->out.buf + c->out.len, p1, l1);
        c->out.len += l1;
    }
    if (l2 > 0) {
        memcpy(c->out.buf + c->out.len, p2, l2);
        c->out.len += l2;
    }
    c->total_out_queued += (uint64_t)total;
    if (was_empty) {
        c->last_write_ms = now_ms();
    }
    return true;
}

static bool client_queue_hello(HolderState *st) {
    char json[512];
    int n = snprintf(
        json, sizeof(json),
        "{\"v\":%u,\"snapshot\":%s,\"pid\":%ld,\"pgid\":%ld,\"cols\":%u,\"rows\":%u,"
        "\"exited\":%s,\"exit_code\":%d,\"signal\":%d,"
        "\"ring_start_seq\":%" PRIu64 ",\"ring_end_seq\":%" PRIu64 "}",
        (unsigned)PTY_HOLDER_PROTO_VERSION, st->vt ? "true" : "false",
        (long)st->child_pid,
        (long)st->child_pgid,
        (unsigned)st->cols,
        (unsigned)st->rows,
        st->child_exited ? "true" : "false",
        st->exit_code,
        st->exit_signal,
        ring_start_seq(&st->ring),
        st->ring.end_seq
    );
    if (n <= 0 || (size_t)n >= sizeof(json)) return false;
    return client_queue_frame2(st, PTY_MSG_HELLO, json, (size_t)n, NULL, 0);
}

static bool client_queue_exited(HolderState *st) {
    ClientState *c = &st->client;
    if (c->fd < 0 || c->exited_queued) return true;
    char json[128];
    int n = snprintf(json, sizeof(json),
                     "{\"exit_code\":%d,\"signal\":%d}",
                     st->exit_code, st->exit_signal);
    if (n <= 0 || (size_t)n >= sizeof(json)) return false;
    if (!client_queue_frame2(st, PTY_MSG_EXITED, json, (size_t)n, NULL, 0)) {
        return false;
    }
    c->exited_queued = true;
    c->exited_flush_mark = c->total_out_queued;
    return true;
}

static bool client_queue_data(HolderState *st, uint64_t end_seq, const uint8_t *data, size_t len) {
    uint8_t seq_be[8];
    pty_put_u64be(seq_be, end_seq);
    return client_queue_frame2(st, PTY_MSG_DATA, seq_be, sizeof(seq_be), data, len);
}

static bool client_queue_replay_end(HolderState *st, uint64_t end_seq) {
    uint8_t seq_be[8];
    pty_put_u64be(seq_be, end_seq);
    return client_queue_frame2(st, PTY_MSG_REPLAY_END, seq_be, sizeof(seq_be), NULL, 0);
}

static void client_pump_replay(HolderState *st) {
    ClientState *c = &st->client;
    while (c->fd >= 0 && c->flow == REPLAY) {
        if (bq_pending(&c->out) >= REPLAY_HIGH_WATER) break;
        /* Finish a checkpoint before considering a newer one. The PTY keeps
         * draining, even if another resize or gap occurs during this send. */
        if (c->snapshot) {
            uint8_t hdr[16];
            pty_put_u64be(hdr, c->replay_cursor);
            pty_put_u32be(hdr + 8, (uint32_t)c->snapshot_len);
            pty_put_u32be(hdr + 12, (uint32_t)c->snapshot_off);
            size_t n = c->snapshot_len - c->snapshot_off;
            if (n > REPLAY_CHUNK_SIZE) n = REPLAY_CHUNK_SIZE;
            if (!client_queue_frame2(st, PTY_MSG_CHECKPOINT, hdr, sizeof(hdr), c->snapshot + c->snapshot_off, n)) break;
            c->snapshot_off += n;
            if (c->snapshot_off == c->snapshot_len) {
                ghostty_free(NULL, c->snapshot, c->snapshot_len);
                c->snapshot = NULL;
            }
            continue;
        }
        uint64_t rstart = ring_start_seq(&st->ring);
        if (c->replay_cursor < rstart && st->vt) {
            if (ghostty_snapshot_encode_alloc(st->vt, NULL, &c->snapshot, &c->snapshot_len) != GHOSTTY_SUCCESS ||
                c->snapshot_len == 0 || c->snapshot_len > (16u << 20)) {
                client_close(c);
                return;
            }
            c->replay_cursor = st->ring.end_seq;
            c->snapshot_off = 0;
            continue;
        }
        if (c->replay_cursor < rstart) c->replay_cursor = rstart;
        if (c->replay_cursor >= st->ring.end_seq) {
            if (!client_queue_replay_end(st, st->ring.end_seq)) {
                break; /* Wait for POLLOUT to free buffer space. */
            }
            c->flow = LIVE;
            if (st->child_exited && !c->exited_queued) {
                if (!client_queue_exited(st)) {
                    client_close(c);
                    return;
                }
            }
            break;
        }
        size_t chunk_len = 0;
        const uint8_t *chunk = ring_slice(&st->ring, c->replay_cursor, REPLAY_CHUNK_SIZE, &chunk_len);
        if (chunk_len == 0) break;
        uint64_t next_seq = c->replay_cursor + (uint64_t)chunk_len;
        if (!client_queue_data(st, next_seq, chunk, chunk_len)) {
            break;
        }
        c->replay_cursor = next_seq;
    }
    client_flush(st);
}

/* -------------------------------------------------------------------------- */
/* PTY master I/O and child lifecycle                                         */
/* -------------------------------------------------------------------------- */

static void flush_pty_in(HolderState *st) {
    while (st->master_fd >= 0 && bq_pending(&st->pty_in) > 0) {
        ssize_t n = write(st->master_fd, st->pty_in.buf + st->pty_in.off, bq_pending(&st->pty_in));
        if (n > 0) {
            bq_consume(&st->pty_in, (size_t)n);
            continue;
        }
        if (n < 0 && errno == EINTR) continue;
        if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) break;
        /* Master write error (e.g. EIO after slave closed): discard pending stdin. */
        bq_free(&st->pty_in);
        break;
    }
}

static void write_pty_input(HolderState *st, const uint8_t *data, size_t len) {
    if (st->master_fd < 0 || len == 0) return;
    size_t offset = 0;
    if (bq_pending(&st->pty_in) == 0) {
        while (offset < len) {
            ssize_t n = write(st->master_fd, data + offset, len - offset);
            if (n > 0) {
                offset += (size_t)n;
                continue;
            }
            if (n < 0 && errno == EINTR) continue;
            if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) break;
            return;
        }
    }
    if (offset < len) {
        (void)bq_append(&st->pty_in, data + offset, len - offset, PTY_INBUF_MAX);
    }
}

/* Exactly one terminal answers queries, even with no viewers attached.
 * It has no clipboard, notification, file, or window callbacks. */
static void vt_reply(GhosttyTerminal terminal, void *user, const uint8_t *data, size_t len) {
    (void)terminal;
    write_pty_input(user, data, len);
}

static bool vt_size(GhosttyTerminal terminal, void *user, GhosttySizeReportSize *out) {
    (void)terminal;
    *out = ((HolderState *)user)->display;
    return true;
}

static bool vt_scheme(GhosttyTerminal terminal, void *user, GhosttyColorScheme *out) {
    (void)terminal;
    *out = ((HolderState *)user)->scheme;
    return true;
}

static bool valid_grid(uint16_t cols, uint16_t rows) {
    return cols && rows && cols <= 4096 && rows <= 4096 && (uint32_t)cols * rows <= 1000000;
}

static bool vt_init(HolderState *st) {
    const size_t bytes = 4u << 20, lines = 2000, continuation = 1u << 20;
    const GhosttyTerminalModeConfig grapheme = { GHOSTTY_MODE_GRAPHEME_CLUSTER, true };
    st->display = (GhosttySizeReportSize){ st->rows, st->cols, 8, 16 };
    st->scheme = GHOSTTY_COLOR_SCHEME_DARK;
    return ghostty_terminal_new(NULL, &st->vt, st->cols, st->rows) == GHOSTTY_SUCCESS &&
        ghostty_terminal_set(st->vt, GHOSTTY_TERMINAL_OPT_USERDATA, st) == GHOSTTY_SUCCESS &&
        ghostty_terminal_set(st->vt, GHOSTTY_TERMINAL_OPT_MODE_DEFAULT, &grapheme) == GHOSTTY_SUCCESS &&
        ghostty_terminal_set(st->vt, GHOSTTY_TERMINAL_OPT_SCROLLBACK_MAX_BYTES, &bytes) == GHOSTTY_SUCCESS &&
        ghostty_terminal_set(st->vt, GHOSTTY_TERMINAL_OPT_SCROLLBACK_MAX_LINES, &lines) == GHOSTTY_SUCCESS &&
        ghostty_terminal_set(st->vt, GHOSTTY_TERMINAL_OPT_CONTINUATION_MAX_BYTES, &continuation) == GHOSTTY_SUCCESS &&
        ghostty_terminal_set(st->vt, GHOSTTY_TERMINAL_OPT_WRITE_PTY, vt_reply) == GHOSTTY_SUCCESS &&
        ghostty_terminal_set(st->vt, GHOSTTY_TERMINAL_OPT_SIZE, vt_size) == GHOSTTY_SUCCESS &&
        ghostty_terminal_set(st->vt, GHOSTTY_TERMINAL_OPT_COLOR_SCHEME, vt_scheme) == GHOSTTY_SUCCESS;
}

static void emit_pty_bytes(HolderState *st, const uint8_t *buf, size_t n) {
    if (n == 0) return;
    if (st->vt) ghostty_terminal_vt_write(st->vt, buf, n);
    ring_append(&st->ring, buf, n);

    ClientState *c = &st->client;
    if (c->fd >= 0 && c->flow == LIVE) {
        if (!client_queue_data(st, st->ring.end_seq, buf, n)) {
            /* Retry through the ring or a checkpoint once the peer drains. */
            if (c->fd < 0) return;
            c->flow = REPLAY;
            c->replay_cursor = st->ring.end_seq - (uint64_t)n;
            return;
        }
        client_flush(st);
    }
}

/* Drain readable PTY bytes; returns true if master hit EOF/EIO and was closed. */
static bool drain_pty_master(HolderState *st, int max_reads) {
    uint8_t buf[16384];
    for (int i = 0; i < max_reads && st->master_fd >= 0; i++) {
        ssize_t n = read(st->master_fd, buf, sizeof(buf));
        if (n > 0) {
            emit_pty_bytes(st, buf, (size_t)n);
            continue;
        }
        if (n < 0 && errno == EINTR) continue;
        if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
            return false;
        }
        /* EOF (0 on macOS) or EIO (Linux) or fatal error: close master FD. */
        close(st->master_fd);
        st->master_fd = -1;
        bq_free(&st->pty_in);
        return true;
    }
    return false;
}

static void deliver_signal(HolderState *st, int signo) {
    if (st->child_exited || st->child_pgid <= 0) return;
    pid_t fg = (st->master_fd >= 0) ? tcgetpgrp(st->master_fd) : -1;

    switch (signo) {
        case SIGINT:
        case SIGQUIT:
        case SIGTSTP:
            /* Job-control interrupt/suspend signals target the active PTY
             * foreground process group, falling back to child_pgid. */
            if (fg > 0 && fg != st->child_pgid) {
                if (kill(-fg, signo) == 0) return;
            }
            if (kill(-st->child_pgid, signo) != 0 && errno == ESRCH && st->child_pid > 0) {
                (void)kill(st->child_pid, signo);
            }
            return;

        case SIGHUP:
        case SIGTERM:
        case SIGKILL:
        case SIGCONT:
        case SIGWINCH:
            /* Signal both the foreground job group (if distinct) and child_pgid. */
            if (fg > 0 && fg != st->child_pgid) {
                (void)kill(-fg, signo);
            }
            if (kill(-st->child_pgid, signo) != 0 && errno == ESRCH && st->child_pid > 0) {
                (void)kill(st->child_pid, signo);
            }
            return;

        default:
            if (kill(-st->child_pgid, signo) != 0 && errno == ESRCH && st->child_pid > 0) {
                (void)kill(st->child_pid, signo);
            }
            return;
    }
}

static void begin_stop(HolderState *st) {
    st->stopping = true;
    if (st->child_exited) {
        st->done = true;
        return;
    }
    if (!st->sigkill_sent && st->stop_kill_deadline_ms == 0) {
        deliver_signal(st, SIGTERM);
        st->stop_kill_deadline_ms = now_ms() + STOP_SIGTERM_WAIT_MS;
    }
}

static bool socket_lost(const HolderState *st);

/* Leaves the program's exit, when no stop asked for it, in the exit record
 * beside the socket (protocol.h PTY_HOLDER_EXIT_SUFFIX: "<exit_code>
 * <signal> <pid>\n", 0600, written under a temporary name and renamed into
 * place): a node that comes back after this holder is gone learns how the
 * program ended (docs/features/21-terminal-core.md). The pid ties it to that
 * program. Not when the socket is no longer this holder's (its directory
 * removed and made again): the path may be another terminal's by then. The
 * node removes it once it knows. Best effort: without it the node does as
 * with a holder of an earlier release. */
static bool format_exit_paths(const char *sock_path, char *exit_path, size_t exit_cap, char *res_path, size_t res_cap) {
    if (!sock_path) return false;
    static const char suffix[] = ".sock";
    size_t len = strlen(sock_path);
    size_t slen = sizeof(suffix) - 1;
    size_t base = (len > slen && strcmp(sock_path + len - slen, suffix) == 0) ? len - slen : len;
    if (base > INT_MAX) return false;
    if (exit_path && exit_cap > 0) {
        int n = snprintf(exit_path, exit_cap, "%.*s%s", (int)base, sock_path, PTY_HOLDER_EXIT_SUFFIX);
        if (n < 0 || (size_t)n >= exit_cap) return false;
    }
    if (res_path && res_cap > 0) {
        int n = snprintf(res_path, res_cap, "%.*s%s", (int)base, sock_path, PTY_HOLDER_EXIT_RES_SUFFIX);
        if (n < 0 || (size_t)n >= res_cap) return false;
    }
    return true;
}

static bool is_space_or_ro_errno(int err) {
    if (err == ENOSPC || err == EROFS) return true;
#ifdef EDQUOT
    if (err == EDQUOT) return true;
#endif
    return false;
}

static bool pwrite_all_fd(int fd, const void *buf, size_t len, off_t offset) {
    const uint8_t *p = (const uint8_t *)buf;
    size_t off = 0;
    while (off < len) {
        ssize_t n = pwrite(fd, p + off, len - off, offset + (off_t)off);
        if (n < 0) {
            if (errno == EINTR) continue;
            return false;
        }
        if (n == 0) return false;
        off += (size_t)n;
    }
    return true;
}

/* Pre-allocates <addr>.exitres (64 bytes, 0600, O_CREAT|O_EXCL|O_NOFOLLOW)
 * during startup so writing the exit record on child exit cannot fail with
 * ENOSPC. Fails startup immediately on ENOSPC/EDQUOT/EROFS; falls back to the
 * legacy exit temp-file path on non-space errors (e.g. stale file). */
static bool reserve_exit_record(HolderState *st, int ready_fd) {
    char res_path[PATH_MAX];
    if (!format_exit_paths(st->sock_path, NULL, 0, res_path, sizeof(res_path))) {
        return true;
    }
    int fd = open(res_path, O_RDWR | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600);
    if (fd < 0) {
        int err = errno;
        if (is_space_or_ro_errno(err)) {
            report_startup_error_stage(ready_fd, STAGE_EXIT_RESERVE, "failed to reserve exit record", err);
            return false;
        }
        return true;
    }
#if defined(__linux__)
    int fr = posix_fallocate(fd, 0, PTY_HOLDER_EXIT_RES_BYTES);
    if (fr != 0 && is_space_or_ro_errno(fr)) {
        close(fd);
        (void)unlink(res_path);
        report_startup_error_stage(ready_fd, STAGE_EXIT_RESERVE, "failed to allocate exit record", fr);
        return false;
    }
#endif
    uint8_t zeros[PTY_HOLDER_EXIT_RES_BYTES];
    memset(zeros, 0, sizeof(zeros));
    if (!pwrite_all_fd(fd, zeros, sizeof(zeros), 0) || fsync(fd) != 0) {
        int err = errno;
        close(fd);
        (void)unlink(res_path);
        if (is_space_or_ro_errno(err)) {
            report_startup_error_stage(ready_fd, STAGE_EXIT_RESERVE, "failed to write exit record reservation", err);
            return false;
        }
        return true;
    }
    st->exit_res_fd = fd;
    memcpy(st->exit_res_path, res_path, strlen(res_path) + 1);
    return true;
}

static void cleanup_exit_reservation(HolderState *st, bool unlink_file) {
    if (st->exit_res_fd >= 0) {
        close(st->exit_res_fd);
        st->exit_res_fd = -1;
    }
    if (st->exit_res_path[0] != '\0') {
        if (unlink_file) (void)unlink(st->exit_res_path);
        st->exit_res_path[0] = '\0';
    }
}

static void write_exit_record(HolderState *st) {
    if (!st->sock_bound || !st->sock_path || socket_lost(st)) {
        cleanup_exit_reservation(st, false);
        return;
    }
    char path[PATH_MAX];
    if (!format_exit_paths(st->sock_path, path, sizeof(path), NULL, 0)) return;
    char line[64];
    int w = snprintf(line, sizeof(line), "%d %d %ld\n", st->exit_code, st->exit_signal, (long)st->child_pid);
    if (w <= 0 || (size_t)w >= sizeof(line)) return;

    /* Preferred path: overwrite the pre-reserved file in place, truncate to
     * exact record length, fsync, and atomically rename to <addr>.exit. */
    if (st->exit_res_fd >= 0 && st->exit_res_path[0] != '\0') {
        int fd = st->exit_res_fd;
        st->exit_res_fd = -1;
        bool ok = pwrite_all_fd(fd, line, (size_t)w, 0) && ftruncate(fd, (off_t)w) == 0 && fsync(fd) == 0;
        if (close(fd) != 0) ok = false;
        if (ok && rename(st->exit_res_path, path) == 0) {
            st->exit_res_path[0] = '\0';
            return;
        }
        (void)unlink(st->exit_res_path);
        st->exit_res_path[0] = '\0';
    }

    /* Fallback path when reservation was unavailable. */
    char tmp[PATH_MAX];
    int n = snprintf(tmp, sizeof(tmp), "%s.%ld.tmp", path, (long)getpid());
    if (n < 0 || (size_t)n >= sizeof(tmp)) return;
    int fd = open(tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600);
    if (fd < 0) return;
    bool ok = write(fd, line, (size_t)w) == (ssize_t)w;
    if (close(fd) != 0) ok = false;
    if (!ok || rename(tmp, path) != 0) (void)unlink(tmp);
}

static void reap_child(HolderState *st) {
    if (st->child_exited || st->child_pid <= 0) return;
    int wstatus = 0;
    pid_t r;
    do {
        r = waitpid(st->child_pid, &wstatus, WNOHANG);
    } while (r < 0 && errno == EINTR);

    if (r != st->child_pid) {
        if (r < 0 && errno == ECHILD) {
            st->child_exited = true;
            st->exit_code = -1;
            st->exit_signal = 0;
        } else {
            return;
        }
    } else {
        if (!WIFEXITED(wstatus) && !WIFSIGNALED(wstatus)) {
            return;
        }
        /* Drain any remaining bytes buffered in the PTY kernel line discipline
         * before marking exit and queueing EXITED. */
        if (st->master_fd >= 0) {
            (void)drain_pty_master(st, 256);
            if (st->master_fd >= 0) {
                close(st->master_fd);
                st->master_fd = -1;
                bq_free(&st->pty_in);
            }
        }
        st->child_exited = true;
        if (WIFEXITED(wstatus)) {
            st->exit_code = WEXITSTATUS(wstatus);
            st->exit_signal = 0;
        } else {
            st->exit_code = -1;
            st->exit_signal = WTERMSIG(wstatus);
        }
    }

    /* Written before a node is told, so the node that hears of the exit
     * finds the record to remove. */
    if (!st->stopping) write_exit_record(st);

    if (st->client.fd >= 0 && st->client.flow == LIVE && !st->client.exited_queued) {
        if (!client_queue_exited(st)) {
            client_close(&st->client);
        } else {
            client_flush(st);
        }
    }

    if (st->stopping) {
        st->done = true;
        return;
    }

    st->exit_grace_deadline_ms = now_ms() + (int64_t)st->exit_grace_ms;
    if (st->exit_grace_ms == 0 && (st->client.fd < 0 || client_exited_flushed(&st->client))) {
        st->done = true;
    }
}

/* -------------------------------------------------------------------------- */
/* Client accept & frame dispatch                                             */
/* -------------------------------------------------------------------------- */

static void accept_clients(HolderState *st) {
    for (;;) {
        int cfd = accept(st->listen_fd, NULL, NULL);
        if (cfd < 0) {
            if (errno == EINTR) continue;
            if (errno == EAGAIN || errno == EWOULDBLOCK) break;
            break;
        }
        if (set_cloexec(cfd) != 0 || set_nonblock(cfd) != 0) {
            close(cfd);
            continue;
        }
        /* Mandatory peer UID security check on EVERY accepted client. */
        if (!verify_peer_uid(cfd)) {
            close(cfd);
            continue;
        }
        /* Gracefully supersede any older attached client (hot-reload / takeover). */
        if (st->client.fd >= 0) {
            client_close(&st->client);
        }
        client_init(&st->client);
        st->client.fd = cfd;
        if (st->vt) st->client.flow = AWAIT_REPLAY;
        st->client.last_write_ms = now_ms();
        st->client.connected_while_alive = !st->child_exited;

        if (!client_queue_hello(st)) {
            client_close(&st->client);
            continue;
        }
        if (st->child_exited && !st->vt) {
            if (!client_queue_exited(st)) {
                client_close(&st->client);
                continue;
            }
        }
        client_flush(st);
    }
}

static bool dispatch_client_frame(HolderState *st, uint8_t kind, const uint8_t *payload, uint32_t len) {
    switch (kind) {
        case PTY_MSG_INPUT:
            write_pty_input(st, payload, len);
            return true;

        case PTY_MSG_DISPLAY: {
            if (!st->vt || len != 14u) return false;
            const uint8_t mask = payload[13];
            if (mask & 8) {
                st->display.cell_width = pty_get_u16be(payload);
                st->display.cell_height = pty_get_u16be(payload + 2);
            }
            const GhosttyColorRgb fg = { payload[4], payload[5], payload[6] };
            const GhosttyColorRgb bg = { payload[7], payload[8], payload[9] };
            const GhosttyColorRgb cursor = { payload[10], payload[11], payload[12] };
            if (mask & 1) ghostty_terminal_set(st->vt, GHOSTTY_TERMINAL_OPT_COLOR_FOREGROUND, &fg);
            if (mask & 2) {
                st->scheme = 299 * bg.r + 587 * bg.g + 114 * bg.b < 128000 ? GHOSTTY_COLOR_SCHEME_DARK : GHOSTTY_COLOR_SCHEME_LIGHT;
                ghostty_terminal_set(st->vt, GHOSTTY_TERMINAL_OPT_COLOR_BACKGROUND, &bg);
            }
            if (mask & 4) ghostty_terminal_set(st->vt, GHOSTTY_TERMINAL_OPT_COLOR_CURSOR, &cursor);
            return true;
        }

        case PTY_MSG_RESIZE: {
            if (len != 4u) return false;
            uint16_t cols = pty_get_u16be(payload);
            uint16_t rows = pty_get_u16be(payload + 2);
            if (!cols || !rows || (st->vt && !valid_grid(cols, rows))) return true;
            if (st->cols == cols && st->rows == rows) return true;
            if (st->vt) {
                st->display.columns = cols;
                st->display.rows = rows;
                if (ghostty_terminal_resize(st->vt, cols, rows, st->display.cell_width, st->display.cell_height) != GHOSTTY_SUCCESS)
                    return false;
                /* Resizing is an ordered mutation. A byte suffix alone cannot
                 * express a resize, including a resize back to the old grid. */
                st->ring.len = 0;
                uint8_t seq[8];
                pty_put_u64be(seq, ++st->ring.end_seq);
                if (st->client.flow == LIVE && !client_queue_frame2(st, PTY_MSG_GRID, seq, sizeof(seq), payload, len)) {
                    st->client.flow = REPLAY;
                    st->client.replay_cursor = st->ring.end_seq - 1;
                }
            }
            st->cols = cols;
            st->rows = rows;
            if (st->master_fd >= 0) {
                struct winsize ws;
                memset(&ws, 0, sizeof(ws));
                ws.ws_col = cols;
                ws.ws_row = rows;
                (void)ioctl(st->master_fd, TIOCSWINSZ, &ws);
            }
            return true;
        }

        case PTY_MSG_SIGNAL: {
            if (len != 4u) return false;
            uint32_t raw_sig = pty_get_u32be(payload);
            if (raw_sig > (uint32_t)INT_MAX) return true;
            int signo = (int)raw_sig;
            if (!is_allowed_signal(signo)) return true;
            deliver_signal(st, signo);
            return true;
        }

        case PTY_MSG_REPLAY: {
            if (len != 8u) return false;
            uint64_t from_seq = pty_get_u64be(payload);
            if (st->client.flow == REPLAY || from_seq > st->ring.end_seq) return false;
            st->client.flow = REPLAY;
            st->client.replay_cursor = from_seq;
            client_pump_replay(st);
            return st->client.fd >= 0;
        }

        case PTY_MSG_STATUS: {
            if (len != 0u) return false;
            if (!client_queue_hello(st)) return false;
            client_flush(st);
            return st->client.fd >= 0;
        }

        case PTY_MSG_STOP: {
            if (len != 0u) return false;
            begin_stop(st);
            return true;
        }

        default:
            return false;
    }
}

static void handle_client_read(HolderState *st) {
    ClientState *c = &st->client;
    uint8_t tmp[16384];
    const size_t max_in = PTY_HOLDER_HEADER_SIZE + PTY_HOLDER_MAX_PAYLOAD;

    for (int iter = 0; iter < 8 && c->fd >= 0; iter++) {
        ssize_t n = read(c->fd, tmp, sizeof(tmp));
        if (n > 0) {
            if (!bq_append(&c->in, tmp, (size_t)n, max_in + sizeof(tmp))) {
                client_close(c);
                return;
            }
            /* Parse all complete frames currently buffered. */
            while (c->fd >= 0 && bq_pending(&c->in) >= PTY_HOLDER_HEADER_SIZE) {
                const uint8_t *p = c->in.buf + c->in.off;
                uint8_t kind = 0;
                uint32_t plen = 0;
                pty_decode_header(p, &kind, &plen);
                if (plen > PTY_HOLDER_MAX_PAYLOAD) {
                    client_close(c);
                    return;
                }
                size_t frame_len = PTY_HOLDER_HEADER_SIZE + (size_t)plen;
                if (bq_pending(&c->in) < frame_len) {
                    break;
                }
                const uint8_t *payload = p + PTY_HOLDER_HEADER_SIZE;
                bool ok = dispatch_client_frame(st, kind, payload, plen);
                if (c->fd < 0) return;
                if (!ok) {
                    client_close(c);
                    return;
                }
                bq_consume(&c->in, frame_len);
                if (st->done) return;
            }
            continue;
        }
        if (n < 0 && errno == EINTR) continue;
        if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) break;

        /* Client closed (EOF) or read error. */
        bool exit_now = st->child_exited && c->connected_while_alive && client_exited_flushed(c);
        client_close(c);
        if (exit_now) {
            st->done = true;
        }
        return;
    }
}

static void handle_sig_pipe(HolderState *st) {
    char buf[64];
    bool saw_term = false;
    bool saw_chld = false;
    for (;;) {
        ssize_t n = read(st->sig_read_fd, buf, sizeof(buf));
        if (n > 0) {
            for (ssize_t i = 0; i < n; i++) {
                if (buf[i] == 'T') saw_term = true;
                else if (buf[i] == 'C') saw_chld = true;
            }
            continue;
        }
        if (n < 0 && errno == EINTR) continue;
        break;
    }
    if (saw_chld) {
        reap_child(st);
    }
    if (saw_term) {
        begin_stop(st);
    }
}

/* -------------------------------------------------------------------------- */
/* Socket setup, FD cleanup, and PTY child spawn                              */
/* -------------------------------------------------------------------------- */

static bool mkdir_p_0700(const char *dir) {
    if (!dir || dir[0] == '\0' || (dir[0] == '.' && dir[1] == '\0')) return true;
    size_t len = strlen(dir);
    if (len >= PATH_MAX) {
        errno = ENAMETOOLONG;
        return false;
    }
    char buf[PATH_MAX];
    memcpy(buf, dir, len + 1);
    while (len > 1 && buf[len - 1] == '/') {
        buf[--len] = '\0';
    }
    for (char *p = buf + 1; *p != '\0'; p++) {
        if (*p == '/') {
            *p = '\0';
            if (mkdir(buf, 0700) != 0 && errno != EEXIST) {
                return false;
            }
            *p = '/';
        }
    }
    if (mkdir(buf, 0700) != 0 && errno != EEXIST) {
        return false;
    }
    return true;
}

static bool validate_and_prepare_sock_path(const char *sock_path, int ready_fd) {
    struct sockaddr_un addr;
    size_t len = strlen(sock_path);
    if (len == 0 || len >= sizeof(addr.sun_path)) {
        report_startup_error_stage(ready_fd, STAGE_SOCK_BIND, "unix socket path is empty or exceeds sun_path limit", ENAMETOOLONG);
        return false;
    }

    struct stat st;
    if (lstat(sock_path, &st) == 0) {
        if (!S_ISSOCK(st.st_mode)) {
            report_startup_error(ready_fd, "socket path exists and is not a unix socket", 0);
            return false;
        }
        /* Probe whether an active listener already serves sock_path. */
        int probe_fd = socket(AF_UNIX, SOCK_STREAM, 0);
        if (probe_fd >= 0) {
            (void)set_nonblock(probe_fd);
            memset(&addr, 0, sizeof(addr));
            addr.sun_family = AF_UNIX;
            memcpy(addr.sun_path, sock_path, len + 1);
            int rc = connect(probe_fd, (struct sockaddr *)&addr, (socklen_t)sizeof(addr));
            int err = errno;
            close(probe_fd);
            if (rc == 0 || (err != ECONNREFUSED && err != ENOENT)) {
                report_startup_error(ready_fd, "socket path is already served by a live process", EADDRINUSE);
                return false;
            }
        }
        if (unlink(sock_path) != 0 && errno != ENOENT) {
            report_startup_error(ready_fd, "failed to remove stale socket", errno);
            return false;
        }
    } else if (errno != ENOENT) {
        report_startup_error(ready_fd, "failed to stat socket path", errno);
        return false;
    }

    const char *slash = strrchr(sock_path, '/');
    if (slash && slash > sock_path) {
        size_t dlen = (size_t)(slash - sock_path);
        if (dlen >= PATH_MAX) {
            report_startup_error(ready_fd, "socket parent directory path too long", ENAMETOOLONG);
            return false;
        }
        char dir[PATH_MAX];
        memcpy(dir, sock_path, dlen);
        dir[dlen] = '\0';
        if (!mkdir_p_0700(dir)) {
            report_startup_error_stage(ready_fd, STAGE_SOCK_BIND, "failed to create socket parent directory", errno);
            return false;
        }
    }
    return true;
}

static int bind_unix_socket(const char *sock_path, dev_t *out_dev, ino_t *out_ino, int ready_fd) {
    struct sockaddr_un addr;
    size_t len = strlen(sock_path);
    if (len == 0 || len >= sizeof(addr.sun_path)) {
        report_startup_error(ready_fd, "unix socket path exceeds sun_path limit", 0);
        return -1;
    }

    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0) {
        report_startup_error(ready_fd, "socket(AF_UNIX) failed", errno);
        return -1;
    }
    if (set_cloexec(fd) != 0 || set_nonblock(fd) != 0) {
        report_startup_error(ready_fd, "fcntl on listen socket failed", errno);
        close(fd);
        return -1;
    }

    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    memcpy(addr.sun_path, sock_path, len + 1);

    mode_t old_umask = umask(0077);
    int bind_rc = bind(fd, (struct sockaddr *)&addr, (socklen_t)sizeof(addr));
    int bind_err = errno;
    int chmod_rc = (bind_rc == 0) ? chmod(sock_path, 0600) : -1;
    int chmod_err = errno;
    (void)umask(old_umask);

    if (bind_rc != 0) {
        report_startup_error_stage(ready_fd, STAGE_SOCK_BIND, "bind(AF_UNIX) failed", bind_err);
        close(fd);
        return -1;
    }
    if (chmod_rc != 0) {
        report_startup_error_stage(ready_fd, STAGE_SOCK_BIND, "chmod(0600) on socket failed", chmod_err);
        (void)unlink(sock_path);
        close(fd);
        return -1;
    }
    if (listen(fd, 8) != 0) {
        report_startup_error_stage(ready_fd, STAGE_SOCK_BIND, "listen(AF_UNIX) failed", errno);
        (void)unlink(sock_path);
        close(fd);
        return -1;
    }

    struct stat st;
    if (lstat(sock_path, &st) == 0) {
        *out_dev = st.st_dev;
        *out_ino = st.st_ino;
    } else {
        *out_dev = 0;
        *out_ino = 0;
    }
    return fd;
}

/* Whether the socket this holder bound is gone from its path (unlinked, its
 * directory removed, or another file there). An error that says nothing
 * about the file leaves it ours. */
static bool socket_lost(const HolderState *st) {
    if (!st->sock_bound || !st->sock_path) return false;
    struct stat cur;
    if (lstat(st->sock_path, &cur) != 0) {
        return errno == ENOENT || errno == ENOTDIR;
    }
    if (st->sock_dev == 0 && st->sock_ino == 0) return false;
    return cur.st_dev != st->sock_dev || cur.st_ino != st->sock_ino;
}

static void unlink_owned_socket(HolderState *st) {
    if (!st->sock_bound || !st->sock_path) return;
    struct stat cur;
    if (lstat(st->sock_path, &cur) == 0 &&
        cur.st_dev == st->sock_dev && cur.st_ino == st->sock_ino) {
        (void)unlink(st->sock_path);
    }
    st->sock_bound = false;
}

static void close_extra_fds(int keep_fd) {
#if defined(__linux__)
    const char *fd_dir = "/proc/self/fd";
#else
    const char *fd_dir = "/dev/fd";
#endif
    DIR *d = opendir(fd_dir);
    if (d) {
        int dfd = dirfd(d);
        struct dirent *ent;
        while ((ent = readdir(d)) != NULL) {
            if (ent->d_name[0] < '0' || ent->d_name[0] > '9') continue;
            char *end = NULL;
            long v = strtol(ent->d_name, &end, 10);
            if (!end || *end != '\0' || v <= 2 || v > INT_MAX) continue;
            int fd = (int)v;
            if (fd == dfd || fd == keep_fd) continue;
            close(fd);
        }
        closedir(d);
        return;
    }

    long max_fd = sysconf(_SC_OPEN_MAX);
    if (max_fd < 0 || max_fd > 4096) max_fd = 4096;
    for (int fd = 3; fd < (int)max_fd; fd++) {
        if (fd != keep_fd) close(fd);
    }
}

static bool spawn_pty_child(HolderState *st, const char *cwd, char **child_argv, int ready_fd) {
    struct winsize ws;
    memset(&ws, 0, sizeof(ws));
    ws.ws_col = st->cols;
    ws.ws_row = st->rows;

    int master_fd = -1;
    int slave_fd = -1;
    if (openpty(&master_fd, &slave_fd, NULL, NULL, &ws) != 0) {
        report_startup_error_stage(ready_fd, STAGE_OPENPTY, "openpty failed", errno);
        return false;
    }
    (void)set_cloexec(master_fd);
    (void)set_cloexec(slave_fd);
    (void)ioctl(master_fd, TIOCSWINSZ, &ws);

    int exec_pipe[2];
    if (pipe(exec_pipe) != 0) {
        report_startup_error(ready_fd, "pipe(exec_pipe) failed", errno);
        close(master_fd);
        close(slave_fd);
        return false;
    }
    (void)set_cloexec(exec_pipe[0]);
    (void)set_cloexec(exec_pipe[1]);

    pid_t pid = fork();
    if (pid < 0) {
        report_startup_error_stage(ready_fd, STAGE_FORK, "fork(child) failed", errno);
        close(master_fd);
        close(slave_fd);
        close(exec_pipe[0]);
        close(exec_pipe[1]);
        return false;
    }

    if (pid == 0) {
        /* Child process: restore signals, create session & controlling TTY, exec. */
        sigset_t empty;
        sigemptyset(&empty);
        (void)sigprocmask(SIG_SETMASK, &empty, NULL);
        const int reset_sigs[] = {
            SIGCHLD, SIGTERM, SIGINT, SIGQUIT, SIGPIPE,
            SIGHUP, SIGTSTP, SIGTTIN, SIGTTOU, SIGUSR1, SIGUSR2
        };
        for (size_t i = 0; i < sizeof(reset_sigs) / sizeof(reset_sigs[0]); i++) {
            (void)signal(reset_sigs[i], SIG_DFL);
        }

        if (setsid() < 0) {
            ExecError ee = { (uint16_t)STAGE_SETSID, (int32_t)errno };
            (void)write_all_fd(exec_pipe[1], &ee, sizeof(ee));
            _exit(126);
        }
        if (ioctl(slave_fd, TIOCSCTTY, 0) < 0) {
            ExecError ee = { (uint16_t)STAGE_TIOCSCTTY, (int32_t)errno };
            (void)write_all_fd(exec_pipe[1], &ee, sizeof(ee));
            _exit(126);
        }
        if (dup2(slave_fd, STDIN_FILENO) < 0 ||
            dup2(slave_fd, STDOUT_FILENO) < 0 ||
            dup2(slave_fd, STDERR_FILENO) < 0) {
            ExecError ee = { (uint16_t)STAGE_DUP2, (int32_t)errno };
            (void)write_all_fd(exec_pipe[1], &ee, sizeof(ee));
            _exit(126);
        }

        close_extra_fds(exec_pipe[1]);

        if (cwd && cwd[0] != '\0') {
            if (chdir(cwd) != 0) {
                ExecError ee = { (uint16_t)STAGE_CHDIR, (int32_t)errno };
                (void)write_all_fd(exec_pipe[1], &ee, sizeof(ee));
                _exit(126);
            }
        }

        execvp(child_argv[0], child_argv);
        ExecError ee = { (uint16_t)STAGE_EXECVP, (int32_t)errno };
        (void)write_all_fd(exec_pipe[1], &ee, sizeof(ee));
        _exit(127);
    }

    /* Parent */
    close(slave_fd);
    close(exec_pipe[1]);

    ExecError child_err = { 0, 0 };
    size_t got = 0;
    uint8_t *ep = (uint8_t *)&child_err;
    while (got < sizeof(child_err)) {
        ssize_t n = read(exec_pipe[0], ep + got, sizeof(child_err) - got);
        if (n < 0) {
            if (errno == EINTR) continue;
            break;
        }
        if (n == 0) break;
        got += (size_t)n;
    }
    close(exec_pipe[0]);

    if (got == sizeof(child_err)) {
        int wst = 0;
        while (waitpid(pid, &wst, 0) < 0 && errno == EINTR) {}
        close(master_fd);
        StartupStage stage = (StartupStage)child_err.stage;
        const char *msg = stage == STAGE_CHDIR ? "chdir failed"
                        : stage == STAGE_EXECVP ? "execvp failed"
                        : stage == STAGE_SETSID ? "setsid failed"
                        : stage == STAGE_TIOCSCTTY ? "ioctl(TIOCSCTTY) failed"
                        : stage == STAGE_DUP2 ? "dup2 failed"
                        : "failed to exec child command";
        report_startup_error_stage(ready_fd, stage, msg, (int)child_err.errnum);
        return false;
    }

    if (set_nonblock(master_fd) != 0) {
        report_startup_error_stage(ready_fd, STAGE_NONBLOCK, "fcntl(O_NONBLOCK) on PTY master failed", errno);
        (void)kill(-pid, SIGKILL);
        int wst = 0;
        while (waitpid(pid, &wst, 0) < 0 && errno == EINTR) {}
        close(master_fd);
        return false;
    }

    st->master_fd = master_fd;
    st->child_pid = pid;
    st->child_pgid = pid; /* Child called setsid() prior to exec_pipe EOF. */
    return true;
}

/* -------------------------------------------------------------------------- */
/* Event loop                                                                 */
/* -------------------------------------------------------------------------- */

static int compute_poll_timeout_ms(const HolderState *st, int64_t now) {
    int timeout = -1;

    if (st->stopping && !st->child_exited && st->stop_kill_deadline_ms > 0) {
        int64_t rem = st->stop_kill_deadline_ms - now;
        int t = rem <= 0 ? 1 : (rem > INT_MAX ? INT_MAX : (int)rem);
        if (timeout < 0 || t < timeout) timeout = t;
    }

    if (st->child_exited && !st->stopping) {
        int64_t rem = st->exit_grace_deadline_ms - now;
        int t = rem <= 0 ? 0 : (rem > INT_MAX ? INT_MAX : (int)rem);
        if (timeout < 0 || t < timeout) timeout = t;
    }

    if (st->master_fd < 0 && !st->child_exited) {
        /* SIGCHLD arrives via sig_read_fd as soon as the child exits;
         * poll at a quiet 2000 ms safety fallback instead of busy-polling. */
        if (timeout < 0 || 2000 < timeout) timeout = 2000;
    }

    if (st->client.fd < 0 && !st->stopping && !st->child_exited) {
        int64_t rem = st->next_sock_check_ms - now;
        int t = rem <= 0 ? 0 : (rem > INT_MAX ? INT_MAX : (int)rem);
        if (timeout < 0 || t < timeout) timeout = t;
    }

    const ClientState *c = &st->client;
    if (c->fd >= 0 && (bq_pending(&c->out) > 0 || c->flow == REPLAY)) {
        int64_t deadline = c->last_write_ms + CLIENT_STALL_TIMEOUT_MS;
        int64_t rem = deadline - now;
        int t = rem <= 0 ? 1 : (rem > INT_MAX ? INT_MAX : (int)rem);
        if (timeout < 0 || t < timeout) timeout = t;
    }

    return timeout;
}

static void run_event_loop(HolderState *st) {
    while (!st->done) {
        struct pollfd pfds[4];
        nfds_t nfds = 0;
        int idx_sig = -1;
        int idx_listen = -1;
        int idx_master = -1;
        int idx_client = -1;

        idx_sig = (int)nfds;
        pfds[nfds].fd = st->sig_read_fd;
        pfds[nfds].events = POLLIN;
        pfds[nfds].revents = 0;
        nfds++;

        if (st->listen_fd >= 0) {
            idx_listen = (int)nfds;
            pfds[nfds].fd = st->listen_fd;
            pfds[nfds].events = POLLIN;
            pfds[nfds].revents = 0;
            nfds++;
        }

        if (st->master_fd >= 0) {
            idx_master = (int)nfds;
            pfds[nfds].fd = st->master_fd;
            pfds[nfds].events = POLLIN | (bq_pending(&st->pty_in) > 0 ? POLLOUT : 0);
            pfds[nfds].revents = 0;
            nfds++;
        }

        if (st->client.fd >= 0) {
            idx_client = (int)nfds;
            pfds[nfds].fd = st->client.fd;
            short ev = POLLIN;
            if (bq_pending(&st->client.out) > 0 || st->client.flow == REPLAY) {
                ev |= POLLOUT;
            }
            pfds[nfds].events = ev;
            pfds[nfds].revents = 0;
            nfds++;
        }

        int64_t now = now_ms();
        int timeout = compute_poll_timeout_ms(st, now);

        int rc = poll(pfds, nfds, timeout);
        if (rc < 0) {
            if (errno == EINTR) continue;
            break;
        }

        if (idx_sig >= 0 && (pfds[idx_sig].revents & POLLIN)) {
            handle_sig_pipe(st);
            if (st->done) break;
        }

        if (idx_master >= 0 && st->master_fd >= 0) {
            short rev = pfds[idx_master].revents;
            if (rev & (POLLIN | POLLHUP | POLLERR)) {
                if (drain_pty_master(st, 16)) {
                    reap_child(st);
                }
            }
            if (st->master_fd >= 0 && (rev & POLLOUT)) {
                flush_pty_in(st);
            }
            if (st->done) break;
        }

        if (idx_client >= 0 && st->client.fd >= 0) {
            short rev = pfds[idx_client].revents;
            if (rev & POLLOUT) {
                client_flush(st);
                if (st->client.fd >= 0 && st->client.flow == REPLAY) {
                    client_pump_replay(st);
                }
            }
            if (st->client.fd >= 0 && (rev & (POLLIN | POLLHUP | POLLERR))) {
                handle_client_read(st);
            }
            if (st->done) break;
        }

        if (idx_listen >= 0 && (pfds[idx_listen].revents & POLLIN)) {
            accept_clients(st);
            if (st->done) break;
        }

        /* Timer & safety-net checks */
        now = now_ms();

        if (st->master_fd < 0 && !st->child_exited) {
            reap_child(st);
            if (st->done) break;
        }

        if (st->client.fd >= 0 && (bq_pending(&st->client.out) > 0 || st->client.flow == REPLAY)) {
            if (now - st->client.last_write_ms >= CLIENT_STALL_TIMEOUT_MS) {
                /* Stalled client making zero write progress: disconnect cleanly. */
                client_close(&st->client);
            }
        }

        if (st->stopping && !st->child_exited && st->stop_kill_deadline_ms > 0 && now >= st->stop_kill_deadline_ms) {
            if (!st->sigkill_sent) {
                deliver_signal(st, SIGKILL);
                st->sigkill_sent = true;
                st->stop_kill_deadline_ms = now + STOP_SIGKILL_WAIT_MS;
            } else {
                st->done = true;
            }
        }

        if (st->child_exited && !st->stopping && now >= st->exit_grace_deadline_ms) {
            st->done = true;
        }

        /* Nobody attached and the socket gone: no node can reach this
         * terminal again, so its program is ended as STOP ends it. */
        if (st->client.fd >= 0) {
            /* Looked at as soon as this client is gone. */
            st->next_sock_check_ms = 0;
        }
        if (st->client.fd < 0 && !st->stopping && !st->child_exited && now >= st->next_sock_check_ms) {
            st->next_sock_check_ms = now + SOCK_CHECK_INTERVAL_MS;
            if (socket_lost(st)) {
                begin_stop(st);
            }
        }
    }
}

/* -------------------------------------------------------------------------- */
/* CLI parsing and entrypoint                                                 */
/* -------------------------------------------------------------------------- */

typedef struct {
    const char *sock_path;
    const char *cwd;
    uint16_t cols;
    uint16_t rows;
    size_t ring_bytes;
    uint32_t exit_grace_ms;
    bool terminal;
    bool detach;
    /* argv's index of the --detach option (0 when absent): the one argument
     * spawn_disclaimed leaves out, never an option's value that reads the
     * same. */
    int detach_arg;
    /* Internal: the detached holder's readiness pipe, when a launcher
     * started it as a process of its own (macOS, spawn_disclaimed). */
    int ready_fd;
    char **child_argv;
} Options;

static bool parse_u64(const char *s, uint64_t *out) {
    if (!s || s[0] == '\0' || s[0] == '-' || s[0] == '+') return false;
    errno = 0;
    char *end = NULL;
    unsigned long long v = strtoull(s, &end, 10);
    if (errno != 0 || !end || *end != '\0') return false;
    *out = (uint64_t)v;
    return true;
}

static void print_usage(FILE *f) {
    fprintf(
        f,
        "Usage: pty-holder --sock <path> [--cols <N>] [--rows <N>] [--cwd <dir>]\n"
        "                  [--terminal] [--ring-bytes <N>] [--exit-grace-ms <N>] [--detach] -- <argv...>\n"
    );
}

static int parse_args(int argc, char **argv, Options *opts) {
    memset(opts, 0, sizeof(*opts));
    opts->ready_fd = -1;
    opts->cols = (uint16_t)PTY_HOLDER_DEFAULT_COLS;
    opts->rows = (uint16_t)PTY_HOLDER_DEFAULT_ROWS;
    opts->ring_bytes = PTY_HOLDER_DEFAULT_RING_BYTES;
    opts->exit_grace_ms = PTY_HOLDER_DEFAULT_EXIT_GRACE;

    int i = 1;
    while (i < argc) {
        const char *arg = argv[i];
        if (strcmp(arg, "--") == 0) {
            i++;
            break;
        }
        if (strcmp(arg, "--help") == 0 || strcmp(arg, "-h") == 0) {
            print_usage(stdout);
            return 1;
        }
        if (strcmp(arg, "--version") == 0) {
            printf("pty-holder %u\n", (unsigned)PTY_HOLDER_PROTO_VERSION);
            return 1;
        }
        if (strcmp(arg, "--terminal") == 0) {
            opts->terminal = true;
            i++;
            continue;
        }
        if (strcmp(arg, "--detach") == 0) {
            if (opts->detach) {
                fprintf(stderr, "pty-holder: --detach given twice\n");
                return -1;
            }
            opts->detach = true;
            opts->detach_arg = i;
            i++;
            continue;
        }
        if (strcmp(arg, "--ready-fd") == 0) {
            uint64_t v = 0;
            if (i + 1 >= argc || !parse_u64(argv[i + 1], &v) || v < 3u || v > 1024u) {
                fprintf(stderr, "pty-holder: --ready-fd is internal\n");
                return -1;
            }
            opts->ready_fd = (int)v;
            i += 2;
            continue;
        }
        if (strcmp(arg, "--sock") == 0) {
            if (i + 1 >= argc) {
                fprintf(stderr, "pty-holder: --sock requires an argument\n");
                return -1;
            }
            opts->sock_path = argv[i + 1];
            i += 2;
            continue;
        }
        if (strcmp(arg, "--cwd") == 0) {
            if (i + 1 >= argc) {
                fprintf(stderr, "pty-holder: --cwd requires an argument\n");
                return -1;
            }
            opts->cwd = argv[i + 1];
            i += 2;
            continue;
        }
        if (strcmp(arg, "--cols") == 0) {
            uint64_t v = 0;
            if (i + 1 >= argc || !parse_u64(argv[i + 1], &v) || v < 1u || v > 65535u) {
                fprintf(stderr, "pty-holder: --cols must be an integer in 1..65535\n");
                return -1;
            }
            opts->cols = (uint16_t)v;
            i += 2;
            continue;
        }
        if (strcmp(arg, "--rows") == 0) {
            uint64_t v = 0;
            if (i + 1 >= argc || !parse_u64(argv[i + 1], &v) || v < 1u || v > 65535u) {
                fprintf(stderr, "pty-holder: --rows must be an integer in 1..65535\n");
                return -1;
            }
            opts->rows = (uint16_t)v;
            i += 2;
            continue;
        }
        if (strcmp(arg, "--ring-bytes") == 0) {
            uint64_t v = 0;
            if (i + 1 >= argc || !parse_u64(argv[i + 1], &v)) {
                fprintf(stderr, "pty-holder: --ring-bytes must be a non-negative integer\n");
                return -1;
            }
            if (v < PTY_HOLDER_MIN_RING_BYTES) v = PTY_HOLDER_MIN_RING_BYTES;
            if (v > PTY_HOLDER_MAX_RING_BYTES) v = PTY_HOLDER_MAX_RING_BYTES;
            opts->ring_bytes = (size_t)v;
            i += 2;
            continue;
        }
        if (strcmp(arg, "--exit-grace-ms") == 0) {
            uint64_t v = 0;
            if (i + 1 >= argc || !parse_u64(argv[i + 1], &v)) {
                fprintf(stderr, "pty-holder: --exit-grace-ms must be a non-negative integer\n");
                return -1;
            }
            if (v > PTY_HOLDER_MAX_EXIT_GRACE) v = PTY_HOLDER_MAX_EXIT_GRACE;
            opts->exit_grace_ms = (uint32_t)v;
            i += 2;
            continue;
        }
        fprintf(stderr, "pty-holder: unknown option: %s\n", arg);
        print_usage(stderr);
        return -1;
    }

    if (opts->detach && opts->ready_fd >= 0) {
        fprintf(stderr, "pty-holder: --ready-fd is internal\n");
        return -1;
    }
    if (!opts->sock_path || opts->sock_path[0] == '\0') {
        fprintf(stderr, "pty-holder: --sock is required\n");
        print_usage(stderr);
        return -1;
    }
    if (i >= argc || argv[i][0] == '\0') {
        fprintf(stderr, "pty-holder: missing child command after --\n");
        print_usage(stderr);
        return -1;
    }
    if (opts->terminal && !valid_grid(opts->cols, opts->rows)) {
        fprintf(stderr, "pty-holder: terminal grid too large\n");
        return -1;
    }
    opts->child_argv = &argv[i];
    return 0;
}

static int run_holder(const Options *opts, int ready_fd) {
    HolderState st;
    memset(&st, 0, sizeof(st));
    st.sock_path = opts->sock_path;
    st.exit_res_fd = -1;
    st.listen_fd = -1;
    st.master_fd = -1;
    st.sig_read_fd = -1;
    st.sig_write_fd = -1;
    st.cols = opts->cols;
    st.rows = opts->rows;
    st.exit_grace_ms = opts->exit_grace_ms;
    client_init(&st.client);

    if (!validate_and_prepare_sock_path(opts->sock_path, ready_fd)) {
        return 1;
    }
    if (!ring_init(&st.ring, opts->ring_bytes)) {
        report_startup_error(ready_fd, "failed to allocate ring buffer", errno);
        return 1;
    }

    /* Set up self-pipe and signal handlers before forking the PTY child. */
    int sp[2];
    if (pipe(sp) != 0) {
        report_startup_error(ready_fd, "pipe(sig_pipe) failed", errno);
        ring_free(&st.ring);
        return 1;
    }
    if (set_cloexec(sp[0]) != 0 || set_cloexec(sp[1]) != 0 ||
        set_nonblock(sp[0]) != 0 || set_nonblock(sp[1]) != 0) {
        report_startup_error(ready_fd, "fcntl on sig_pipe failed", errno);
        close(sp[0]);
        close(sp[1]);
        ring_free(&st.ring);
        return 1;
    }
    st.sig_read_fd = sp[0];
    st.sig_write_fd = sp[1];
    g_sig_write_fd = sp[1];

    (void)signal(SIGPIPE, SIG_IGN);
    (void)signal(SIGHUP, SIG_IGN);

    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = on_signal;
    sigemptyset(&sa.sa_mask);
    sa.sa_flags = SA_RESTART | SA_NOCLDSTOP;
    if (sigaction(SIGCHLD, &sa, NULL) != 0) {
        report_startup_error(ready_fd, "sigaction(SIGCHLD) failed", errno);
        goto fail;
    }
    sa.sa_flags = SA_RESTART;
    if (sigaction(SIGTERM, &sa, NULL) != 0 || sigaction(SIGINT, &sa, NULL) != 0) {
        report_startup_error(ready_fd, "sigaction(SIGTERM/SIGINT) failed", errno);
        goto fail;
    }

    if (opts->terminal && !vt_init(&st)) {
        report_startup_error(ready_fd, "failed to initialize terminal", ENOMEM);
        goto fail;
    }
    if (!spawn_pty_child(&st, opts->cwd, opts->child_argv, ready_fd)) {
        goto fail;
    }

    st.listen_fd = bind_unix_socket(opts->sock_path, &st.sock_dev, &st.sock_ino, ready_fd);
    if (st.listen_fd < 0) {
        if (st.child_pgid > 0) (void)kill(-st.child_pgid, SIGKILL);
        int wst = 0;
        while (waitpid(st.child_pid, &wst, 0) < 0 && errno == EINTR) {}
        goto fail;
    }
    st.sock_bound = true;

    if (!reserve_exit_record(&st, ready_fd)) {
        if (st.child_pgid > 0) (void)kill(-st.child_pgid, SIGKILL);
        int wst = 0;
        while (waitpid(st.child_pid, &wst, 0) < 0 && errno == EINTR) {}
        goto fail;
    }

    /* Signal readiness to the --detach parent and redirect stdio to /dev/null. */
    if (ready_fd >= 0) {
        char escaped_sock[512];
        char ready_json[1024];
        json_escape_str(escaped_sock, sizeof(escaped_sock), opts->sock_path);
        int n = snprintf(
            ready_json, sizeof(ready_json),
            "{\"ok\":true,\"holder_pid\":%ld,\"pid\":%ld,\"pgid\":%ld,"
            "\"cols\":%u,\"rows\":%u,\"sock\":\"%s\"}\n",
            (long)getpid(),
            (long)st.child_pid,
            (long)st.child_pgid,
            (unsigned)st.cols,
            (unsigned)st.rows,
            escaped_sock
        );
        bool told = false;
        if (n > 0) {
            size_t len = (size_t)n < sizeof(ready_json) ? (size_t)n : sizeof(ready_json) - 1;
            told = write_all_fd(ready_fd, ready_json, len);
        }
        close(ready_fd);
        ready_fd = -1;
        if (!told) {
            /* The launcher is gone (its starter gave up and killed it):
             * nobody learns of this holder, so it does not stay. */
            if (st.child_pgid > 0) (void)kill(-st.child_pgid, SIGKILL);
            int wst = 0;
            while (waitpid(st.child_pid, &wst, 0) < 0 && errno == EINTR) {}
            goto fail;
        }

        int devnull = open("/dev/null", O_RDWR);
        if (devnull >= 0) {
            (void)dup2(devnull, STDIN_FILENO);
            (void)dup2(devnull, STDOUT_FILENO);
            (void)dup2(devnull, STDERR_FILENO);
            if (devnull > 2) close(devnull);
        }
    }

    /* Check if the child exited immediately before entering poll(). */
    reap_child(&st);
    run_event_loop(&st);

    /* Final cleanup */
    client_close(&st.client);
    if (st.listen_fd >= 0) close(st.listen_fd);
    if (st.master_fd >= 0) close(st.master_fd);
    cleanup_exit_reservation(&st, !socket_lost(&st));
    unlink_owned_socket(&st);
    g_sig_write_fd = -1;
    if (st.sig_read_fd >= 0) close(st.sig_read_fd);
    if (st.sig_write_fd >= 0) close(st.sig_write_fd);
    bq_free(&st.pty_in);
    if (st.vt) ghostty_terminal_free(st.vt);
    ring_free(&st.ring);
    return 0;

fail:
    if (ready_fd >= 0) close(ready_fd);
    client_close(&st.client);
    if (st.listen_fd >= 0) close(st.listen_fd);
    if (st.master_fd >= 0) close(st.master_fd);
    cleanup_exit_reservation(&st, true);
    unlink_owned_socket(&st);
    g_sig_write_fd = -1;
    if (st.sig_read_fd >= 0) close(st.sig_read_fd);
    if (st.sig_write_fd >= 0) close(st.sig_write_fd);
    bq_free(&st.pty_in);
    if (st.vt) ghostty_terminal_free(st.vt);
    ring_free(&st.ring);
    return 1;
}

#if defined(__APPLE__)
/* The fd the readiness pipe has in a holder spawn_disclaimed starts. */
#  define SPAWNED_READY_FD 3

/* Starts this executable again as the detached holder, with argv but
 * --ready-fd instead of the --detach option at argv[detach_arg],
 * disclaiming responsibility: macOS then
 * makes the holder its own responsible process, so the privacy grants a
 * terminal's programs get are those of this executable's fixed path (the
 * user grants Full Disk Access to it once), not of whatever started the
 * node. -1 when that cannot be done (an older macOS): the caller forks. */
static pid_t spawn_disclaimed(int argc, char **argv, int detach_arg, int ready_wfd) {
    typedef int (*disclaim_fn)(posix_spawnattr_t *, int);
    disclaim_fn disclaim = (disclaim_fn)dlsym(RTLD_DEFAULT, "responsibility_spawnattrs_setdisclaim");
    if (!disclaim) return -1;
    char exe[PATH_MAX];
    uint32_t size = sizeof(exe);
    if (_NSGetExecutablePath(exe, &size) != 0) return -1;

    char **args = calloc((size_t)argc + 3, sizeof(char *));
    if (!args) return -1;
    char fdarg[16];
    snprintf(fdarg, sizeof(fdarg), "%d", SPAWNED_READY_FD);
    int n = 0;
    args[n++] = exe;
    args[n++] = "--ready-fd";
    args[n++] = fdarg;
    for (int i = 1; i < argc; i++) {
        if (i == detach_arg) continue;
        args[n++] = argv[i];
    }
    args[n] = NULL;

    pid_t pid = -1;
    posix_spawnattr_t attr;
    posix_spawn_file_actions_t fa;
    bool attr_ok = posix_spawnattr_init(&attr) == 0;
    bool fa_ok = posix_spawn_file_actions_init(&fa) == 0;
    if (attr_ok && fa_ok && disclaim(&attr, 1) == 0 && posix_spawn_file_actions_adddup2(&fa, ready_wfd, SPAWNED_READY_FD) == 0) {
        if (posix_spawn(&pid, exe, &fa, &attr, args, environ) != 0) pid = -1;
    }
    if (fa_ok) posix_spawn_file_actions_destroy(&fa);
    if (attr_ok) posix_spawnattr_destroy(&attr);
    free(args);
    return pid;
}
#endif

int main(int argc, char **argv) {
    Options opts;
    int prc = parse_args(argc, argv, &opts);
    if (prc > 0) return 0;
    if (prc < 0) return 2;

    if (opts.ready_fd >= 0) {
        /* Started by a launcher (spawn_disclaimed): detach as the forked
         * holder below does. */
        (void)set_cloexec(opts.ready_fd);
        if (setsid() < 0) {
            report_startup_error(opts.ready_fd, "setsid(--detach) failed", errno);
            close(opts.ready_fd);
            return 1;
        }
        return run_holder(&opts, opts.ready_fd);
    }

    if (!opts.detach) {
        return run_holder(&opts, -1);
    }

    int ready_pipe[2];
    if (pipe(ready_pipe) != 0) {
        fprintf(stderr, "pty-holder: pipe(ready) failed: %s\n", strerror(errno));
        return 1;
    }
    (void)set_cloexec(ready_pipe[0]);
    (void)set_cloexec(ready_pipe[1]);

    pid_t pid = -1;
#if defined(__APPLE__)
    {
        /* Above any fd spawn_disclaimed moves it to. */
        int w = fcntl(ready_pipe[1], F_DUPFD_CLOEXEC, 10);
        if (w >= 0) {
            pid = spawn_disclaimed(argc, argv, opts.detach_arg, w);
            close(w);
        }
        if (pid > 0) {
            close(ready_pipe[1]);
            ready_pipe[1] = -1;
        }
    }
    if (pid < 0)
#endif
    pid = fork();
    if (pid < 0) {
        fprintf(stderr, "pty-holder: fork(--detach) failed: %s\n", strerror(errno));
        close(ready_pipe[0]);
        close(ready_pipe[1]);
        return 1;
    }

    if (pid == 0) {
        close(ready_pipe[0]);
        if (setsid() < 0) {
            report_startup_error(ready_pipe[1], "setsid(--detach) failed", errno);
            close(ready_pipe[1]);
            _exit(1);
        }
        int rc = run_holder(&opts, ready_pipe[1]);
        _exit(rc);
    }

    /* Launcher parent: wait for readiness JSON line from the detached holder. */
    if (ready_pipe[1] >= 0) close(ready_pipe[1]);
    char buf[1024];
    size_t used = 0;
    while (used < sizeof(buf) - 1) {
        ssize_t n = read(ready_pipe[0], buf + used, sizeof(buf) - 1 - used);
        if (n < 0) {
            if (errno == EINTR) continue;
            break;
        }
        if (n == 0) break;
        used += (size_t)n;
    }
    close(ready_pipe[0]);
    buf[used] = '\0';

    if (used > 0 && strncmp(buf, "{\"ok\":true", 10) == 0) {
        (void)write_all_fd(STDOUT_FILENO, buf, used);
        return 0;
    }

    /* Holder failed before becoming ready: reap it so we leave no zombie. */
    int wst = 0;
    while (waitpid(pid, &wst, 0) < 0 && errno == EINTR) {}
    if (used > 0 && strncmp(buf, "{\"ok\":false", 11) == 0) {
        (void)write_all_fd(STDOUT_FILENO, buf, used);
        if (buf[used - 1] != '\n') (void)write_all_fd(STDOUT_FILENO, "\n", 1);
    } else if (used > 0) {
        fprintf(stderr, "pty-holder: startup failed: %s", buf);
        if (buf[used - 1] != '\n') fputc('\n', stderr);
    } else {
        fprintf(stderr, "pty-holder: detached holder exited before signaling readiness\n");
    }
    return 1;
}

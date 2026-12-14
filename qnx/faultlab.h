/* faultlab.h - shared by the FaultLab processes: sensor --MsgSend--> controller --MsgSend--> actuator.
 * Each server publishes "pid chid" in a file under /tmp so clients can ConnectAttach(). */
#pragma once
#include <errno.h>
#include <fcntl.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/neutrino.h>
#include <sys/netmgr.h>
#include <time.h>
#include <unistd.h>

#define ACTUATOR_CH   "/tmp/actuator.ch"
#define CONTROLLER_CH "/tmp/controller.ch"
#define TELEMETRY_LOG "/tmp/faultlab_telemetry.jsonl"
#define EVENTS_LOG    "/tmp/faultlab_events.jsonl"

struct frame { uint32_t seq; int32_t value; uint64_t t_ns; };      /* sensor -> controller -> actuator */
/* Pulse to the controller: switch to a new channel with these ChannelCreate() flags (the value),
 * e.g. _NTO_CHF_UNBLOCK (like every resource manager) or _NTO_CHF_FIXED_PRIORITY (no inheritance). */
#define CTRL_CHFLAGS  (_PULSE_CODE_MINAVAIL + 2)
struct reply { uint32_t seq; uint32_t ctrl_us; int32_t status; };  /* controller -> sensor */

/* CLOCK_MONOTONIC (never jumps) for durations, CLOCK_REALTIME for log timestamps. */
static inline uint64_t clock_ns(clockid_t clk)
{
    struct timespec ts;
    clock_gettime(clk, &ts);
    return (uint64_t)ts.tv_sec * 1000000000ull + (uint64_t)ts.tv_nsec;
}
#define now_ns() clock_ns(CLOCK_MONOTONIC)

/* printf in ONE write(), so lines never get chopped up (QNX's dprintf() writes piecewise). */
static inline void say(int fd, const char *fmt, ...)
{
    char buf[1024];
    va_list ap;
    va_start(ap, fmt);
    int n = vsnprintf(buf, sizeof buf, fmt, ap);
    va_end(ap);
    if (n > 0) write(fd, buf, n < (int)sizeof buf ? (size_t)n : sizeof buf - 1);
}

/* Publish "pid chid" atomically: write a temp file, then rename it into place. */
static inline void publish_channel(const char *path, int chid)
{
    char tmp[64];
    snprintf(tmp, sizeof tmp, "%s.tmp", path);
    FILE *f = fopen(tmp, "w");
    if (f) { fprintf(f, "%d %d\n", getpid(), chid); fclose(f); rename(tmp, path); }
}

static inline int read_channel(const char *path, int *pid, int *chid)
{
    FILE *f = fopen(path, "r");
    int ok = f && fscanf(f, "%d %d", pid, chid) == 2;
    if (f) fclose(f);
    return ok ? 0 : -1;
}

static inline int connect_channel(const char *path)   /* a connection id, or -1: server not up (yet) */
{
    int pid, chid;
    if (read_channel(path, &pid, &chid) != 0) return -1;
    return ConnectAttach(ND_LOCAL_NODE, pid, chid, _NTO_SIDE_CHANNEL, 0);
}

/* Append {"ts_ms":<wall clock>,<body>} to a log as one line (fmt: a string literal). */
#define log_json(path, fmt, ...) do { int fd_ = open(path, O_WRONLY | O_APPEND | O_CREAT, 0644); \
    say(fd_, "{\"ts_ms\":%llu," fmt "}\n", (unsigned long long)(clock_ns(CLOCK_REALTIME) / 1000000), \
        ##__VA_ARGS__); \
    close(fd_); } while (0)

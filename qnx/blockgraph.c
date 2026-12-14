/* blockgraph.c - FaultLab's live Blocking Graph (GET_GRAPH, GET_GRAPH_HISTORY) and its detectors.
 *
 * A SCHED_FIFO sampler thread, above everything the chaos tests start, reads every thread of every
 * process from /proc each period. devctl(DCMD_PROC_TIDSTATUS) fills a debug_thread_t (sys/debug.h):
 * state, effective and base priority, policy, how long the kernel has had it blocked
 * (nsec_since_block) and, for a SEND- or REPLY-blocked thread, the pid and chid it is blocked on
 * (blocked.connect). Together that is the kernel's own wait-for graph, for the whole system.
 *
 * Each snapshot goes into a 30 s ring, a flight recorder that keeps the evidence even while a CPU
 * hog starves the TCP thread, and through five detectors that log {"event":"detector","rule":..}:
 *   HOSTAGE             REPLY-blocked >= 20 ms on a server that can't make progress: none of its
 *                       threads receives, runs or is ready, nor does any server it waits on (a
 *                       frozen server, or one stuck behind one). The client's own timeout can't
 *                       free it if the channel has _NTO_CHF_UNBLOCK, as every resource manager's does
 *   PRIORITY_INVERSION  REPLY-blocked on a server whose thread is READY below the client's priority,
 *                       for 3 samples in a row (inheritance is off, something in between runs)
 *   DEADLOCK            a cycle of processes in which every thread is SEND/REPLY-blocked, 2 samples
 *   LONG_BLOCK          SEND- or REPLY-blocked >= 1 s on a server that isn't receiving
 *   STARVATION          a thread raised above the default prio 10 kept waiting for 3 samples: READY
 *                       while threads above it run, or SEND-blocked in a server's queue behind
 *                       higher-priority senders. One episode per process running or queued ahead of
 *                       it (the "server" fields name that process); a single sample without the
 *                       condition doesn't end it (a periodic thread sleeps between attempts)
 * While some client is REPLY-blocked on a server that isn't receiving (a possible hostage or
 * inversion), the sampler runs every 50 ms instead of every period, so short episodes are caught. */
#include <devctl.h>
#include <dirent.h>
#include <pthread.h>
#include <stdlib.h>
#include <sys/procfs.h>
#include <sys/socket.h>
#include <sys/states.h>
#include "blockgraph.h"
#include "faultlab.h"

#define MAX_THR     768        /* threads in one snapshot */
#define MAX_PROC    160
#define HIST        150        /* snapshots kept: 30 s at 200 ms */
#define HIST_THR    96         /* kept per history snapshot: SEND/REPLY, READY/RUNNING, STOPPED threads */
#define HOSTAGE_MS  20         /* (the kernel restarts its count when the unblock is requested) */
#define FAST_MS     50         /* sampling period while a suspicious edge exists */
#define LONG_MS     1000
#define INV_SAMPLES 3
#define STARVE_PRIO 10         /* STARVATION watches threads above the default priority */

enum { HOSTAGE, INVERSION, DEADLOCK, LONG_BLOCK, STARVATION, READY_STREAK };   /* (the last is never logged) */
static const char *rule_name[] = { "HOSTAGE", "PRIORITY_INVERSION", "DEADLOCK", "LONG_BLOCK", "STARVATION", "" };
static const char *state_name[] = { "DEAD", "RUNNING", "READY", "STOPPED", "SEND", "RECEIVE", "REPLY",
    "MQ_SEND", "MQ_RECEIVE", "WAITPAGE", "SIGSUSPEND", "SIGWAITINFO", "NANOSLEEP", "MUTEX", "CONDVAR",
    "JOIN", "INTR", "SEM", "WAITCTX", "RWLOCK_RD", "RWLOCK_WR", "BARRIER", "PIPE", "?", "CREATE",
    "DESTROY", "MUON_MUTEX", "TRACEBUF", "INTR_ATTACH", "TIMER_DELEGATE", "SEND_NOTIFY" };
static const char *policy_name[] = { "?", "FIFO", "RR", "OTHER", "SPORADIC" };
#define STATE(s)  state_name[(s) < sizeof state_name / sizeof *state_name ? (s) : 23]
#define POLICY(p) policy_name[(p) < 5 ? (p) : 0]

struct thr  { pid_t pid, on; int tid, chid; uint8_t state, prio, rprio, policy; uint32_t ms; };
struct proc { pid_t pid; char name[32]; };
struct snap { uint64_t t_ms; int nthr, nproc; struct thr t[MAX_THR]; struct proc p[MAX_PROC]; };
struct hist { uint64_t t_ms; int n; struct thr t[HIST_THR]; };
struct ep   { int used, fired, hit, miss, rule, seen, tid; pid_t pid, server; uint32_t ms; uint64_t since, first_ms; };

static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;   /* QNX mutexes inherit priority */
static struct snap snaps[2], probe, *cur = &snaps[0];      /* probe: bg_held_by()'s own scan */
static struct hist hist[HIST];
static unsigned hist_n, period_ms, prio;
static int suspect;                                        /* set by detect(): sample faster */
static uint64_t scans, scan_ns, scan_max_ns, cpu_ns, t_start;
static struct ep eps[64];
static struct proc names[256];                             /* pid -> executable name, newest wins */
static unsigned names_n;
static pid_t self;
static int sampler_tid;                                    /* the sampler: not part of what it observes */

static int exe_name(pid_t pid, char *name, size_t len)     /* basename of /proc/<pid>/exefile */
{
    char path[32], exe[256];
    snprintf(path, sizeof path, "/proc/%d/exefile", pid);
    int f = open(path, O_RDONLY);
    ssize_t n = f == -1 ? -1 : read(f, exe, sizeof exe - 1);
    if (f != -1) close(f);
    if (n <= 0) return -1;
    exe[n] = '\0';
    snprintf(name, len, "%s", strrchr(exe, '/') ? strrchr(exe, '/') + 1 : exe);
    return 0;
}

static const char *name_of(pid_t pid)                      /* from the cache; call with lock held */
{
    for (unsigned i = 0; i < names_n && i < 256; i++) if (names[i].pid == pid) return names[i].name;
    return "?";
}

/* The sampler keeps each /proc/<pid>/ctl open between scans: half the messages to procnto. */
static struct { pid_t pid; int fd, seen; } fds[MAX_PROC];

static int ctl_open(pid_t pid, int cached)
{
    char path[32];
    snprintf(path, sizeof path, "/proc/%d/ctl", pid);
    if (!cached) return open(path, O_RDONLY);
    int free_i = -1;
    for (int i = 0; i < MAX_PROC; i++) {
        if (fds[i].fd > 0 && fds[i].pid == pid) return fds[i].seen = 1, fds[i].fd;
        if (fds[i].fd <= 0 && free_i < 0) free_i = i;
    }
    int f = free_i < 0 ? -1 : open(path, O_RDONLY);
    if (f != -1) fds[free_i].pid = pid, fds[free_i].fd = f, fds[free_i].seen = 1;
    return f;
}

/* One pass over /proc: every thread of every process. cached: the sampler's pass (keeps fds open). */
static void scan(struct snap *s, int cached)
{
    s->nthr = s->nproc = 0;
    s->t_ms = clock_ns(CLOCK_REALTIME) / 1000000;
    DIR *d = opendir("/proc");
    for (struct dirent *e; d && (e = readdir(d)) != NULL && s->nproc < MAX_PROC;) {
        pid_t pid = atoi(e->d_name);
        int f = pid > 0 ? ctl_open(pid, cached) : -1;
        if (f == -1) continue;
        struct proc *p = &s->p[s->nproc++];
        p->pid = pid;
        pthread_mutex_lock(&lock);
        snprintf(p->name, sizeof p->name, "%s", name_of(pid));
        pthread_mutex_unlock(&lock);
        if (!strcmp(p->name, "?") && exe_name(pid, p->name, sizeof p->name) == 0) {   /* a new process */
            pthread_mutex_lock(&lock);
            names[names_n++ % 256] = *p;
            pthread_mutex_unlock(&lock);
        }
        procfs_status st = { .tid = 1 };                   /* the first thread with tid >= this one */
        for (; s->nthr < MAX_THR && devctl(f, DCMD_PROC_TIDSTATUS, &st, sizeof st, NULL) == EOK; st.tid++) {
            struct thr *t = &s->t[s->nthr++];
            *t = (struct thr){ .pid = pid, .tid = st.tid, .chid = -1, .state = st.state, .prio = st.priority,
                               .rprio = st.real_priority, .policy = st.policy,
                               .ms = (uint32_t)(st.nsec_since_block / 1000000) };
            if (st.state == STATE_SEND || st.state == STATE_REPLY)
                t->on = st.blocked.connect.pid, t->chid = st.blocked.connect.chid;
            else if (st.state == STATE_RECEIVE) t->chid = st.blocked.channel.chid;
        }
        if (!cached) close(f);
    }
    if (d) closedir(d);
    for (int i = 0; cached && i < MAX_PROC; i++) {        /* processes that are gone */
        if (fds[i].fd > 0 && !fds[i].seen) close(fds[i].fd), fds[i].fd = 0;
        fds[i].seen = 0;
    }
}

/* What the server a client waits on is doing: receiving on that channel? lowest READY priority? */
struct view { int receiving, low_ready; uint8_t state, prio; };
static struct view server_view(const struct snap *s, pid_t pid, int chid)
{
    struct view v = { 0, 256, STATE_DEAD, 0 };
    for (int i = 0; i < s->nthr; i++) {
        const struct thr *t = &s->t[i];
        if (t->pid != pid) continue;
        if (v.state == STATE_DEAD || t->state == STATE_READY) v.state = t->state, v.prio = t->prio;
        v.receiving |= t->state == STATE_RECEIVE && (t->chid == chid || chid < 0);
        if (t->state == STATE_READY && t->prio < v.low_ready) v.low_ready = t->prio;
    }
    return v;
}

/* A process that can't make progress: no thread receiving, ready or running, and every server it
 * waits on can't either (depth-limited, so a cycle ends). */
static int stuck(const struct snap *s, pid_t pid, int depth)
{
    for (int i = 0; i < s->nthr; i++) {
        const struct thr *t = &s->t[i];
        if (t->pid != pid) continue;
        if (t->state == STATE_RECEIVE || t->state == STATE_READY || t->state == STATE_RUNNING) return 0;
        if ((t->state == STATE_SEND || t->state == STATE_REPLY) && t->on > 0 && depth > 0 && !stuck(s, t->on, depth - 1))
            return 0;
    }
    return 1;
}

static struct ep *episode(int rule, pid_t pid, int tid, pid_t server, int create)
{
    struct ep *free_ep = NULL;
    for (int i = 0; i < 64; i++) {
        struct ep *e = &eps[i];
        if (e->used && e->rule == rule && e->pid == pid && e->tid == tid && e->server == server) return e;
        if (!e->used && !free_ep) free_ep = e;
    }
    if (!create) return NULL;
    if (free_ep) *free_ep = (struct ep){ .used = 1, .rule = rule, .pid = pid, .tid = tid, .server = server };
    return free_ep;
}

/* An episode seen in this snapshot. ms counts from when the block began, as of the first sample: the
 * kernel restarts a client's own count when its timeout requests an unblock, the episode doesn't. */
static void hit(struct ep *e, const struct snap *s, uint64_t since)
{
    if (!e->seen++) e->since = since;
    e->hit = 1, e->miss = 0, e->ms = (uint32_t)(s->t_ms - e->since);
}

static void fire(struct ep *e, const struct snap *s, const struct thr *c, struct view v)
{
    e->fired = 1;
    e->first_ms = s->t_ms;
    char cl[32], sv[32];
    snprintf(cl, sizeof cl, "%s", name_of(e->pid));
    snprintf(sv, sizeof sv, "%s", name_of(e->server));
    log_json(EVENTS_LOG, "\"event\":\"detector\",\"rule\":\"%s\",\"client\":\"%s\",\"client_pid\":%d,"
             "\"tid\":%d,\"client_prio\":%d,\"client_state\":\"%s\",\"server\":\"%s\",\"server_pid\":%d,"
             "\"server_state\":\"%s\",\"server_prio\":%d,\"blocked_ms\":%u,\"samples\":%d",
             rule_name[e->rule], cl, e->pid, c ? c->tid : e->tid, c ? c->prio : 0, c ? STATE(c->state) : "",
             sv, e->server, STATE(v.state), v.prio, e->ms, e->seen);
}

/* Run the detectors on the newest snapshot. Each (rule, client thread, server) is one episode: logged
 * once when it fires, and again as detector_cleared when the condition stops holding. */
static void detect(const struct snap *s)
{
    for (int i = 0; i < 64; i++) eps[i].hit = 0;
    suspect = 0;
    for (int i = 0; i < s->nthr; i++) {
        const struct thr *c = &s->t[i];
        if ((c->state != STATE_SEND && c->state != STATE_REPLY) || c->on <= 0 || (c->pid == self && c->tid == sampler_tid)) continue;
        struct view v = server_view(s, c->on, c->chid);
        int held = c->ms >= HOSTAGE_MS || episode(HOSTAGE, c->pid, c->tid, c->on, 0);   /* (or still held) */
        int rule = v.receiving ? -1                        /* the normal "blocking read" pattern */
                 : c->state == STATE_REPLY && v.low_ready < c->prio ? INVERSION
                 : c->state == STATE_REPLY && held && stuck(s, c->on, 4) ? HOSTAGE
                 : c->ms >= LONG_MS ? LONG_BLOCK : -1;
        suspect |= c->state == STATE_REPLY && !v.receiving && (c->ms >= 10 || rule == HOSTAGE);
        struct ep *e = rule < 0 ? NULL : episode(rule, c->pid, c->tid, c->on, 1);
        if (!e) continue;
        hit(e, s, s->t_ms - c->ms);
        if (!e->fired && e->seen >= (rule == INVERSION ? INV_SAMPLES : 1)) fire(e, s, c, v);
    }
    /* STARVATION: a waiting streak of 3 samples, and every process running (or queued) ahead of it. */
    for (int i = 0; i < s->nthr; i++) {
        const struct thr *c = &s->t[i];
        int queued = c->state == STATE_SEND && c->on > 0;
        if ((c->state != STATE_READY && !queued) || c->prio <= STARVE_PRIO) continue;
        struct ep *streak = episode(READY_STREAK, c->pid, c->tid, 0, 1);
        if (!streak) continue;
        hit(streak, s, s->t_ms);
        for (int j = 0; streak->seen >= INV_SAMPLES && j < s->nthr; j++) {
            const struct thr *r = &s->t[j];
            int ahead = queued ? r->state == STATE_SEND && r->on == c->on : r->state == STATE_RUNNING;
            if (!ahead || r->prio <= c->prio || (r->pid == self && r->tid == sampler_tid)
                || (r->pid == 1 && r->prio == prio)) continue;   /* (procnto's worker serving our devctl) */
            struct ep *e = episode(STARVATION, c->pid, 0, r->pid, 1);   /* one per pair of processes */
            if (!e || e->hit) continue;
            hit(e, s, streak->since);
            if (!e->fired) fire(e, s, c, (struct view){ 0, 256, r->state, r->prio });
        }
    }
    /* DEADLOCK: follow each stuck process (all threads SEND/REPLY) along its first edge. */
    int next[MAX_PROC];
    for (int p = 0; p < s->nproc; p++) {
        next[p] = -1;
        int stuck = 1, any = 0;
        pid_t on = 0;
        for (int i = 0; i < s->nthr; i++) if (s->t[i].pid == s->p[p].pid) {
            any = 1;
            if (s->t[i].state != STATE_SEND && s->t[i].state != STATE_REPLY) stuck = 0;
            else if (!on) on = s->t[i].on;
        }
        for (int q = 0; stuck && any && q < s->nproc; q++) if (s->p[q].pid == on) next[p] = q;
    }
    for (int p = 0; p < s->nproc; p++) {
        int q = next[p], steps = 0, low = p;
        while (q >= 0 && q != p && steps++ < s->nproc) { if (s->p[q].pid < s->p[low].pid) low = q; q = next[q]; }
        if (q != p || low != p) continue;                  /* not on a cycle, or not its lowest pid */
        struct ep *e = episode(DEADLOCK, s->p[p].pid, 0, s->p[next[p]].pid, 1);
        if (!e) continue;
        hit(e, s, s->t_ms);
        if (!e->fired && e->seen >= 2) fire(e, s, NULL, server_view(s, e->server, -1));
    }
    for (int i = 0; i < 64; i++) {
        struct ep *e = &eps[i];
        if (!e->used || e->hit || ((e->rule == STARVATION || e->rule == READY_STREAK) && !e->miss++)) continue;
        if (e->fired)
            log_json(EVENTS_LOG, "\"event\":\"detector_cleared\",\"rule\":\"%s\",\"client_pid\":%d,\"tid\":%d,"
                     "\"server_pid\":%d,\"held_ms\":%u,\"active_ms\":%llu", rule_name[e->rule], e->pid, e->tid,
                     e->server, e->ms, (unsigned long long)(s->t_ms - e->first_ms));
        e->used = 0;
    }
}

static void record(const struct snap *s)                   /* into the flight recorder */
{
    struct hist *h = &hist[hist_n++ % HIST];
    h->t_ms = s->t_ms;
    h->n = 0;
    for (int i = 0; i < s->nthr && h->n < HIST_THR; i++) {
        const struct thr *t = &s->t[i];
        int st = t->state, keep = st == STATE_SEND || st == STATE_REPLY || st == STATE_STOPPED
                               || ((st == STATE_READY || st == STATE_RUNNING) && t->prio > 0);
        if (keep && !(t->pid == self && t->tid == sampler_tid)) h->t[h->n++] = *t;   /* (not us, sampling) */
    }
}

static void *sampler(void *unused)
{
    struct sched_param sp = { .sched_priority = (int)prio };
    pthread_setschedparam(pthread_self(), SCHED_FIFO, &sp);
    pthread_setname_np(pthread_self(), "blockgraph");
    sampler_tid = pthread_self();                          /* on QNX, the kernel's thread id */
    t_start = now_ns();
    for (uint64_t next = t_start;;) {
        next += (suspect ? FAST_MS : period_ms) * 1000000ull;
        struct timespec due = { (time_t)(next / 1000000000ull), (long)(next % 1000000000ull) }, c0, c1;
        clock_nanosleep(CLOCK_MONOTONIC, TIMER_ABSTIME, &due, NULL);
        struct snap *spare = cur == &snaps[0] ? &snaps[1] : &snaps[0];
        uint64_t t0 = now_ns();
        clock_gettime(CLOCK_THREAD_CPUTIME_ID, &c0);
        scan(spare, 1);
        clock_gettime(CLOCK_THREAD_CPUTIME_ID, &c1);
        uint64_t took = now_ns() - t0;
        pthread_mutex_lock(&lock);
        cur = spare;
        record(cur);
        detect(cur);
        scans++, scan_ns += took, cpu_ns += (uint64_t)((c1.tv_sec - c0.tv_sec) * 1000000000ll + c1.tv_nsec - c0.tv_nsec);
        if (took > scan_max_ns) scan_max_ns = took;
        pthread_mutex_unlock(&lock);
        if (now_ns() > next) next = now_ns();               /* overran: don't sample in a burst */
    }
    return unused;
}

void bg_start(int priority, int period)
{
    self = getpid();
    prio = (unsigned)priority, period_ms = (unsigned)period;
    pthread_t t;
    if (period > 0 && pthread_create(&t, NULL, sampler, NULL) == 0) pthread_detach(t);
}

/* JSON replies are built in one buffer, then sent outside the lock. */
static char *out;
static size_t out_n, out_cap;
static void add(const char *fmt, ...)
{
    va_list ap;
    va_start(ap, fmt);
    int k = vsnprintf(out_n < out_cap ? out + out_n : NULL, out_n < out_cap ? out_cap - out_n : 0, fmt, ap);
    va_end(ap);
    if (k > 0) out_n += (size_t)k;
}
static void begin(size_t cap) { if (!out) out = malloc(out_cap = cap); out_n = 0; }
static void finish(int fd)
{
    if (out_n >= out_cap) { say(fd, "{\"ack\":\"GET_GRAPH\",\"ok\":false,\"error\":\"reply too large\"}\n"); return; }
    for (size_t sent = 0; sent < out_n;) {
        ssize_t k = send(fd, out + sent, out_n - sent, 0);
        if (k <= 0) return;
        sent += (size_t)k;
    }
}

static const char *sep(void)                                /* "," unless a list or object just opened */
{
    char last = out_n && out_n <= out_cap ? out[out_n - 1] : '[';
    return last == '[' || last == '{' ? "" : ",";
}

static void add_thread(const struct thr *t, int with_pid)
{
    add("%s{\"tid\":%d,\"state\":\"%s\",\"prio\":%d,\"rprio\":%d,\"policy\":\"%s\"", sep(), t->tid,
        STATE(t->state), t->prio, t->rprio, POLICY(t->policy));
    if (with_pid) add(",\"pid\":%d", t->pid);
    if (t->on > 0) add(",\"on\":%d,\"chid\":%d", t->on, t->chid);
    else if (t->state == STATE_RECEIVE) add(",\"chid\":%d", t->chid);
    if (t->ms) add(",\"ms\":%u", t->ms);
    add("}");
}

static void add_alerts(void)
{
    add("\"alerts\":[");
    for (int i = 0; i < 64; i++) if (eps[i].used && eps[i].fired)
        add("%s{\"rule\":\"%s\",\"client_pid\":%d,\"tid\":%d,\"server_pid\":%d,\"ms\":%u,\"since_ms\":%llu}",
            sep(), rule_name[eps[i].rule], eps[i].pid, eps[i].tid, eps[i].server,
            eps[i].ms, (unsigned long long)eps[i].first_ms);
    add("]");
}

static void add_sampler(void)                               /* the sampler's own cost, measured */
{
    double wall = (double)(now_ns() - t_start);
    add("\"sampler\":{\"prio\":%u,\"period_ms\":%u,\"scans\":%llu,\"scan_ms_avg\":%.3f,\"scan_ms_max\":%.3f,"
        "\"duty_pct\":%.2f,\"thread_cpu_pct\":%.2f}", prio, period_ms, (unsigned long long)scans,
        scans ? (double)scan_ns / (double)scans / 1e6 : 0.0, (double)scan_max_ns / 1e6,
        wall > 0 ? 100.0 * (double)scan_ns / wall : 0.0, wall > 0 ? 100.0 * (double)cpu_ns / wall : 0.0);
}

void bg_send_graph(int fd)
{
    begin(1 << 20);
    pthread_mutex_lock(&lock);
    const struct snap *s = cur;
    add("{\"ack\":\"GET_GRAPH\",\"ok\":true,\"t_ms\":%llu,", (unsigned long long)s->t_ms);
    add_sampler();
    add(",");
    add_alerts();
    add(",\"procs\":[");
    for (int p = 0; p < s->nproc; p++) {
        add("%s{\"pid\":%d,\"name\":\"%s\",\"threads\":[", p ? "," : "", s->p[p].pid, s->p[p].name);
        for (int i = 0; i < s->nthr; i++) if (s->t[i].pid == s->p[p].pid) add_thread(&s->t[i], 0);
        add("]}");
    }
    add("]}\n");
    pthread_mutex_unlock(&lock);
    finish(fd);
}

void bg_send_history(int fd, int secs)
{
    begin(1 << 20);
    pthread_mutex_lock(&lock);
    unsigned n = hist_n < HIST ? hist_n : HIST, want = period_ms ? (unsigned)secs * 1000u / period_ms : 0;
    if (want && want < n) n = want;
    add("{\"ack\":\"GET_GRAPH_HISTORY\",\"ok\":true,");
    add_sampler();
    add(",\"names\":{");
    for (unsigned i = 0; i < names_n && i < 256; i++) add("%s\"%d\":\"%s\"", i ? "," : "", names[i].pid, names[i].name);
    add("},\"snaps\":[");
    for (unsigned k = hist_n - n; k < hist_n; k++) {
        const struct hist *h = &hist[k % HIST];
        add("%s{\"t_ms\":%llu,\"threads\":[", k == hist_n - n ? "" : ",", (unsigned long long)h->t_ms);
        for (int i = 0; i < h->n; i++) add_thread(&h->t[i], 1);
        add("]}");
    }
    add("]}\n");
    pthread_mutex_unlock(&lock);
    finish(fd);
}

pid_t bg_pid_of(const char *name)
{
    pid_t found = -1;
    char exe[64];
    DIR *d = opendir("/proc");
    for (struct dirent *e; found == -1 && d && (e = readdir(d)) != NULL;) {
        pid_t pid = atoi(e->d_name);
        if (pid > 0 && exe_name(pid, exe, sizeof exe) == 0 && !strcmp(exe, name)) found = pid;
    }
    if (d) closedir(d);
    return found;
}

int bg_name_of(pid_t pid, char *name, size_t len) { return exe_name(pid, name, len); }

int bg_receiving(pid_t server)
{
    char path[32];
    snprintf(path, sizeof path, "/proc/%d/ctl", server);
    int f = open(path, O_RDONLY), receiving = 0;
    if (f == -1) return -1;
    procfs_status st = { .tid = 1 };
    for (; !receiving && devctl(f, DCMD_PROC_TIDSTATUS, &st, sizeof st, NULL) == EOK; st.tid++)
        receiving = st.state == STATE_RECEIVE;
    close(f);
    return receiving;
}

int bg_held_by(pid_t server, pid_t *client, int *tid)
{
    int n = 0;
    scan(&probe, 0);
    for (int i = 0; i < probe.nthr; i++)
        if (probe.t[i].state == STATE_REPLY && probe.t[i].on == server && !n++) *client = probe.t[i].pid, *tid = probe.t[i].tid;
    return n;
}

int bg_thread(pid_t pid, int tid, pid_t *on, unsigned *ms)
{
    char path[32];
    snprintf(path, sizeof path, "/proc/%d/ctl", pid);
    int f = open(path, O_RDONLY);
    procfs_status st = { .tid = tid };
    int ok = f != -1 && devctl(f, DCMD_PROC_TIDSTATUS, &st, sizeof st, NULL) == EOK && st.tid == tid;
    if (f != -1) close(f);
    *on = ok && (st.state == STATE_SEND || st.state == STATE_REPLY) ? st.blocked.connect.pid : 0;
    *ms = ok ? (unsigned)(st.nsec_since_block / 1000000) : 0;
    return ok ? st.state : -1;
}

/* fault_agent.c - FaultLab's control port: TCP 0.0.0.0:9090, one command per line, JSON replies
 * {"ack":"<CMD>","ok":true|false,...}. PING, STREAM_ON/OFF (push new log lines live),
 * GET_TELEMETRY, GET_PROCS (our processes), GET_GRAPH / GET_GRAPH_HISTORY [s] (every process: the
 * Blocking Graph, blockgraph.c), RESET (end a fault now), and the faults:
 *   INJECT_KILL [target]         SIGKILL a process (default: the controller)
 *   INJECT_FREEZE [target] [ms]  SIGSTOP it for ms (default 2500), then SIGCONT
 *   INJECT_CPU_HOG [sporadic]    one prio-25 busy thread per CPU, 2 s: SCHED_FIFO, or SCHED_SPORADIC
 *                                (2 ms budget per 10 ms, then prio 5: the starvation guard)
 *   INJECT_IPC_FLOOD [p]         8 SCHED_RR prio-p (default 8) threads MsgSend to the controller
 *     for 2 s. QNX queues messages by priority, so the prio-15 sensor still goes first.
 *   INJECT_HOSTAGE [target] [ms] [plain|fixed]  freeze a server while it holds a client's message
 *                                (the controller first moves to an _NTO_CHF_UNBLOCK channel, like a
 *                                resource manager; plain: keeps its channel; fixed: _NTO_CHF_FIXED_PRIORITY)
 *   INJECT_INVERSION [inherit]   prio-12 hog per CPU for 2 s, with the controller on an
 *                                _NTO_CHF_FIXED_PRIORITY channel (inherit: on a normal one, the control)
 *   SERVER_MONITOR on|off        run QNX's server-monitor (kills a server that ignores an unblock
 *                                pulse for 100 ms; started with the agent)
 * A target is a name or a pid. System processes (procnto, ham, sshd, devb-*, io-sock, ...) and the
 * agent itself are refused unless the command ends with "force".
 * Environment: FAULTLAB_SAMPLER_PRIO (default 45), FAULTLAB_SAMPLER_MS (default 200, 0: no graph). */
#include <devctl.h>
#include <dirent.h>
#include <netinet/in.h>
#include <poll.h>
#include <process.h>
#include <pthread.h>
#include <signal.h>
#include <stdlib.h>
#include <sys/procfs.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/states.h>
#include <sys/syspage.h>
#include "blockgraph.h"
#include "faultlab.h"

#define MAX_CLIENTS 4
#define MONITOR_MS  "100"                         /* server-monitor's max_unblock_time */
enum { HOG, FLOOD, FREEZE, HOSTAGE, INVERSION, NFAULTS };
static const char *fault_name[] = { "CPU_HOG", "IPC_FLOOD", "FREEZE", "HOSTAGE", "INVERSION" };

struct client { int fd, streaming; size_t len; char in[256]; };
struct tail   { const char *path; int fd; size_t len; char buf[4096]; };
static struct client clients[MAX_CLIENTS];
static struct tail tails[2] = { { TELEMETRY_LOG, -1, 0, "" }, { EVENTS_LOG, -1, 0, "" } };
static volatile int fault_on, kind, prio, sporadic;   /* the running fault */
static volatile unsigned workers, msgs, fault_ms;
static pid_t target;
static const char *protect[] = { "procnto", "ham", "sshd", "devb-", "io-sock", "server-monitor", "slogger2" };

/* Send the whole new lines of a log file to every streaming client. */
static void tail_poll(struct tail *t)
{
    struct stat now, mine;
    if (t->fd == -1 && (t->fd = open(t->path, O_RDONLY)) == -1) return;   /* (re)open from the start */
    int rotated = stat(t->path, &now) != 0 || fstat(t->fd, &mine) != 0 || now.st_ino != mine.st_ino;
    for (ssize_t n; (n = read(t->fd, t->buf + t->len, sizeof t->buf - t->len)) > 0;) {
        t->len += (size_t)n;
        size_t end = t->len;
        while (end > 0 && t->buf[end - 1] != '\n') end--;
        for (int i = 0; i < MAX_CLIENTS; i++)
            if (clients[i].fd != -1 && clients[i].streaming) send(clients[i].fd, t->buf, end, 0);
        t->len -= end;
        memmove(t->buf, t->buf + end, t->len);
        if (t->len == sizeof t->buf) t->len = 0;  /* absurdly long line: drop it */
    }
    if (rotated) { close(t->fd); t->fd = -1; t->len = 0; }   /* the sensor rotated it: reopen */
}

static void send_tail(int fd, const char *path)   /* GET_TELEMETRY: the last ~4 KB of a log */
{
    char buf[4096], *start = buf;
    int f = open(path, O_RDONLY);
    off_t at = f == -1 ? 0 : lseek(f, 0, SEEK_END) - (off_t)sizeof buf;
    ssize_t n = f == -1 ? 0 : pread(f, buf, sizeof buf, at > 0 ? at : 0);
    if (at > 0 && n > 0 && (start = memchr(buf, '\n', (size_t)n)) != NULL) start++;   /* whole lines */
    if (n > 0 && start) send(fd, start, (size_t)(buf + n - start), 0);
    if (f != -1) close(f);
}

/* GET_PROCS: each thread of ours, from the kernel via /proc/<pid>/ctl (prio = priority right now). */
#define ADD(...) (n += snprintf(out + n, sizeof out - (size_t)n, __VA_ARGS__))
static void send_procs(int fd)
{
    static const char *ours = " ham watchdog sensor controller actuator fault_agent ";
    static const char *policy[] = { "?", "FIFO", "RR", "OTHER", "SPORADIC" };
    static char out[8192];
    char path[64], exe[256], key[64];
    int n = snprintf(out, sizeof out, "{\"ack\":\"GET_PROCS\",\"ok\":true,\"procs\":[");
    DIR *d = opendir("/proc");
    for (struct dirent *e; d && (e = readdir(d)) != NULL && n < (int)sizeof out - 1024;) {
        int pid = atoi(e->d_name), f;
        snprintf(path, sizeof path, "/proc/%d/exefile", pid);
        ssize_t len = (f = open(path, O_RDONLY)) == -1 ? 0 : read(f, exe, sizeof exe - 1);
        if (f != -1) close(f);
        exe[len > 0 ? len : 0] = '\0';
        char *name = strrchr(exe, '/') ? strrchr(exe, '/') + 1 : exe;
        snprintf(key, sizeof key, " %s ", name);     /* is it one of ours? */
        snprintf(path, sizeof path, "/proc/%d/ctl", pid);
        if (len <= 0 || !strstr(ours, key) || (f = open(path, O_RDONLY)) == -1) continue;
        ADD("%s{\"name\":\"%s\",\"pid\":%d,\"threads\":[", out[n - 1] == '[' ? "" : ",", name, pid);
        procfs_status st = { .tid = 1 };          /* the first thread with tid >= this one */
        for (; devctl(f, DCMD_PROC_TIDSTATUS, &st, sizeof st, NULL) == EOK && n < (int)sizeof out - 512; st.tid++)
            ADD("%s{\"tid\":%d,\"prio\":%d,\"policy\":\"%s\",\"state\":%d}", out[n - 1] == '[' ? "" : ",",
                st.tid, st.priority, policy[st.policy < 5 ? st.policy : 0], st.state);
        ADD("]}");
        close(f);
    }
    if (d) closedir(d);
    ADD("]}\n");
    send(fd, out, (size_t)n, 0);
}

/* Ask the controller to move to a channel with these flags; 0 once the new one is published. */
static int set_chflags(int flags)
{
    int pid, chid, p2, c2, coid = connect_channel(CONTROLLER_CH);
    if (coid == -1 || read_channel(CONTROLLER_CH, &pid, &chid) != 0) return -1;
    MsgSendPulse(coid, -1, CTRL_CHFLAGS, flags);
    ConnectDetach(coid);
    for (int i = 0; i < 500; i++, usleep(2000))
        if (read_channel(CONTROLLER_CH, &p2, &c2) == 0 && (p2 != pid || c2 != chid)) return 0;
    return -1;
}

static void fault_over(const char *extra)         /* the last worker: log it, restore the controller */
{
    if (kind == FREEZE || kind == HOSTAGE) kill(target, SIGCONT);
    if (kind == INVERSION || (kind == HOSTAGE && kill(target, 0) == 0)) set_chflags(0);
    log_json(EVENTS_LOG, "\"event\":\"fault_cleared\",\"fault\":\"%s\",\"pid\":%d,\"prio\":%d,\"msgs\":%u,"
             "\"ms\":%u%s", fault_name[kind], target, prio, msgs, fault_ms, extra);
    fault_on = 0;
}

/* One hog, flood or freeze thread. The last one to finish logs that the fault is over. */
static void *worker(void *unused)
{
    struct sched_param sp = { .sched_priority = prio };
    int policy = kind == FLOOD ? SCHED_RR : sporadic ? SCHED_SPORADIC : SCHED_FIFO;
    if (sporadic) {                               /* 2 ms at prio 25 per 10 ms, the rest at prio 5 */
        sp.sched_ss_low_priority = 5;
        sp.sched_ss_max_repl = 5;
        sp.sched_ss_repl_period = (struct timespec){ 0, 10000000 };
        sp.sched_ss_init_budget = (struct timespec){ 0, 2000000 };
    }
    if (kind != FREEZE) pthread_setschedparam(pthread_self(), policy, &sp);
    int coid = kind == FLOOD ? connect_channel(CONTROLLER_CH) : -1;
    struct frame f = { 0, 0, 0 };
    for (uint64_t end = now_ns() + fault_ms * 1000000ull; fault_on && now_ns() < end;) {
        if (kind == FREEZE) usleep(1000);         /* (a hog just spins) */
        else if (kind == FLOOD && MsgSend(coid, &f, sizeof f, NULL, 0) != -1) __sync_fetch_and_add(&msgs, 1);
    }
    if (coid != -1) ConnectDetach(coid);
    if (__sync_sub_and_fetch(&workers, 1) == 0) fault_over("");
    return unused;
}

/* INJECT_HOSTAGE: SIGSTOP a server at a moment it holds a client's message (none of its threads is
 * RECEIVE-blocked), so that client is REPLY-blocked on a stopped server. Then watch the client from
 * /proc every 0.5 ms until it is free: rescued (the server was killed) or released by our SIGCONT. */
static void *hostage(void *unused)
{
    struct sched_param sp = { .sched_priority = 44 };   /* just below the Blocking Graph sampler */
    pthread_setschedparam(pthread_self(), SCHED_FIFO, &sp);
    pid_t client = 0, on = 0;
    int tid = 0, tries = 0, held = 0, state = 0;
    unsigned ms = 0, held_ms;
    for (uint64_t give_up = now_ns() + 3000000000ull; fault_on && !held && now_ns() < give_up;) {
        if (bg_receiving(target) != 0) continue;    /* idle in MsgReceive (or gone): try again */
        kill(target, SIGSTOP), tries++;
        if (!(held = bg_held_by(target, &client, &tid) > 0)) kill(target, SIGCONT);   /* too late */
    }
    uint64_t t0 = now_ns();
    char trace[120] = "";                         /* the client's state, each time it changes */
    unsigned last_ms = 0, n = 0, first_ms = 0;
    if (held) log_json(EVENTS_LOG, "\"event\":\"hostage_taken\",\"server_pid\":%d,\"client_pid\":%d,\"tid\":%d,"
                       "\"tries\":%d", target, client, tid, tries);
    while (held && fault_on && now_ns() < t0 + fault_ms * 1000000ull) {
        state = bg_thread(client, tid, &on, &ms);
        if ((ms < last_ms || state != STATE_REPLY || on != target) && n < sizeof trace - 24)
            n += (unsigned)snprintf(trace + n, sizeof trace - n, "%s%.0fms:%s%u", n ? " " : "",
                                    (double)(now_ns() - t0) / 1e6, state == STATE_REPLY ? "R" : "?", ms);
        if (state != STATE_REPLY || on != target) break;
        if (!n && !first_ms) first_ms = ms;       /* blocked since its MsgSend, this long ago */
        last_ms = ms;
        usleep(500);
    }
    held_ms = first_ms + (unsigned)((now_ns() - t0) / 1000000);   /* from the MsgSend to its release */
    int still = state == STATE_REPLY && on == target;
    for (int i = 0; held && !still && i < 50 && kill(target, 0) == 0; i++) usleep(1000);   /* dying? */
    char extra[320];
    snprintf(extra, sizeof extra, ",\"client_pid\":%d,\"tid\":%d,\"tries\":%d,\"held\":%d,\"held_ms\":%u,"
             "\"freed_by\":\"%s\",\"trace\":\"%s\"", client, tid, tries, held, held_ms, !held ? "never held"
             : still ? "SIGCONT" : kill(target, 0) == -1 ? "server killed" : "released, server alive", trace);
    workers = 0;
    fault_over(extra);
    return unused;
}

/* QNX's server-monitor: when a server leaves an unblock pulse unanswered for MONITOR_MS, the kernel
 * tells it, and it SIGKILLs the server (HAM then restarts it). Needs PROCMGR_AID_SERVER_MONITOR. */
static pid_t server_monitor(int on)
{
    pid_t pid = bg_pid_of("server-monitor");
    if (on && pid <= 0) spawnl(P_NOWAIT, "./server-monitor", "server-monitor", "-f", "-v", MONITOR_MS,
                               "controller", "SIGKILL", NULL);
    if (!on && pid > 0) kill(pid, SIGTERM);
    for (int i = 0; i < 100 && (bg_pid_of("server-monitor") > 0) != on; i++) usleep(10000);
    pid = bg_pid_of("server-monitor");
    return pid > 0 ? pid : 0;
}

/* A fault's target: a pid, an executable name, or (none given) the controller. 0 + *err if refused. */
static pid_t resolve(const char *arg, int force, char *name, const char **err)
{
    pid_t pid = 0;
    int chid;
    if (!arg) read_channel(CONTROLLER_CH, &pid, &chid);
    else pid = arg[0] >= '0' && arg[0] <= '9' ? atoi(arg) : bg_pid_of(arg);
    if (pid <= 0 || bg_name_of(pid, name, 32) != 0) return *err = arg ? "no such process" : "controller not running", 0;
    for (unsigned i = 0; !force && i < sizeof protect / sizeof *protect; i++)
        if (pid == 1 || pid == getpid() || !strncmp(name, protect[i], strlen(protect[i])))
            return *err = "protected system process (append force to override)", 0;
    return pid;
}

static void handle(struct client *c, char *line)
{
    char *tok[4] = { NULL }, *save, name[32] = "";
    int n = 0, force = 0, fd = c->fd, k = -1, pid = 0, chid;
    line[strcspn(line, "\r")] = '\0';
    for (char *t = strtok_r(line, " ", &save); t; t = strtok_r(NULL, " ", &save))
        if (!strcmp(t, "force")) force = 1;
        else if (n < 4) tok[n++] = t;
    const char *cmd = tok[0] ? tok[0] : "", *arg = tok[1], *err = NULL;
    for (int i = 0; i < NFAULTS; i++) if (!strncmp(cmd, "INJECT_", 7) && !strcmp(cmd + 7, fault_name[i])) k = i;
    int p = k == FLOOD && arg ? atoi(arg) : 8, ms = (k == FREEZE || k == HOSTAGE) && tok[2] ? atoi(tok[2])
                                                   : k == FREEZE ? 2500 : 2000;
    int spor = k == HOG && arg && !strcmp(arg, "sporadic"), inherit = k == INVERSION && arg && !strcmp(arg, "inherit");
    const char *opt = k == HOSTAGE && tok[3] ? tok[3] : "";

    if (!strcmp(cmd, "PING")) { say(fd, "PONG\n"); return; }
    if (!strcmp(cmd, "GET_PROCS")) { send_procs(fd); return; }
    if (!strcmp(cmd, "GET_GRAPH")) { bg_send_graph(fd); return; }
    if (!strcmp(cmd, "GET_GRAPH_HISTORY")) { bg_send_history(fd, arg ? atoi(arg) : 0); return; }
    if (!strcmp(cmd, "SERVER_MONITOR")) {
        pid = server_monitor(!arg || strcmp(arg, "off"));
        say(fd, "{\"ack\":\"SERVER_MONITOR\",\"ok\":true,\"running\":%s,\"pid\":%d,\"max_unblock_ms\":%s}\n",
            pid ? "true" : "false", pid, MONITOR_MS);
        return;
    }
    if (!strcmp(cmd, "STREAM_ON") || !strcmp(cmd, "STREAM_OFF")) c->streaming = !strcmp(cmd, "STREAM_ON");
    else if (!strcmp(cmd, "GET_TELEMETRY")) { send_tail(fd, TELEMETRY_LOG); send_tail(fd, EVENTS_LOG); }
    else if (!strcmp(cmd, "RESET")) fault_on = 0;
    else if (k == -1 && strcmp(cmd, "INJECT_KILL")) err = "unknown command";
    else if (k != -1 && fault_on) err = "another fault is still running";
    else if (k == FLOOD && (p < 1 || p > 63)) err = "priority must be 1-63";
    else if ((k == FREEZE || k == HOSTAGE) && (ms < 1 || ms > 60000)) err = "time must be 1-60000 ms";
    else if ((k == FLOOD || k == INVERSION) && read_channel(CONTROLLER_CH, &pid, &chid) != 0) err = "controller not running";
    else if (k == HOG) pid = getpid(), snprintf(name, sizeof name, "fault_agent");   /* hog threads live here */
    else if (k != FLOOD && k != INVERSION) pid = resolve(arg, force, name, &err);
    if ((k == FLOOD || k == INVERSION) && !err) snprintf(name, sizeof name, "controller");
    int ctl = (k == HOSTAGE && strcmp(opt, "plain") && !strcmp(name, "controller")) || k == INVERSION, flags =
              k == HOSTAGE && strcmp(opt, "fixed") ? _NTO_CHF_UNBLOCK : !inherit ? _NTO_CHF_FIXED_PRIORITY : 0;
    if (!err && ctl && set_chflags(flags) != 0) err = "the controller did not move to the new channel";
    if (!err && ctl) read_channel(CONTROLLER_CH, &pid, &chid);   /* (same process, new channel) */

    if (err) { say(fd, "{\"ack\":\"%s\",\"ok\":false,\"error\":\"%s\"}\n", cmd, err); return; }
    if (strncmp(cmd, "INJECT_", 7) != 0) { say(fd, "{\"ack\":\"%s\",\"ok\":true}\n", cmd); return; }
    int pr = k == HOG ? 25 : k == INVERSION ? 12 : k == FLOOD ? p : 0;
    int nthr = k == HOG || k == INVERSION ? _syspage_ptr->num_cpu : k == FLOOD ? 8 : 1;
    const char *how = spor ? "SCHED_SPORADIC" : k == HOG || k == INVERSION ? "SCHED_FIFO" : "";
    const char *chan = !ctl ? "" : flags == _NTO_CHF_UNBLOCK ? "_NTO_CHF_UNBLOCK"
                     : flags == _NTO_CHF_FIXED_PRIORITY ? "_NTO_CHF_FIXED_PRIORITY" : "0";
    int monitor = k == HOSTAGE ? bg_pid_of("server-monitor") > 0 : 0;
    log_json(EVENTS_LOG, "\"event\":\"fault_injected\",\"fault\":\"%s\",\"pid\":%d,\"target\":\"%s\",\"prio\":%d,"
             "\"policy\":\"%s\",\"channel\":\"%s\",\"server_monitor\":%d", cmd + 7, pid, name, pr, how, chan, monitor);
    say(fd, "{\"ack\":\"%s\",\"ok\":true,\"pid\":%d,\"target\":\"%s\",\"prio\":%d,\"policy\":\"%s\","
        "\"channel\":\"%s\",\"server_monitor\":%d}\n", cmd, pid, name, pr, how, chan, monitor);
    if (k == -1) { kill(pid, SIGKILL); return; }             /* (reply sent first: a hog starves us) */
    if (k == FREEZE) kill(pid, SIGSTOP);
    kind = k, prio = pr, target = pid, msgs = 0, fault_ms = (unsigned)ms, workers = (unsigned)nthr, fault_on = 1;
    sporadic = spor;
    for (int i = 0; i < nthr; i++) {                         /* hog: one per CPU, or the pipeline dodges it */
        pthread_t t;
        if (pthread_create(&t, NULL, k == HOSTAGE ? hostage : worker, NULL) == 0) pthread_detach(t);
    }
}

static void on_readable(struct client *c)
{
    ssize_t n = recv(c->fd, c->in + c->len, sizeof c->in - 1 - c->len, 0);
    if (n <= 0) { close(c->fd); c->fd = -1; return; }
    c->len += (size_t)n;
    for (char *nl; (nl = memchr(c->in, '\n', c->len)) != NULL;) {
        *nl = '\0';
        handle(c, c->in);
        c->len -= (size_t)(nl + 1 - c->in);
        memmove(c->in, nl + 1, c->len);
    }
    if (c->len == sizeof c->in - 1) c->len = 0;  /* overlong line: discard */
}

int main(void)
{
    signal(SIGPIPE, SIG_IGN);                     /* a vanished client must not kill us */
    const char *bp = getenv("FAULTLAB_SAMPLER_PRIO"), *bms = getenv("FAULTLAB_SAMPLER_MS");
    bg_start(bp ? atoi(bp) : 45, bms ? atoi(bms) : 200);  /* the Blocking Graph sampler, above the chaos */
    signal(SIGCHLD, SIG_IGN);                     /* server-monitor is our child: no zombies */
    server_monitor(1);
    int one = 1, ls = socket(AF_INET, SOCK_STREAM, 0);
    struct sockaddr_in addr = { .sin_family = AF_INET, .sin_port = htons(9090),
                                .sin_addr.s_addr = htonl(INADDR_ANY) };
    setsockopt(ls, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one);
    if (bind(ls, (struct sockaddr *)&addr, sizeof addr) == -1 || listen(ls, MAX_CLIENTS) == -1)
        return perror("fault_agent: port 9090"), 1;
    for (int i = 0; i < MAX_CLIENTS; i++) clients[i].fd = -1;
    say(STDOUT_FILENO, "fault_agent: listening on port 9090\n");

    for (;;) {                                    /* wake every 20 ms: accept, read, stream */
        struct pollfd pfd[MAX_CLIENTS + 1] = { { .fd = ls, .events = POLLIN } };
        for (int i = 0; i < MAX_CLIENTS; i++) pfd[i + 1] = (struct pollfd){ .fd = clients[i].fd, .events = POLLIN };
        poll(pfd, MAX_CLIENTS + 1, 20);
        if (pfd[0].revents & POLLIN) {
            int fd = accept(ls, NULL, NULL), i = 0;
            while (i < MAX_CLIENTS && clients[i].fd != -1) i++;
            if (fd != -1 && i == MAX_CLIENTS) close(fd);              /* full */
            else if (fd != -1) { memset(&clients[i], 0, sizeof clients[i]); clients[i].fd = fd; }
        }
        for (int i = 0; i < MAX_CLIENTS; i++)
            if (clients[i].fd != -1 && pfd[i + 1].revents) on_readable(&clients[i]);
        tail_poll(&tails[0]);
        tail_poll(&tails[1]);
    }
}

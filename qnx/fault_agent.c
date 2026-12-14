/* fault_agent.c - FaultLab's control port: TCP 0.0.0.0:9090, one command per line, JSON replies
 * {"ack":"<CMD>","ok":true|false,...}. PING, STREAM_ON/OFF (push new log lines live),
 * GET_TELEMETRY, GET_PROCS, RESET (end a fault now), and the faults:
 *   INJECT_KILL / INJECT_FREEZE  SIGKILL the controller / SIGSTOP it for 2.5 s
 *   INJECT_CPU_HOG               one SCHED_FIFO prio-25 busy thread per CPU, 2 s
 *   INJECT_IPC_FLOOD [p]         8 SCHED_RR prio-p (default 8) threads MsgSend to the controller
 *     for 2 s. QNX queues messages by priority, so the prio-15 sensor still goes first. */
#include <devctl.h>
#include <dirent.h>
#include <netinet/in.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <stdlib.h>
#include <sys/procfs.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syspage.h>
#include "faultlab.h"

#define MAX_CLIENTS 4
enum { HOG, FLOOD, FREEZE };
static const char *fault_name[] = { "CPU_HOG", "IPC_FLOOD", "FREEZE" };

struct client { int fd, streaming; size_t len; char in[256]; };
struct tail   { const char *path; int fd; size_t len; char buf[4096]; };
static struct client clients[MAX_CLIENTS];
static struct tail tails[2] = { { TELEMETRY_LOG, -1, 0, "" }, { EVENTS_LOG, -1, 0, "" } };
static volatile int fault_on, kind, prio;         /* the running hog / flood / freeze */
static volatile unsigned workers, msgs;
static pid_t target;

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

/* One hog, flood or freeze thread. The last one to finish logs that the fault is over. */
static void *worker(void *unused)
{
    struct sched_param sp = { .sched_priority = prio };
    if (kind != FREEZE) pthread_setschedparam(pthread_self(), kind == HOG ? SCHED_FIFO : SCHED_RR, &sp);
    int coid = kind == FLOOD ? connect_channel(CONTROLLER_CH) : -1;
    struct frame f = { 0, 0, 0 };
    for (uint64_t end = now_ns() + (kind == FREEZE ? 2500000000ull : 2000000000ull); fault_on && now_ns() < end;) {
        if (kind == FREEZE) usleep(1000);         /* (a hog just spins) */
        else if (kind == FLOOD && MsgSend(coid, &f, sizeof f, NULL, 0) != -1) __sync_fetch_and_add(&msgs, 1);
    }
    if (coid != -1) ConnectDetach(coid);
    if (__sync_sub_and_fetch(&workers, 1) > 0) return unused;
    if (kind == FREEZE) kill(target, SIGCONT);
    log_json(EVENTS_LOG, "\"event\":\"fault_cleared\",\"fault\":\"%s\",\"pid\":%d,\"prio\":%d,\"msgs\":%u",
             fault_name[kind], target, prio, msgs);
    fault_on = 0;
    return unused;
}

static void handle(struct client *c, char *cmd)
{
    int pid = 0, chid, fd = c->fd, k = -1;
    cmd[strcspn(cmd, "\r")] = '\0';
    char *arg = strchr(cmd, ' ');
    if (arg) *arg++ = '\0';                       /* "INJECT_IPC_FLOOD 20": command + argument */
    int have_ctrl = read_channel(CONTROLLER_CH, &pid, &chid) == 0, p = arg ? atoi(arg) : 8;
    for (int i = 0; i < 3; i++) if (!strncmp(cmd, "INJECT_", 7) && !strcmp(cmd + 7, fault_name[i])) k = i;
    const char *err = NULL;

    if (!strcmp(cmd, "PING")) { say(fd, "PONG\n"); return; }
    if (!strcmp(cmd, "GET_PROCS")) { send_procs(fd); return; }
    if (!strcmp(cmd, "STREAM_ON") || !strcmp(cmd, "STREAM_OFF")) c->streaming = !strcmp(cmd, "STREAM_ON");
    else if (!strcmp(cmd, "GET_TELEMETRY")) { send_tail(fd, TELEMETRY_LOG); send_tail(fd, EVENTS_LOG); }
    else if (!strcmp(cmd, "RESET")) fault_on = 0;
    else if (k == -1 && strcmp(cmd, "INJECT_KILL")) err = "unknown command";
    else if (k != HOG && !have_ctrl) err = "controller not running";
    else if (k != -1 && fault_on) err = "another fault is still running";
    else if (k == FLOOD && (p < 1 || p > 63)) err = "priority must be 1-63";

    if (err) { say(fd, "{\"ack\":\"%s\",\"ok\":false,\"error\":\"%s\"}\n", cmd, err); return; }
    if (strncmp(cmd, "INJECT_", 7) != 0) { say(fd, "{\"ack\":\"%s\",\"ok\":true}\n", cmd); return; }
    if (k == HOG) pid = getpid();                 /* the hog threads live in this process */
    int pr = k == HOG ? 25 : k == FLOOD ? p : 0, n = k == HOG ? _syspage_ptr->num_cpu : k == FLOOD ? 8 : 1;
    log_json(EVENTS_LOG, "\"event\":\"fault_injected\",\"fault\":\"%s\",\"pid\":%d,\"prio\":%d", cmd + 7, pid, pr);
    say(fd, "{\"ack\":\"%s\",\"ok\":true,\"pid\":%d,\"prio\":%d}\n", cmd, pid, pr);   /* before a hog starves us */
    if (k == -1) { kill(pid, SIGKILL); return; }
    if (k == FREEZE) kill(pid, SIGSTOP);
    kind = k, prio = pr, target = pid, msgs = 0, workers = (unsigned)n, fault_on = 1;
    for (int i = 0; i < n; i++) {                 /* hog: one per CPU, or the pipeline dodges it */
        pthread_t t;
        if (pthread_create(&t, NULL, worker, NULL) == 0) pthread_detach(t);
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

/*
 * hello_ipc.c - the smallest useful QNX native message-passing demo.
 *
 * One program, two processes:
 *   - The PARENT creates a "channel" (a mailbox that messages arrive at)
 *     and acts as the SERVER: it waits for a message, does a tiny bit of
 *     work, then replies.
 *   - The CHILD (made with fork) "connects" to that channel and acts as the
 *     CLIENT: it sends a message and is BLOCKED (frozen) until the reply
 *     comes back. That send -> receive -> reply handshake is the heart of QNX.
 *
 * The client times every round trip with CLOCK_MONOTONIC (a clock that never
 * jumps backwards) and prints min / average / max in microseconds.
 *
 * Build (inside the QNX SDP container):
 *   qcc -Vgcc_ntoaarch64le -O2 -Wall -o hello_ipc hello_ipc.c
 */
#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <sys/neutrino.h>
#include <sys/netmgr.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#define ROUNDS 1000

struct msg {
    int32_t seq;   /* -1 means "I'm finished, you can stop" */
    int32_t value;
};

static uint64_t now_ns(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000000000ull + (uint64_t)ts.tv_nsec;
}

static int run_client(pid_t server_pid, int chid)
{
    /* Open a connection to channel `chid` inside process `server_pid`
     * on this machine. We get back a connection id ("coid"). */
    int coid = ConnectAttach(ND_LOCAL_NODE, server_pid, chid, _NTO_SIDE_CHANNEL, 0);
    if (coid == -1) { perror("ConnectAttach"); return 1; }

    uint64_t min = UINT64_MAX, max = 0, total = 0;
    for (int i = 0; i < ROUNDS; i++) {
        struct msg out = { .seq = i, .value = i }, in;
        uint64_t t0 = now_ns();
        /* MsgSend blocks us until the server calls MsgReply. */
        if (MsgSend(coid, &out, sizeof out, &in, sizeof in) == -1) {
            perror("MsgSend");
            return 1;
        }
        uint64_t rtt = now_ns() - t0;
        if (in.value != i * 2) { fprintf(stderr, "bad reply\n"); return 1; }
        if (rtt < min) min = rtt;
        if (rtt > max) max = rtt;
        total += rtt;
    }

    struct msg bye = { .seq = -1, .value = 0 };
    MsgSend(coid, &bye, sizeof bye, NULL, 0);
    ConnectDetach(coid);

    printf("[client] %d round trips: min %.1f us, avg %.1f us, max %.1f us\n",
           ROUNDS, min / 1000.0, total / 1000.0 / ROUNDS, max / 1000.0);
    return 0;
}

static void run_server(int chid)
{
    for (;;) {
        struct msg m;
        /* MsgReceive blocks until a message (or a pulse) arrives. */
        int rcvid = MsgReceive(chid, &m, sizeof m, NULL);
        if (rcvid == -1) { perror("MsgReceive"); return; }
        if (rcvid == 0) continue;                 /* a pulse: no reply needed */
        if (m.seq == -1) {                        /* client says goodbye */
            MsgReply(rcvid, EOK, NULL, 0);
            return;
        }
        m.value *= 2;                             /* the "work": double it */
        MsgReply(rcvid, EOK, &m, sizeof m);       /* this unblocks the client */
    }
}

int main(void)
{
    int chid = ChannelCreate(0);
    if (chid == -1) { perror("ChannelCreate"); return 1; }
    printf("[server] pid %d created channel %d\n", getpid(), chid);
    fflush(stdout);   /* so the child doesn't inherit and re-print this line */

    pid_t child = fork();
    if (child == -1) { perror("fork"); return 1; }
    if (child == 0) return run_client(getppid(), chid);   /* in the child */

    run_server(chid);
    int status = 0;
    waitpid(child, &status, 0);
    ChannelDestroy(chid);
    printf("[server] done, client exited with code %d\n", WEXITSTATUS(status));
    return WEXITSTATUS(status);
}

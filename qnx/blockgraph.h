/* blockgraph.h - FaultLab's live Blocking Graph: which thread is SEND- or REPLY-blocked on which
 * process, for every thread on the system, read from /proc by a high-priority sampler thread.
 * Keeps a 30 s flight recorder and runs the HOSTAGE / PRIORITY_INVERSION / DEADLOCK / LONG_BLOCK
 * detectors. Linked into fault_agent; see blockgraph.c. */
#pragma once
#include <sys/types.h>

void  bg_start(int prio, int period_ms);    /* start the sampler (period 0: off) */
void  bg_send_graph(int fd);                /* GET_GRAPH: the latest snapshot, every process */
void  bg_send_history(int fd, int secs);    /* GET_GRAPH_HISTORY: the last secs of the recorder */
pid_t bg_pid_of(const char *name);          /* first process running this executable, or -1 */
int   bg_name_of(pid_t pid, char *name, size_t len);   /* 0, or -1: no such process */
int   bg_receiving(pid_t server);           /* 1: a thread of server is RECEIVE-blocked, 0: none, -1: gone */
int   bg_held_by(pid_t server, pid_t *client, int *tid);   /* threads REPLY-blocked on server, now */
int   bg_thread(pid_t pid, int tid, pid_t *on, unsigned *ms);   /* one thread's state (-1: gone), now */

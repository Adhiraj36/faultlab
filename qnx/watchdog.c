/* watchdog.c - starts the FaultLab processes with QNX's spawnl() and keeps them alive.
 * The controller is guarded by QNX's High Availability Manager (ham) if it runs: HAM starts
 * it and, when it dies, 1) pulses us so we start the clock, 2) restarts it. Without ham we
 * restart it ourselves, like every other process (1 ms waitpid loop). recovery_ms: from the
 * death until the new controller's channel accepts connections. Ctrl-C/SIGTERM stops it all. */
#include <ha/ham.h>
#include <process.h>
#include <signal.h>
#include <sys/wait.h>
#include "faultlab.h"

#define NPROC      4
#define CONTROLLER 1
#define HAM_PULSE  (_PULSE_CODE_MINAVAIL + 1)
static const char *names[NPROC] = { "actuator", "controller", "sensor", "fault_agent" };
static pid_t pids[NPROC];
static volatile sig_atomic_t stopping;

static void on_signal(int sig) { (void)sig; stopping = 1; }
static pid_t spawn(const char *name) { return spawnl(P_NOWAIT, name, name, NULL); }  /* fork+exec */

static pid_t controller_ready(pid_t old)          /* a NEW controller's pid once its channel works */
{
    for (int i = 0; i < 25000; i++, usleep(200)) {    /* up to 5 s */
        int pid, chid, coid;
        if (read_channel(CONTROLLER_CH, &pid, &chid) != 0 || pid == old) continue;
        if ((coid = ConnectAttach(ND_LOCAL_NODE, pid, chid, _NTO_SIDE_CHANNEL, 0)) == -1) continue;
        ConnectDetach(coid);
        return pid;
    }
    return -1;
}

static int ham_guard(int chid)                    /* 1 if HAM now owns the controller */
{
    char cmd[256];
    if (!getcwd(cmd, sizeof cmd - 16) || ham_connect(0) == -1) return 0;   /* no ham running */
    strcat(cmd, "/controller");
    ham_detach_name(0, "controller", 0);          /* left over from an earlier run */
    ham_entity_t *e = ham_attach("controller", 0, -1, cmd, 0);              /* -1: HAM starts it */
    ham_condition_t *c = e ? ham_condition(e, CONDDEATH, "death", HREARMAFTERRESTART) : NULL;
    if (c && ham_action_notify_pulse(c, "clock", 0, getpid(), chid, HAM_PULSE, 0, HREARMAFTERRESTART)
          && ham_action_restart(c, "restart", cmd, HREARMAFTERRESTART)) return 1;   /* run in order */
    ham_detach_name(0, "controller", 0); ham_disconnect(0);
    return 0;
}

int main(int argc, char **argv)
{
    char *slash = strrchr(argv[0], '/');          /* work in our own folder */
    if (argc > 0 && slash) { *slash = '\0'; if (chdir(argv[0]) != 0) { perror("chdir"); return 1; } }
    signal(SIGINT, on_signal);
    signal(SIGTERM, on_signal);
    const char *old[] = { ACTUATOR_CH, CONTROLLER_CH, TELEMETRY_LOG, TELEMETRY_LOG ".1", EVENTS_LOG };
    for (int i = 0; i < 5; i++) unlink(old[i]);   /* leftovers from the last run */

    int chid = ChannelCreate(_NTO_CHF_FIXED_PRIORITY), ham = 0;   /* HAM pulses arrive at prio 253: keep ours */
    for (int i = 0; i < NPROC; i++) {
        if (i != CONTROLLER || !(ham = ham_guard(chid))) pids[i] = spawn(names[i]);
        if (i == CONTROLLER) pids[i] = controller_ready(0);   /* so the sensor's 1st frame works */
    }
    log_json(EVENTS_LOG, "\"event\":\"started\",\"recovery_engine\":\"%s\",\"watchdog_pid\":%d,"
             "\"controller_pid\":%d", ham ? "QNX_HAM" : "WATCHDOG", getpid(), pids[CONTROLLER]);
    say(STDOUT_FILENO, "watchdog: pipeline running, controller guarded by %s\n", ham ? "QNX HAM" : "us");

    while (!stopping) {
        struct _pulse p;
        uint64_t tick = 1000000, t_dead;          /* wait up to 1 ms for HAM's pulse */
        TimerTimeout(CLOCK_MONOTONIC, _NTO_TIMEOUT_RECEIVE, NULL, &tick, NULL);
        int by_ham = MsgReceivePulse(chid, &p, sizeof p, NULL) == 0 && p.code == HAM_PULSE, status = 0, i = 0;
        pid_t dead = by_ham ? pids[CONTROLLER] : waitpid(-1, &status, WNOHANG);
        t_dead = now_ns();                        /* within ~1 ms of the death */
        while (dead > 0 && i < NPROC && pids[i] != dead) i++;
        if (dead <= 0 || i == NPROC || stopping) continue;
        if (!by_ham) pids[i] = spawn(names[i]);
        pid_t back = i == CONTROLLER ? controller_ready(dead) : pids[i];   /* back = ready again */
        double ms = (double)(now_ns() - t_dead) / 1e6;
        if (back > 0) pids[i] = back;
        log_json(EVENTS_LOG, "\"event\":\"%s_restarted\",\"recovery_engine\":\"%s\",\"old_pid\":%d,"
                 "\"new_pid\":%d,\"recovered\":%d,\"recovery_ms\":%.3f",
                 names[i], by_ham ? "QNX_HAM" : "WATCHDOG", dead, back, back > 0, ms);
    }
    if (ham) { ham_detach_name(0, "controller", 0); ham_disconnect(0); }   /* or HAM restarts it */
    for (int i = 0; i < NPROC; i++) { kill(pids[i], SIGCONT); kill(pids[i], SIGTERM); }
    while (wait(NULL) > 0) {}
    log_json(EVENTS_LOG, "\"event\":\"stopped\"");
    return 0;
}

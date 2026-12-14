/* sensor.c - start of the pipeline. Every 20 ms: MsgSend a frame to the controller, then log
 * one JSON line: rtt_us (round trip), jitter_us (how late we woke), deadline_missed (not done
 * 10 ms after it was due), dropped (slots skipped by an overrun) and state: OK | DEGRADED (late)
 * | STALLED (no reply in 50 ms: controller frozen) | RECOVERING (no controller: restarting).
 * QNX: TimerTimeout() bounds the blocking MsgSend(), so a frozen controller can't freeze us.
 * We run SCHED_FIFO 15; our priority travels with each message, so servers serve us first. */
#include "faultlab.h"

#define PERIOD_NS   20000000ull
#define DEADLINE_NS 10000000ull
#define TIMEOUT_NS  50000000ull
#define MAX_LINES   500                           /* then rotate the log to .1 */

int main(void)
{
    int coid = -1, lines = 0;
    uint64_t release = now_ns();                  /* when the current frame is due */
    struct sched_param sp = { .sched_priority = 15 };   /* above the flood (8), below the hog (25) */
    SchedSet(0, 0, SCHED_FIFO, &sp);              /* QNX kernel call: this thread -> FIFO 15 */

    for (uint32_t seq = 1;; seq++) {
        release += PERIOD_NS;
        struct timespec due = { (time_t)(release / 1000000000ull), (long)(release % 1000000000ull) };
        clock_nanosleep(CLOCK_MONOTONIC, TIMER_ABSTIME, &due, NULL);

        uint64_t t0 = now_ns();
        const char *state = "RECOVERING";
        struct reply r = { 0, 0, 0 };
        if (coid == -1) coid = connect_channel(CONTROLLER_CH);
        if (coid != -1) {
            struct frame f = { seq, (int32_t)(seq % 1000), t0 };
            uint64_t timeout = TIMEOUT_NS;
            TimerTimeout(CLOCK_MONOTONIC, _NTO_TIMEOUT_SEND | _NTO_TIMEOUT_REPLY, NULL, &timeout, NULL);
            if (MsgSend(coid, &f, sizeof f, &r, sizeof r) != -1) state = "OK";
            else if (errno == ETIMEDOUT) state = "STALLED";
            else { ConnectDetach(coid); coid = -1; }   /* controller died */
        }
        uint64_t t1 = now_ns();
        uint64_t dropped = t1 > release + PERIOD_NS ? (t1 - release) / PERIOD_NS : 0;
        int missed = strcmp(state, "OK") || r.status || t1 - release > DEADLINE_NS;
        if (missed && !strcmp(state, "OK")) state = "DEGRADED";
        unsigned long long rtt_us = strcmp(state, "RECOVERING") ? (t1 - t0) / 1000 : 0;

        log_json(TELEMETRY_LOG, "\"seq\":%u,\"rtt_us\":%llu,\"ctrl_us\":%u,\"jitter_us\":%llu,"
                 "\"deadline_missed\":%d,\"dropped\":%llu,\"state\":\"%s\"", seq, rtt_us, r.ctrl_us,
                 (unsigned long long)(t0 - release) / 1000, missed, (unsigned long long)dropped, state);
        if (++lines >= MAX_LINES) { rename(TELEMETRY_LOG, TELEMETRY_LOG ".1"); lines = 0; }
        release += dropped * PERIOD_NS;           /* skip the slots we overran */
        seq += (uint32_t)dropped;
    }
}

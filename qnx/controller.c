/* controller.c - middle of the pipeline (the "brain"). It connects to the actuator FIRST, then
 * publishes its own channel, so once /tmp/controller.ch works it is fully ready (the watchdog
 * relies on that). Per sensor frame: compute a command, MsgSend it to the actuator, reply.
 * A CTRL_CHFLAGS pulse moves it to a new channel with other flags, without a restart:
 * _NTO_CHF_UNBLOCK (INJECT_HOSTAGE) or _NTO_CHF_FIXED_PRIORITY (INJECT_INVERSION). */
#include "faultlab.h"

static int rechannel(int old, int flags)          /* the new channel, published; the old one goes */
{
    int chid = ChannelCreate((unsigned)flags);
    if (chid == -1) return old;
    publish_channel(CONTROLLER_CH, chid);
    ChannelDestroy(old);                          /* its clients get an error and reconnect */
    log_json(EVENTS_LOG, "\"event\":\"controller_channel\",\"pid\":%d,\"chid\":%d,\"flags\":\"%s\"", getpid(), chid,
             flags == _NTO_CHF_UNBLOCK ? "_NTO_CHF_UNBLOCK" : flags == _NTO_CHF_FIXED_PRIORITY ? "_NTO_CHF_FIXED_PRIORITY" : "0");
    return chid;
}

int main(void)
{
    int act;
    while ((act = connect_channel(ACTUATOR_CH)) == -1) usleep(1000);   /* actuator not up yet */
    int chid = ChannelCreate(0);
    if (chid == -1) { perror("ChannelCreate"); return 1; }
    publish_channel(CONTROLLER_CH, chid);

    for (;;) {
        union { struct frame f; struct _pulse p; } m;
        int rcvid = MsgReceive(chid, &m, sizeof m, NULL);
        if (rcvid == 0 && m.p.code == CTRL_CHFLAGS) chid = rechannel(chid, m.p.value.sival_int);
        /* With _NTO_CHF_UNBLOCK, a client whose timeout fired is held until we answer this pulse.
         * (We reply before we receive again, so by now it already has its answer: a no-op.) */
        if (rcvid == 0 && (m.p.code == _PULSE_CODE_UNBLOCK || m.p.code == _PULSE_CODE_UNBLOCK_TIMER))
            MsgError(m.p.value.sival_int, ETIMEDOUT);
        if (rcvid <= 0) continue;                 /* error or pulse: nobody to reply to */
        struct frame f = m.f;
        uint64_t t0 = now_ns();
        f.value = (500 - f.value) / 2;            /* proportional control toward setpoint 500 */
        if (act == -1) act = connect_channel(ACTUATOR_CH);
        if (act != -1 && MsgSend(act, &f, sizeof f, NULL, 0) == -1) {
            ConnectDetach(act);                   /* actuator died: reconnect next frame */
            act = -1;
        }
        struct reply r = { f.seq, (uint32_t)((now_ns() - t0) / 1000), act == -1 };
        MsgReply(rcvid, EOK, &r, sizeof r);
    }
}

/* controller.c - middle of the pipeline (the "brain"). It connects to the actuator FIRST, then
 * publishes its own channel, so once /tmp/controller.ch works it is fully ready (the watchdog
 * relies on that). Per sensor frame: compute a command, MsgSend it to the actuator, reply. */
#include "faultlab.h"

int main(void)
{
    int act;
    while ((act = connect_channel(ACTUATOR_CH)) == -1) usleep(1000);   /* actuator not up yet */
    int chid = ChannelCreate(0);
    if (chid == -1) { perror("ChannelCreate"); return 1; }
    publish_channel(CONTROLLER_CH, chid);

    for (;;) {
        struct frame f;
        int rcvid = MsgReceive(chid, &f, sizeof f, NULL);
        if (rcvid <= 0) continue;                 /* error or pulse: nobody to reply to */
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

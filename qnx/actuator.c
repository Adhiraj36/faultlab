/* actuator.c - end of the pipeline (the "motor"). Receives a command from the
 * controller, spends ~50 us "actuating" (a busy-wait, like hardware I/O), replies. */
#include "faultlab.h"

int main(void)
{
    int chid = ChannelCreate(0);
    if (chid == -1) { perror("ChannelCreate"); return 1; }
    publish_channel(ACTUATOR_CH, chid);

    for (;;) {
        struct frame f;
        int rcvid = MsgReceive(chid, &f, sizeof f, NULL);
        if (rcvid <= 0) continue;                 /* error or pulse: nobody to reply to */
        uint64_t done = now_ns() + 50000;         /* ~50 us of "actuation" */
        while (now_ns() < done) {}
        MsgReply(rcvid, EOK, NULL, 0);
    }
}

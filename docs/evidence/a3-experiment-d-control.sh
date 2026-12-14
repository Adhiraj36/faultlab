#!/usr/bin/env bash
# a3-experiment-d-control.sh - the control experiment for the codelab's Module 5, Experiment D.
#
# Question: in D (controller -F, CPU hog at prio 12) the sensor's 10 ms TimerTimeout did not free it
# for ~2 s while it was REPLY-blocked on a READY prio-10 controller. Is that because the sensor was
# REPLY-blocked, or does the timeout not fire at all while a prio-12 hog holds both CPUs?
# Control: hog at 12 while the controller is SIGSTOPped, so the sensor is SEND-blocked.
#
# Uses the codelab's own step 2/step 4 programs (10 ms timeout sensor, chaos hog), built from a clone
# at $CODELAB (default ~/codelab-A), run on the FaultLab VM. Stop the FaultLab backend first
# (./backend.sh stop): the codelab programs have the same names.
#   D  controller -F, hog 12                       (reproduces Experiment D)
#   E  controller normal + SIGSTOP, hog 12          (control: sensor SEND-blocked during the hog)
#   F  controller normal + SIGSTOP, no hog          (baseline: what a working timeout looks like)
set -euo pipefail
CODELAB="${CODELAB:-$HOME/codelab-A}"
PORT="${FAULTLAB_SSH_PORT:-2222}"
SSH=(-p "$PORT" -i "$HOME/.ssh/faultlab_qnx" -o ConnectTimeout=10)
COPYFILE_DISABLE=1 tar -C "$CODELAB" --exclude=vm --exclude=.git --exclude=build -cf - . |
    docker exec -i qnx-sdp bash -c 'rm -rf /tmp/expd && mkdir /tmp/expd && tar --warning=no-unknown-keyword -C /tmp/expd -xf -'
docker exec qnx-sdp bash -c 'source /root/qnx800/qnxsdp-env.sh >/dev/null && make -s -C /tmp/expd/step4-chaos-verification'
rm -rf /tmp/expd-build && docker cp qnx-sdp:/tmp/expd/step4-chaos-verification/build /tmp/expd-build
ssh "${SSH[@]}" root@localhost 'mkdir -p /data/home/root/expd'
scp -q -P "$PORT" -i "$HOME/.ssh/faultlab_qnx" /tmp/expd-build/* root@localhost:/data/home/root/expd/
ssh "${SSH[@]}" root@localhost 'cd /data/home/root/expd && sh -s' <<'QNX'
uname -a
scenario() {    # scenario "<title>" "<controller options>" "<freeze: yes|no>" "<hog prio or empty>"
    echo "=== $1"
    ./actuator & A=$!
    ./controller $2 & C=$!
    sleep 0.5
    ./sensor 4 & S=$!
    on -p 40f sh -c 'sleep 1.5; echo "--- pidin at t = 1.5 s, from prio 40"
        pidin -F "%a %b %N %p %J %B" | grep -E "pid tid|sensor|controller|actuator|chaos"' &
    sleep 1
    [ "$3" = yes ] && kill -STOP $C && echo "[control] t = 1 s: SIGSTOP controller"
    if [ -n "$4" ]; then echo "[control] t = 1 s: chaos hog $4"; ./chaos hog $4; else sleep 2; fi
    [ "$3" = yes ] && kill -CONT $C && echo "[control] t = 3 s: SIGCONT controller"
    wait $S
    kill $C $A; wait $C $A 2>/dev/null
}
scenario "D. CPU hog at prio 12, inheritance OFF (controller -F)"      "-F" no  12
scenario "E. CONTROL: controller SIGSTOPped + CPU hog at prio 12"      ""   yes 12
scenario "F. BASELINE: controller SIGSTOPped, no hog"                  ""   yes ""
QNX

#!/usr/bin/env bash
# backend.sh - control the FaultLab programs inside the running QNX VM.
#
#   ./backend.sh start            start QNX's HAM, then the watchdog (it starts the rest;
#                                 HAM guards the controller)
#   ./backend.sh start --no-ham   same, but without HAM: the watchdog restarts the controller
#   ./backend.sh stop             stop the watchdog, everything it started, and HAM
#   ./backend.sh status           list the running FaultLab processes
#   ./backend.sh logs             show the watchdog log, recent events and telemetry
set -euo pipefail

DIR=/data/home/root/faultlab
qnx() {
    ssh -p "${FAULTLAB_SSH_PORT:-2222}" -i "$HOME/.ssh/faultlab_qnx" -o StrictHostKeyChecking=accept-new \
        -o ConnectTimeout=10 root@localhost "$@"
}
status() { qnx 'pidin -f an | grep -E "ham|watchdog|actuator|controller|sensor|fault_agent|server-monitor" || echo "(not running)"'; }

case "${1:-}" in
    start)
        if [ "${2:-}" != "--no-ham" ]; then
            # ham needs libham.so.2, which deploy.sh put next to it. /proc/ham appears
            # once HAM is ready to accept entities.
            qnx "cd $DIR || exit 1; [ -e /proc/ham ] || LD_LIBRARY_PATH=$DIR nohup ./ham > /tmp/ham.log 2>&1 < /dev/null &
                 for i in 1 2 3 4 5 6 7 8 9 10; do [ -e /proc/ham ] && break; sleep 0.2; done"
        fi
        # "cd ...;" not "cd ... &&": otherwise the "&" would background the
        # whole group and the ssh session would never close.
        qnx "cd $DIR || exit 1; nohup ./watchdog > /tmp/watchdog.log 2>&1 < /dev/null &"
        sleep 2
        status
        qnx 'head -1 /tmp/faultlab_events.jsonl' ;;
    stop)
        # The watchdog detaches the controller from HAM and stops its children on SIGTERM.
        qnx "slay -f -Q watchdog || true; sleep 0.5
             [ -e /proc/ham ] && LD_LIBRARY_PATH=$DIR $DIR/hamctrl -stop
             for p in controller actuator sensor fault_agent server-monitor ham; do slay -f -Q -s KILL \$p 2>/dev/null; done; true"
        sleep 1
        status ;;
    status)
        status ;;
    logs)
        qnx 'echo "== /tmp/watchdog.log"; cat /tmp/watchdog.log
             echo "== events";    cat /tmp/faultlab_events.jsonl
             echo "== telemetry (last 5)"; tail -5 /tmp/faultlab_telemetry.jsonl' ;;
    *)
        echo "usage: $0 start [--no-ham] | stop | status | logs"; exit 1 ;;
esac

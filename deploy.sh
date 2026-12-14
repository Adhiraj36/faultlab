#!/usr/bin/env bash
# deploy.sh - copy the built QNX programs into the running QNX VM.
#
#   ./deploy.sh              copy everything in qnx/build/ into the VM
#   ./deploy.sh hello_ipc    copy, then run hello_ipc and show its output here
#
# Files land in /data/home/root/faultlab inside QNX (a folder that survives reboots).
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
DEST=/data/home/root/faultlab
SSH_OPTS=(-i "$HOME/.ssh/faultlab_qnx" -o StrictHostKeyChecking=accept-new -o ConnectTimeout=10)

ssh -p 2222 "${SSH_OPTS[@]}" root@localhost "mkdir -p $DEST"
# QNX won't overwrite a program that is running, so stop the backend first.
if ssh -p 2222 "${SSH_OPTS[@]}" root@localhost 'pidin -f an | grep -q -E "watchdog|/ham"'; then
    echo "Stopping the running backend first..."
    "$HERE/backend.sh" stop >/dev/null
fi
scp -P 2222 -q "${SSH_OPTS[@]}" "$HERE"/qnx/build/* "root@localhost:$DEST/"
echo "Copied qnx/build/* to $DEST on the QNX VM."

if [ $# -gt 0 ]; then
    echo "--- running $* on QNX ---"
    ssh -p 2222 "${SSH_OPTS[@]}" root@localhost "cd $DEST && ./$*"
fi

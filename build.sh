#!/usr/bin/env bash
# build.sh - compile the QNX C programs for 64-bit ARM (aarch64le) into qnx/build/.
#
# Uses qcc on this machine if it is on PATH (Linux: source ~/qnx800/qnxsdp-env.sh first).
# Otherwise (macOS) it uses the QNX SDP inside a Docker container: copies qnx/ in, runs
# make there, copies qnx/build/ back. Same logic as the codelab's scripts/qnx.sh.
# Either way it also ships QNX's HAM (ham, hamctrl, libham.so.2) and server-monitor from the SDP.
#
#   QNX_CONTAINER   the SDP container (default qnx-sdp)   QNX_SDP  its SDP folder (default /root/qnx800)
set -euo pipefail

CONTAINER="${QNX_CONTAINER:-qnx-sdp}"
HERE="$(cd "$(dirname "$0")" && pwd)"
# QNX's High Availability Manager and server-monitor are not in the VM image: ship them with our programs.
SHIP='cp $QNX_TARGET/aarch64le/usr/sbin/ham $QNX_TARGET/aarch64le/usr/sbin/hamctrl \
         $QNX_TARGET/aarch64le/usr/lib/libham.so.2 $QNX_TARGET/aarch64le/sbin/server-monitor build/'

if command -v qcc >/dev/null; then
    echo "Building with the local qcc ($(command -v qcc))"
    (cd "$HERE/qnx" && rm -rf build && make && eval "$SHIP")
else
    echo "qcc not on PATH: building in the Docker container $CONTAINER"
    docker start "$CONTAINER" >/dev/null                  # no-op if already running
    docker exec "$CONTAINER" bash -c 'rm -rf /work/qnx && mkdir -p /work/qnx'
    docker cp "$HERE/qnx/." "$CONTAINER:/work/qnx/"
    docker exec "$CONTAINER" bash -c "
      set -e
      source ${QNX_SDP:-/root/qnx800}/qnxsdp-env.sh >/dev/null
      cd /work/qnx && rm -rf build && make
      $SHIP"
    rm -rf "$HERE/qnx/build"
    docker cp "$CONTAINER:/work/qnx/build" "$HERE/qnx/build"
fi
echo "Built programs (in qnx/build/):"
ls -l "$HERE/qnx/build"

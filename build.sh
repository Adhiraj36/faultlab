#!/usr/bin/env bash
# build.sh - compile the QNX C programs from your Mac.
#
# The QNX compiler (qcc) only runs on Linux, so it lives inside the Docker
# container. This script:
#   1. copies qnx/ (your C code) into the container,
#   2. runs `make` there with the QNX tools switched on,
#   3. copies the finished aarch64 programs back to qnx/build/ on your Mac,
#      together with QNX's HAM (ham, hamctrl, libham.so.2) from the SDP.
set -euo pipefail

CONTAINER="${QNX_CONTAINER:-qnx-sdp}"
HERE="$(cd "$(dirname "$0")" && pwd)"

docker start "$CONTAINER" >/dev/null                  # no-op if already running
docker exec "$CONTAINER" bash -c 'rm -rf /work/qnx && mkdir -p /work/qnx'
docker cp "$HERE/qnx/." "$CONTAINER:/work/qnx/"
docker exec "$CONTAINER" bash -c '
  set -e
  source /root/qnx800/qnxsdp-env.sh >/dev/null
  cd /work/qnx && rm -rf build && make
  # QNX'"'"'s High Availability Manager is not in the VM image: ship it with our programs.
  cp $QNX_TARGET/aarch64le/usr/sbin/ham $QNX_TARGET/aarch64le/usr/sbin/hamctrl \
     $QNX_TARGET/aarch64le/usr/lib/libham.so.2 build/'

rm -rf "$HERE/qnx/build"
docker cp "$CONTAINER:/work/qnx/build" "$HERE/qnx/build"
echo "Built programs (in qnx/build/):"
ls -l "$HERE/qnx/build"

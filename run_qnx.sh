#!/usr/bin/env bash
# run_qnx.sh - boot the QNX 8.0 (64-bit ARM) virtual machine on this Mac.
#
#   ./run_qnx.sh           boot with the QNX console in this terminal
#                          (quit QEMU with: Ctrl-A, then X)
#   ./run_qnx.sh --bg      boot in the background; console goes to vm/console.log
#   ./run_qnx.sh --stop    stop a background VM
#
# Port forwarding (only reachable from this Mac, not from your network):
#   localhost:2222 on the Mac  ->  port 22   inside QNX (SSH login; FAULTLAB_SSH_PORT=... to change)
#   localhost:9090 on the Mac  ->  port 9090 inside QNX (FaultLab fault agent)
#
# Log in:  ssh -p 2222 -i ~/.ssh/faultlab_qnx root@localhost
#
# Why software emulation (tcg) and not Apple's hardware virtualization (hvf)?
# Tested: QNX's boot code touches virtual hardware with CPU instructions that
# hvf can't hand over to QEMU, so it crashes with "Assertion failed: (isv)".
# tcg boots QNX in about 8 seconds, which is plenty fast.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
VM="$HERE/vm"
SSH_PORT="${FAULTLAB_SSH_PORT:-2222}"         # deploy.sh and backend.sh read the same variable
PIDFILE="$VM/qemu.pid"

if [ "${1:-}" = "--stop" ]; then
    if [ -f "$PIDFILE" ] && kill "$(cat "$PIDFILE")" 2>/dev/null; then
        echo "QNX VM stopped."
    else
        echo "No background QNX VM is running."
    fi
    rm -f "$PIDFILE"
    exit 0
fi

for f in ifs.bin disk-qemu.img; do
    [ -f "$VM/$f" ] || { echo "Missing $VM/$f - build the image first."; exit 1; }
done
if [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null; then
    echo "The QNX VM is already running (pid $(cat "$PIDFILE")). Use --stop first."
    exit 1
fi

args=(
    # virt-8.2 + Cortex-A57 matches mkqnximage's own presets. (QEMU 11 removed
    # virt-4.2, mkqnximage's default, so we use the newer machine version.)
    -machine virt-8.2 -accel tcg -cpu cortex-a57 -smp 2 -m 1G
    # The disk MUST be the first virtio device: QNX's disk driver expects it
    # at a fixed address (smem=0xa003e00, irq=79), which is QEMU's first slot.
    -drive "file=$VM/disk-qemu.img,format=raw,if=none,id=drv0"
    -device virtio-blk-device,drive=drv0
    -netdev "user,id=net0,hostfwd=tcp:127.0.0.1:$SSH_PORT-:22,hostfwd=tcp:127.0.0.1:9090-:9090"
    -device virtio-net-device,netdev=net0
    -object rng-random,filename=/dev/urandom,id=rng0
    -device virtio-rng-device,rng=rng0
    -kernel "$VM/ifs.bin"
    -pidfile "$PIDFILE"
)

if [ "${1:-}" = "--bg" ]; then
    rm -f "$VM/console.log"
    qemu-system-aarch64 "${args[@]}" -display none -monitor none \
        -serial "file:$VM/console.log" -daemonize
    echo "QNX VM booting in the background (console: vm/console.log)."
    echo "SSH in about 30-60 s:  ssh -p $SSH_PORT -i ~/.ssh/faultlab_qnx root@localhost"
else
    echo "Booting QNX... (quit with Ctrl-A, then X)"
    qemu-system-aarch64 "${args[@]}" -nographic -serial mon:stdio
    rm -f "$PIDFILE"
fi

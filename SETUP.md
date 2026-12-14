# FaultLab: setup log (QNX 8.0 on an Apple Silicon Mac)

These are the exact steps that took us from nothing to a QNX 8.0 program running
in QEMU on an M3 Mac. They're the raw material for the companion tutorial,
[qnx8-self-healing-ipc-codelab](https://github.com/Adhiraj36/qnx8-self-healing-ipc-codelab).
Replace `<MYQNX_EMAIL>` and `<MYQNX_PASSWORD>` with your myQNX login.

## The big picture

```
Mac (Apple Silicon)                        Docker container "qnx-sdp" (x86_64 Ubuntu 22.04)
-------------------                        ------------------------------------------------
run_qnx.sh  -> QEMU -> QNX 8.0 (ARM64)     QNX SDP 8.0: compiler (qcc) + mkqnximage
build.sh    ------------------------------>  compiles qnx/*.c for aarch64le
deploy.sh   -> ssh/scp on localhost:2222 -> copies programs into the running QNX VM
```

## 1. Activate the license and install the SDP (inside the container)

```bash
QSC=/root/qnx-sc/qnxsoftwarecenter/qnxsoftwarecenter_clt
CREDS=(-myqnx.user "<MYQNX_EMAIL>" -myqnx.password "<MYQNX_PASSWORD>")

# This CLI version calls the flag -addLicenseKey (the error text mentions -activateLicenseKey).
$QSC "${CREDS[@]}" -addLicenseKey <YOUR_QNX_LICENSE_KEY>
$QSC "${CREDS[@]}" -listLicenseKeys          # should say: Activated

$QSC "${CREDS[@]}" -mirrorBaseline qnx800 -installBaseline com.qnx.qnx800 -destination /root/qnx800

# The base SDP has no QEMU ARM64 boot program or virtio disk driver, so add them:
$QSC "${CREDS[@]}" -destination /root/qnx800 \
     -installPackage com.qnx.qnx800.target.qemuvirt,com.qnx.qnx800.target.driver.virtio.devb

source /root/qnx800/qnxsdp-env.sh && qcc -V    # must list 12.2.0,gcc_ntoaarch64le
```

Note: the prebuilt "QEMU Quick Start Target Image" (`com.qnx.qnx800.quickstart.qemu`)
is x86_64-only and needs Linux KVM, so it can't run natively on Apple Silicon. We build
our own ARM64 image with `mkqnximage` instead.

## 2. Build the QNX ARM64 VM image (inside the container)

```bash
mkdir -p /work/vm && cd /work/vm
# (copy ~/.ssh/faultlab_qnx.pub to /work/keys/ first: docker cp ... )
mkqnximage --noprompt --type=qemu --arch=aarch64le --hostname=faultlab \
           --ssh-ident=/work/keys/faultlab_qnx.pub --data-size=256 --build
```

Then on the Mac:

```bash
docker cp qnx-sdp:/work/vm/output/ifs.bin    ~/faultlab/vm/ifs.bin
docker cp qnx-sdp:/work/vm/output/disk-qemu  ~/faultlab/vm/disk-qemu.img
```

## 3. Gotchas we hit on macOS + Homebrew QEMU 11

| Problem | Fix |
|---|---|
| `unsupported machine type: "virt-4.2"` (mkqnximage's default) | QEMU 11 removed it; use `-machine virt-8.2` (also an mkqnximage preset) |
| `-accel hvf` crashes: `Assertion failed: (isv)` | Apple's hypervisor can't handle how QNX's boot code accesses devices. Use `-accel tcg` (boots in ~8 s) |
| mkqnximage's bridge networking is Linux-only | QEMU user networking + `hostfwd` for ports 2222→22 and 9090→9090 |
| Disk not found at boot | The virtio disk must be the **first** virtio device on the QEMU command line (driver expects `smem=0xa003e00,irq=79`) |

## 4. Daily loop (on the Mac)

```bash
cd ~/faultlab
./run_qnx.sh --bg          # boot QNX in the background (or ./run_qnx.sh for a live console)
./build.sh                 # compile qnx/*.c with the QNX compiler in the container
./deploy.sh hello_ipc      # copy into QNX and run it
ssh -p 2222 -i ~/.ssh/faultlab_qnx root@localhost   # poke around inside QNX
./run_qnx.sh --stop        # shut the VM down
```

First verified result (2026-12-10, TCG, 2 × Cortex-A57):
`[client] 1000 round trips: min 59.0 us, avg 72.1 us, max 204.0 us`

## 5. The FaultLab backend (qnx/; first version, 438 lines of C, see section 6 for the current one)

```
watchdog ──fork/execv──► actuator, controller, sensor, fault_agent   (restarts any that die)
sensor ──MsgSend every 20 ms──► controller ──MsgSend──► actuator      (QNX native IPC)
fault_agent: TCP :9090  ◄── Mac (localhost:9090 is forwarded by QEMU)
logs: /tmp/faultlab_telemetry.jsonl (+ .1 rotation), /tmp/faultlab_events.jsonl
```

Daily loop:

```bash
./run_qnx.sh --bg       # boot QNX
./backend.sh stop       # (if running) QNX won't overwrite a running program
./build.sh && ./deploy.sh
./backend.sh start      # starts the watchdog, which starts everything else
python3 smoke_test.py   # injects every fault, prints PASS/FAIL
./backend.sh logs       # watchdog log + events + last telemetry
```

Protocol (one command per line on port 9090): `PING`, `STREAM_ON`, `STREAM_OFF`,
`GET_TELEMETRY`, `INJECT_KILL`, `INJECT_FREEZE` (2.5 s), `INJECT_CPU_HOG` (2 s), `RESET`.
Replies are JSON `{"ack":"<CMD>","ok":true|false,...}` (PING replies `PONG`).

Lessons learned while building it:
- `MsgSend` to a SIGSTOPped server blocks forever; `TimerTimeout(_NTO_TIMEOUT_SEND|_NTO_TIMEOUT_REPLY)` bounds it (sensor reports `STALLED`).
- One hog thread is invisible on a 2-CPU VM; the agent starts one per CPU (`_syspage_ptr->num_cpu`).
- Measure deadlines from the frame's *scheduled* time, or a starved sensor looks healthy; count skipped slots (`dropped`).
- QNX `dprintf()` writes piece by piece; lines from several processes interleave. Format into a buffer and `write()` once.
- In `ssh host 'cd dir && cmd &'` the `&` backgrounds the whole group and ssh never returns; use `cd dir; cmd &`.

First verified results (2026-12-11, TCG, 2 × Cortex-A57): baseline 0 misses, avg RTT ≈ 0.6 ms;
INJECT_KILL recovery 33–47 ms; INJECT_FREEZE → ~41 STALLED frames, back to OK after SIGCONT;
INJECT_CPU_HOG → ~101 missed deadlines (2 s starvation), back to OK.

## 6. Upgrades: QNX HAM, priority-ordered IPC flood, /proc inspector, dashboard

Still **449 lines of C** in total (`wc -l qnx/*.c qnx/faultlab.h`, hello_ipc.c excluded, comments included).

```
ham (QNX High Availability Manager) ──owns──► controller   (starts it, restarts it on death)
watchdog ──spawnl()──► actuator, sensor, fault_agent        (and the controller too if ham isn't running)
sensor: SCHED_FIFO 15 ──MsgSend──► controller (runs at its client's priority) ──► actuator
fault_agent :9090 ◄── dashboard/bridge.mjs (ws :8080) ◄── React dashboard (http://127.0.0.1:5173)
```

### What was added, and the QNX feature behind each

| Feature | QNX mechanism | Where |
|---|---|---|
| HAM restarts the controller | `ham_attach(-1)` + `ham_condition(CONDDEATH)` + two actions run in order: `ham_action_notify_pulse` (starts our clock), `ham_action_restart` | watchdog.c `ham_guard()` |
| Fallback when ham isn't running | `spawnl(P_NOWAIT)` + `waitpid(WNOHANG)`; events say `"recovery_engine":"WATCHDOG"` | watchdog.c |
| `INJECT_IPC_FLOOD [p]` | 8 `SCHED_RR` prio-p threads `MsgSend` to the controller for 2 s. QNX queues senders by priority and the server runs at its client's priority, so the FIFO-15 sensor still goes first | fault_agent.c `worker()` |
| `GET_PROCS` | `devctl(DCMD_PROC_TIDSTATUS)` on `/proc/<pid>/ctl` for every thread: policy, priority right now, state | fault_agent.c `send_procs()` |
| Sensor priority | `SchedSet(0, 0, SCHED_FIFO, 15)` kernel call | sensor.c |

New protocol: `INJECT_IPC_FLOOD` (prio 8) or `INJECT_IPC_FLOOD 20` (above the sensor: shows what priority
ordering protects), `GET_PROCS`. Only one hog/flood/freeze runs at a time; `RESET` ends any of them.
Events: `fault_injected` / `fault_cleared` (with `prio`, and `msgs` for the flood), `<process>_restarted`
with `recovery_engine`, `recovery_ms`, `old_pid`, `new_pid`.

HAM isn't in the default VM image. It's the SDP package `com.qnx.qnx800.target.os_services.ham`
(installed with `-installPackage`, which needs the myQNX login). `build.sh` copies `ham`, `hamctrl`
and `libham.so.2` from the SDP into `qnx/build/`, so `deploy.sh` ships them. The watchdog links
`libham.a` statically.

### Daily loop now

```bash
./run_qnx.sh --bg                # boot QNX
./build.sh && ./deploy.sh        # deploy.sh stops a running backend first
./backend.sh start               # starts ham, then the watchdog (--no-ham: watchdog-only fallback)
python3 smoke_test.py            # 13 checks, incl. GET_PROCS and both IPC floods
cd dashboard && npm start        # bridge on ws://localhost:8080 + dashboard on http://127.0.0.1:5173
```

(First time only: `cd dashboard && npm install`.)

### More lessons learned

- **Pulses carry a priority too.** HAM pulses the watchdog at priority 253, and a thread that receives a
  pulse takes on that priority. The watchdog then sat at 253 (spotted in the dashboard's process table).
  Fix: `ChannelCreate(_NTO_CHF_FIXED_PRIORITY)`.
- `pidin -f a` prints only pids; `-f an` adds names.
- The flood shows priority inheritance live: while serving the flood, `GET_PROCS` shows the controller at 8;
  20 ms later it's back at 15 for the sensor.

### Verified results (2026-12-12, TCG, 2 × Cortex-A57)

- Smoke test: 13/13 PASS.
  - Baseline RTT is about 0.3 ms (it was 0.6 ms before the sensor ran at FIFO 15).
  - HAM recovery takes 16–35 ms; the watchdog fallback takes 12 ms.
- `INJECT_IPC_FLOOD` (prio 8): about 12,500 messages through the controller in 2 s, with **0** sensor misses and a max RTT of about 1 ms.
- `INJECT_IPC_FLOOD 20`: 33 STALLED frames and about 100 misses. This is the contrast that shows priority ordering at work.
- Dashboard Resilience Suite (30 s): **100/100 PASS**, 12/12 checks.
  - HAM recovery 16.9 ms.
  - The stall was detected 62 ms after SIGSTOP.
  - The flood pushed 11,908 messages with 0 misses.
  - With the flood priority set to 20 the suite reports **85/100 FAIL**, as it should.


# FaultLab

**Active Chaos Engineering & Automated CI Resilience Verification for QNX 8.0 High Availability Manager (HAM).**

**QNX OS 8.0 (SDP 8.0) · Target: QEMU virt aarch64le (TCG), 2× Cortex-A57 · Toolchain: qcc 12.2.0 -Vgcc_ntoaarch64le · Host: macOS (SDP in an x86_64 Ubuntu 22.04 Docker container) or Linux x86_64**

FaultLab runs a small real-time pipeline on QNX 8.0 and attacks it on purpose. The pipeline is a 50 Hz `SCHED_FIFO` sensor, a controller and an actuator, all talking over QNX native message passing. FaultLab kills the controller, freezes it, starves the CPU and floods the controller's channel, at the moment and priority you choose. It then measures what QNX did about each fault: how fast HAM brought the controller back, whether the sensor's deadlines held, and which priority each thread ran at, read live from `/proc`. Every run ends in a PASS/FAIL verdict that a person can read or a script can act on.

![FaultLab dashboard after a 30 s Resilience Suite run: 100/100 PASS, HAM recovery 16.93 ms](docs/dashboard-suite-pass.png)

<sub>The dashboard after its 30 s Resilience Suite: **100/100 PASS**, 12/12 checks. The controller was SIGKILLed and back in 16.93 ms (restarted by QNX HAM), then frozen and flooded. Bottom left: every QNX thread's live priority. The controller and actuator are running at the sensor's priority, 15.</sub>

| | |
|---|---|
| Target | QNX SDP 8.0, ARM64 (`aarch64le`), QEMU `virt`, 2 × Cortex-A57 |
| QNX code | 449 lines of C in [`qnx/`](qnx/): sensor, controller, actuator, watchdog, fault agent (plus the `hello_ipc.c` demo) |
| Dashboard | React + Vite in [`dashboard/`](dashboard/), talks to QNX through a WebSocket↔TCP bridge |
| CI gate | [`smoke_test.py`](smoke_test.py): 13 checks, exit code 0 only if all pass |
| Companion tutorial | [qnx8-self-healing-ipc-codelab](https://github.com/Adhiraj36/qnx8-self-healing-ipc-codelab): the same techniques, step by step |

---

## Why FaultLab, when QNX already has the System Profiler?

The Momentics IDE's **System Profiler** is the right tool for understanding a timing problem. It shows a kernel event trace captured from the instrumented kernel: every message, every thread state change, every interrupt, on a timeline you can zoom into. But it's an observer, used after the fact. It shows you what happened during a capture. It doesn't create the conditions that cause the problem, and a person has to read the timeline to decide whether something is wrong.

FaultLab covers the other half:

| | System Profiler | FaultLab |
|---|---|---|
| What it does | records and visualizes kernel event traces | injects faults into a running system and measures the response |
| When | after a capture, while someone analyzes it | during the run, on demand or as a scripted suite |
| Output | a timeline for a human to interpret | a score, per-check PASS/FAIL, JSON/Markdown audit report, process exit code |
| Answers | *why* did this timing go wrong? | *does* the system still meet its resilience requirements after this change? |

They work well together. When FaultLab's verdict turns from PASS to FAIL after a code change, capture a trace of the failing scenario and open it in System Profiler to see why.

> **Engineering note: emulator timing vs. hardware SLAs.** Every number in this repository was measured in QEMU's *software* emulator (TCG) on an Apple M3 Mac. Apple's hardware virtualization can't boot QNX, as explained in [SETUP.md](SETUP.md). Software emulation preserves *behaviour*, not *timing*:
>
> - **The timer is coarse and late.** In the same VM setup, a `SCHED_FIFO` thread asking to wake at an exact time woke on average **4 ms late (7 ms at worst)**, because QEMU only delivers the guest's timer interrupt when the Mac schedules it.
> - **The host can pause the emulator.** Rare outliers, such as a single slow restart, come from the Mac, not from QNX.
>
> So the suite's thresholds (10 ms sensor deadline, 60 ms recovery budget) are set for emulation and are **not** hardware SLAs. What carries over to real hardware is what FaultLab checks for:
> - the sensor's messages are served ahead of lower-priority traffic;
> - a server runs at its client's priority;
> - a frozen server costs a bounded amount of time per sample;
> - a dead controller comes back without anything else restarting.
>
> On a QNX board, keep the checks and tighten the budgets.

---

## QNX 8.0 verification map

Where each QNX mechanism is used, so you can check it in the source. Links go to the exact lines.

| What to verify | QNX API / tool | Where |
|---|---|---|
| Message-passing servers | `ChannelCreate`, `MsgReceive`, `MsgReply` | [controller.c:10](qnx/controller.c#L10), [:16](qnx/controller.c#L16), [:26](qnx/controller.c#L26) · [actuator.c:7–17](qnx/actuator.c#L7-L17) |
| Synchronous clients, 3-stage chain | `MsgSend` (sensor → controller → actuator) | [sensor.c:34](qnx/sensor.c#L34) · [controller.c:21](qnx/controller.c#L21) |
| Connecting to a server | `ConnectAttach(ND_LOCAL_NODE, pid, chid, _NTO_SIDE_CHANNEL)` | [faultlab.h:64](qnx/faultlab.h#L64) |
| A frozen server can't hang the sensor | `TimerTimeout(_NTO_TIMEOUT_SEND \| _NTO_TIMEOUT_REPLY)` | [sensor.c:33](qnx/sensor.c#L33) |
| Real-time periodic task | `SchedSet(SCHED_FIFO, 15)`, `clock_nanosleep(CLOCK_MONOTONIC, TIMER_ABSTIME)` | [sensor.c:18–19](qnx/sensor.c#L18-L19), [:24](qnx/sensor.c#L24) |
| HAM restarts the controller | `ham_connect`, `ham_attach`, `ham_condition(CONDDEATH)`, `ham_action_notify_pulse` + `ham_action_restart` (run in order) | [watchdog.c:34–44](qnx/watchdog.c#L34-L44) |
| `ham` / `hamctrl` shipped and run | `ham`, `hamctrl`, `libham.so.2` from the SDP; `hamctrl -stop` | [build.sh:23–24](build.sh#L23-L24) · [backend.sh:24](backend.sh#L24), [:36](backend.sh#L36) |
| HAM pulse priority pitfall (prio 253) and its fix | `ChannelCreate(_NTO_CHF_FIXED_PRIORITY)`, `MsgReceivePulse` | [watchdog.c:57](qnx/watchdog.c#L57), [:70](qnx/watchdog.c#L70) |
| Fallback supervision without HAM | `spawnl(P_NOWAIT)`, `waitpid(WNOHANG)`, receive tick via `TimerTimeout(_NTO_TIMEOUT_RECEIVE)` | [watchdog.c:20](qnx/watchdog.c#L20), [:69–71](qnx/watchdog.c#L69-L71) |
| Live thread inspection from `/proc` | `/proc/<pid>/exefile`, `devctl(DCMD_PROC_TIDSTATUS)` on `/proc/<pid>/ctl` | [fault_agent.c:63–85](qnx/fault_agent.c#L63-L85) |
| Priority inheritance, priority-ordered IPC (`INJECT_IPC_FLOOD`) | 8 `SCHED_RR` threads at a chosen prio `MsgSend` to the controller; `GET_PROCS` shows the controller switching between the flood's priority and the sensor's 15 | [fault_agent.c:99–105](qnx/fault_agent.c#L99-L105) |
| CPU starvation (`INJECT_CPU_HOG`) | one `SCHED_FIFO` prio-25 thread per CPU (`_syspage_ptr->num_cpu`) | [fault_agent.c:139](qnx/fault_agent.c#L139) |
| Crash and freeze (`INJECT_KILL`, `INJECT_FREEZE`) | `kill(SIGKILL)`, `kill(SIGSTOP)` | [fault_agent.c:142–143](qnx/fault_agent.c#L142-L143) |

```mermaid
flowchart LR
    HAM["QNX HAM<br/>ham + guardian"] -->|"starts, restarts on death"| C
    W["watchdog<br/>spawnl()"] -->|"starts"| S & A & F
    HAM -.->|"death pulse (prio 253)"| W
    S["sensor<br/>SCHED_FIFO 15, 50 Hz"] -->|"MsgSend + TimerTimeout"| C["controller<br/>runs at its client's priority"]
    C -->|"MsgSend"| A["actuator"]
    F["fault_agent<br/>TCP :9090, /proc reader"] -.->|"kill / freeze / hog / flood"| C
    D["dashboard<br/>React, :5173"] <-->|"ws :8080 ↔ tcp :9090"| F
```

---

## Quickstart

**First time only:** install the QNX SDP 8.0 and build the VM image into `vm/`. On a Mac, the SDP runs in an x86_64 Docker container. [SETUP.md](SETUP.md) sections 1–2 have the exact commands, and section 3 the QEMU 11 / Apple Silicon fixes. You'll need a myQNX account with an SDP 8.0 license.

Then, on the Mac:

```bash
./run_qnx.sh --bg                # boot QNX 8.0 in QEMU (ssh on localhost:2222, fault agent on :9090)
./build.sh && ./deploy.sh        # compile qnx/*.c with qcc, copy into QNX (stops a running backend first)
./backend.sh start               # start QNX HAM, then the watchdog (--no-ham: watchdog-only fallback)
python3 smoke_test.py            # 13 checks, incl. every fault; exit code 0 only if all pass
cd dashboard && npm install && npm start   # dashboard on http://127.0.0.1:5173
```

In the dashboard, press **Run Full Resilience Suite**. That's 30 s: baseline, crash recovery, deadlock detection and IPC flood, scored out of 100. PASS needs at least 90 and every critical check. **Export JSON** / **Export Markdown** save the audit report; see [docs/sample-audit-report.md](docs/sample-audit-report.md).

When you're done: `./backend.sh stop` and `./run_qnx.sh --stop`.

**Using it as a CI gate.** `smoke_test.py` needs nothing but Python 3 and a reachable fault agent. It exits 1 if any check fails, so any CI job that can reach a QNX target (this VM or a board) can block a merge on it. We haven't wired it into a hosted CI service: building the QNX side needs the licensed SDP.

---

## What you'll see

| Fault | QNX feature under test | Verified result (2026-12-12, QEMU TCG) |
|---|---|---|
| none (baseline) | message passing, `SCHED_FIFO` | round trip about 0.3 ms, 0 deadline misses |
| `INJECT_KILL` | HAM `CONDDEATH` → restart | controller back in 16–35 ms via HAM (12 ms via the watchdog fallback) |
| `INJECT_FREEZE` | `TimerTimeout` | stall flagged 62 ms after SIGSTOP; sensor stays on schedule; clean resume, no false restart |
| `INJECT_IPC_FLOOD` (prio 8) | priority-ordered queue + inheritance | about 12,000 flood messages in 2 s, **0** sensor misses |
| `INJECT_IPC_FLOOD 20` | the same rule, turned against the sensor | about 33 stalled frames and about 100 misses: the suite reports **85/100 FAIL**, as it should |
| `INJECT_CPU_HOG` | `SCHED_FIFO` preemption | prio-25 hog above the sensor: about 2 s of starvation, then recovery |

<table>
<tr>
<td width="50%"><img src="docs/dashboard-ipc-flood.png" alt="Dashboard during an IPC flood at priority 8"></td>
<td width="50%"><img src="docs/dashboard-freeze.png" alt="Dashboard while the controller is frozen"></td>
</tr>
<tr>
<td><sub><b>IPC flood at priority 8.</b> The controller and actuator show priority 8: they're serving the flood. The sensor (FIFO 15) still meets its deadlines, because QNX serves its messages first and at its priority.</sub></td>
<td><sub><b>Controller frozen (SIGSTOP).</b> The pipeline turns STALLED, the sensor is SEND-blocked on the stopped controller, and <code>TimerTimeout</code> keeps it from hanging.</sub></td>
</tr>
</table>

<sub>These two captures were taken about 30 s before we fixed the HAM pulse pitfall. Look at the **watchdog at priority 253**: it had inherited the priority of HAM's death pulse. Seeing that in this process table is how we found the bug. The fix is one channel flag ([watchdog.c:57](qnx/watchdog.c#L57)); the suite screenshot at the top shows the watchdog back at 10.</sub>

---

## Repository layout

```text
faultlab/
├── qnx/                 QNX programs (C, built with qcc for aarch64le)
│   ├── sensor.c         50 Hz SCHED_FIFO 15 client with a TimerTimeout-bounded MsgSend
│   ├── controller.c     server: runs at its client's priority, forwards to the actuator
│   ├── actuator.c       end of the chain
│   ├── watchdog.c       sets up QNX HAM for the controller; starts and supervises the rest
│   ├── fault_agent.c    TCP :9090 control port: fault injection, telemetry, /proc process table
│   ├── faultlab.h       shared message format and helpers
│   └── hello_ipc.c      first-contact MsgSend/MsgReceive/MsgReply timing demo
├── dashboard/           React dashboard + bridge.mjs (WebSocket :8080 ↔ TCP :9090)
├── docs/                screenshots and a sample audit report (JSON + Markdown)
├── run_qnx.sh           boot / stop the QNX VM in QEMU
├── build.sh, deploy.sh  compile in the SDP container, copy into QNX
├── backend.sh           start / stop / status / logs for the programs inside QNX
├── smoke_test.py        end-to-end checks, CI-friendly exit code
└── SETUP.md             full setup log: SDP, VM image, gotchas, protocol, lessons learned
```

The fault agent's protocol is one command per line on TCP port 9090, with JSON replies. The commands: `PING`, `STREAM_ON`/`STREAM_OFF`, `GET_TELEMETRY`, `GET_PROCS`, `INJECT_KILL`, `INJECT_FREEZE`, `INJECT_CPU_HOG`, `INJECT_IPC_FLOOD [prio]` and `RESET`. Details are in [SETUP.md](SETUP.md) sections 5–6.

## License

[MIT](LICENSE)

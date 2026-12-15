# FaultLab

**Cause the failures QNX developers ask about on the forums, watch a live kernel blocking graph diagnose them, apply the QNX-native fix, and prove it with an exit code.**

**QNX OS 8.0 (SDP 8.0) · Target: QEMU virt aarch64le (TCG), 2× Cortex-A57 · Toolchain: qcc 12.2.0 -Vgcc_ntoaarch64le · Host: macOS (SDP in an x86_64 Ubuntu 22.04 Docker container) or Linux x86_64**

"My thread is REPLY-blocked forever: who's holding it?" is one of the most common questions about QNX message passing. Blocked chains, priority inversions and starved servers stay invisible until a deadline is missed, and then they are diagnosed after the fact, from `pidin` tables or a captured kernel trace. FaultLab causes each of these failures on purpose on a running QNX 8.0 system, shows the kernel's own wait-for graph for **every process** live while it happens, names the problem with a detector, applies the QNX-native remedy, and turns "the remedy works" into a measured PASS/FAIL with an exit code.

![Live Blocking Graph on QNX 8.0: sensor SEND-blocked on the controller, which is REPLY-blocked on a STOPPED actuator; HOSTAGE detector fired](docs/live-hostage-chain.png)

**▶ [Replay it in your browser](https://adhiraj36.github.io/faultlab/)**, no QNX needed: the dashboard replaying a real 80 s capture from 15 Dec 2026, 04:24 IST. The Resilience Suite runs (PASS 100/100, HAM restart 9.7 ms), then a hostage, an inversion with and without inheritance, a FIFO and a sporadic hog, a prio-20 flood and a frozen actuator. [Raw capture](docs/captures/2026-12-15-live-suite-and-faults.jsonl), recorded with `bridge.mjs --record`. The dashboard's **Resilience Matrix** panel ([ResilienceMatrix.jsx](dashboard/src/components/ResilienceMatrix.jsx)) fills itself from the agent's events, each failure without and with its remedy, and says "not run yet" or "not detected" when that is the truth. At the end of the replay:

![Resilience Matrix panel at the end of the replay](docs/replay-resilience-matrix.png)

<sub>Live, not a mock-up: the dashboard against the QNX 8.0 VM at 04:10 IST on 15 Dec 2026, 2.6 s after `INJECT_FREEZE actuator`. The sensor is SEND-blocked on the controller (50 ms: its timeout keeps releasing it), the controller is REPLY-blocked on the **STOPPED** actuator, and the agent's `HOSTAGE` detector has fired on that edge. FaultLab's own sampler is drawn as the observer it is. [Full page](docs/live-dashboard-full.png).</sub>

## Resilience Matrix: tonight's measurements

Every number below comes from a run on QNX 8.0 in QEMU (TCG) on 14–15 Dec 2026; the raw output is in [docs/evidence/](docs/evidence/). Each row was run **without** the QNX remedy (the failure must happen and the detector must fire) and **with** it. Emulator timing, not hardware: see the note further down.

| Failure mode | Injected with | Live detection | QNX-native remedy | Without the remedy | With the remedy | Evidence |
|---|---|---|---|---|---|---|
| Crash | `INJECT_KILL` (SIGKILL the controller) | HAM death condition (`CONDDEATH`) | HAM restarts it (`ham_action_restart`) | controller gone | back in **9.7–41 ms** across tonight's restarts (9.7 ms in the recorded suite run, 32.1 ms in a smoke test), 1 frame lost | [a2](docs/evidence/a2-hostage-8-trials-server-monitor.txt), [a6 smoke](docs/evidence/a6-smoke-v2.txt), [suite capture](docs/captures/2026-12-15-live-suite-and-faults.jsonl) |
| Hostage: server holds the client's message | `INJECT_HOSTAGE`: controller on an `_NTO_CHF_UNBLOCK` channel, SIGSTOPped while it holds the sensor's message | `HOSTAGE`, **37–88 ms** into the block | `server-monitor -v 100 controller SIGKILL`, then HAM | sensor held **1957 ms** (its 50 ms `TimerTimeout` can't free it), 100 frames dropped | held **153–159 ms**, then HAM restart 13–41 ms, in most runs (see limits) | [off/on](docs/evidence/a2-hostage-server-monitor-off-on.txt), [8 trials](docs/evidence/a2-hostage-8-trials-server-monitor.txt), [after kill](docs/evidence/a5-hostage-after-kill.txt) |
| Priority inversion | `INJECT_INVERSION`: prio-12 hog on both CPUs, controller on `_NTO_CHF_FIXED_PRIORITY` | `PRIORITY_INVERSION` (sensor 15 REPLY-blocked on a READY controller at 10), **166–344 ms** in | message-driven priority inheritance: a normal channel (`INJECT_INVERSION inherit`) | **101–102** misses, worst round trip **1.97 s** | **5–9** misses (2 are the channel swap's reconnects), worst **≤ 2.8 ms**, no detection | [fixed vs inherit](docs/evidence/a3-inversion-fixed-vs-inherit.txt), [repeat](docs/evidence/a6-inversion-repeat.txt) |
| CPU starvation | `INJECT_CPU_HOG`: `SCHED_FIFO` prio 25, one thread per CPU | `STARVATION` at **429–445 ms**, naming `fault_agent` as the process running above the sensor, **io-sock** and **devb-virtio** | `SCHED_SPORADIC` budget: 2 ms at prio 25 per 10 ms, then prio 5 (`INJECT_CPU_HOG sporadic`) | **100–101** misses, sensor woken up to **2.0 s** late | **0–1** misses, at most **9.8 ms** late, no detection | [FIFO vs sporadic](docs/evidence/a5-cpu-hog-fifo-vs-sporadic.txt), [detectors](docs/evidence/a5-detectors-across-faults.txt) |
| IPC flood | `INJECT_IPC_FLOOD 20`: 8 `SCHED_RR` threads `MsgSend` nonstop | `STARVATION` at **413–414 ms**: sensor SEND-blocked in the queue behind prio-20 senders | priority-ordered receive: keep bulk traffic below the sensor (`INJECT_IPC_FLOOD 8`) | **100** misses | **0** misses with 11,251–16,575 flood messages served in 2 s | [detectors](docs/evidence/a6-detectors-starvation-queued.txt), [smoke](docs/evidence/a6-smoke-v2.txt) |

**A finding along the way** (the control experiment for the companion codelab's Experiment D, [script and output](docs/evidence/a3-experiment-d-control.txt)): under the same prio-12 hog, a 10 ms `TimerTimeout` **does** release a SEND-blocked sensor (50 stalled frames per second, 0 late), and a 50 ms one releases a client REPLY-blocked on a **stopped** server (51–53 ms, with or without `_NTO_CHF_FIXED_PRIORITY`). It did **not** release the client REPLY-blocked on a **READY** server that the hog kept off the CPU: that one waited 1974 ms for the reply. We report the behaviour; we have not established the kernel mechanism.

## For judges

| Criterion | Where to look |
|---|---|
| Technological implementation | The Blocking Graph reads each thread's kernel state with `devctl(DCMD_PROC_TIDSTATUS)` ([blockgraph.c:132](qnx/blockgraph.c#L132)); the SEND/REPLY edge is the `blocked.connect` pid/chid and the time comes from `nsec_since_block` ([blockgraph.c:136–138](qnx/blockgraph.c#L136-L138)). Detector rules `INVERSION` / `HOSTAGE` ([blockgraph.c:226–227](qnx/blockgraph.c#L226-L227)). The hostage is caught with `SIGSTOP` at the moment the server holds a message ([fault_agent.c:170](qnx/fault_agent.c#L170)); the rescue is the SDP's `server-monitor` ([fault_agent.c:205](qnx/fault_agent.c#L205)) answering an `_PULSE_CODE_UNBLOCK` the frozen server can't ([controller.c:33–34](qnx/controller.c#L33-L34)). |
| Design: a complete product | Live dashboard ([BlockingGraph.jsx](dashboard/src/components/BlockingGraph.jsx)), a headless JSON protocol on TCP :9090, [smoke_test.py](smoke_test.py) as a CI gate (20 checks, exit code, `--junit`), capture and replay ([bridge.mjs](dashboard/bridge.mjs) `--record`, [replay.js](dashboard/src/lib/replay.js)), and raw evidence for every number ([docs/evidence/](docs/evidence/)). |
| Potential impact | Works on **any** process, not only the demo: `GET_GRAPH` covers all 24 processes / 122 threads of the target, faults take a name or pid, and a denylist (`procnto`, `ham`, `sshd`, `devb-`, `io-sock`, …) protects the system unless you add `force` ([fault_agent.c:49](qnx/fault_agent.c#L49)). Graph checked against `pidin`'s Blocked column: [graph_vs_pidin.py](tools/graph_vs_pidin.py), [results](docs/evidence/a1-graph-vs-pidin-flood.txt). |
| Innovation | A live, headless, CI-ready blocking graph with detectors on kernel counts, paired with the fault that triggers each detector and the QNX remedy that clears it. `STARVATION` names who ran above the starved thread ([blockgraph.c:238–239](qnx/blockgraph.c#L238-L239), `STATE_READY` / `STATE_SEND`). Findings: a prio-25 hog also starves `io-sock` and `devb-virtio`; how `TimerTimeout` behaves in an inversion (above). No AI in the core; an **MCP server** ([mcp/](mcp/README.md)) lets Claude Code or any MCP client run the same faults and read the graph, tested live against the QNX agent ([15/15 steps](docs/evidence/a9-mcp-live-check-v2-faults-smoke.txt)). |
| Proof | [docs/evidence/](docs/evidence/) (raw output of every run quoted here), [NIGHT_LOG.md](NIGHT_LOG.md) (what was tried, what failed, in order), [tools/check_links.py](tools/check_links.py) (every line link in this README checked against the source). |

## Video

**[Watch the demo on YouTube](https://youtu.be/xodegQd_33k)**: under 3 minutes, recorded on the live VM; the link is also on the Devpost entry.

---

## Why FaultLab, when QNX already has the System Profiler and `pidin`?

Older Momentics IDE releases (6.x) had a live System Blocking Graph view in the System Information perspective. Current tools show per-thread "Blocked on" state as tables (Momentics 8.0 Process Information, `pidin`). The VS Code QNX Toolkit's System Profiler analyzes captured `.kev` traces. None of these is documented as a live, headless, CI-ready blocking graph with a pass/fail exit code.

| | System Profiler | FaultLab |
|---|---|---|
| What it does | records and visualizes kernel event traces | causes the failure, shows the live wait-for graph, measures the response |
| When | after a capture, while someone analyzes it | during the run, on demand or as a scripted suite |
| Output | a timeline for a human to interpret | detector events, per-check PASS/FAIL, JSON/Markdown report, process exit code |
| Answers | *why* did this timing go wrong? | *who* is blocked on whom right now, and *does* the system still meet its requirements? |

They are complementary. When a FaultLab verdict turns from PASS to FAIL after a change, capture a trace of the failing scenario and open it in the System Profiler to see why.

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

Where each QNX mechanism is used, so you can check it in the source. Links go to the exact lines; [tools/check_links.py](tools/check_links.py) verifies that each linked line contains the API named in its row.

| What to verify | QNX API / tool | Where |
|---|---|---|
| Live kernel wait-for graph, every process | `devctl(DCMD_PROC_TIDSTATUS)` per thread | [blockgraph.c:132](qnx/blockgraph.c#L132) |
| Who a thread is blocked on, and for how long | `debug_thread_t` `blocked.connect.pid`/`chid`, `nsec_since_block` | [blockgraph.c:136–138](qnx/blockgraph.c#L136-L138) |
| Sampler above the faults it observes, and its own CPU cost | `SCHED_FIFO`, `pthread_setname_np`, `CLOCK_THREAD_CPUTIME_ID` | [blockgraph.c:303–304](qnx/blockgraph.c#L303-L304), [:313](qnx/blockgraph.c#L313) |
| Detectors: inversion, hostage (a server that can't progress, transitively) | `STATE_REPLY` on a `STATE_READY` lower-priority server; `stuck` | [blockgraph.c:226–227](qnx/blockgraph.c#L226-L227), [:167](qnx/blockgraph.c#L167) |
| Detector: starvation (READY, or queued behind higher-priority senders) | `STATE_READY`, `STATE_SEND` | [blockgraph.c:238–239](qnx/blockgraph.c#L238-L239) |
| Moving a running server to a channel with other flags | `MsgSendPulse`; `ChannelCreate(flags)`, `ChannelDestroy` | [fault_agent.c:119](qnx/fault_agent.c#L119) · [controller.c:10](qnx/controller.c#L10), [:13](qnx/controller.c#L13) |
| Unblock requests (resource-manager style channel) | `_NTO_CHF_UNBLOCK`, `_PULSE_CODE_UNBLOCK`, `MsgError(ETIMEDOUT)` | [fault_agent.c:264](qnx/fault_agent.c#L264) · [controller.c:33–34](qnx/controller.c#L33-L34) |
| Hostage: freeze a server while it holds a message | `SIGSTOP`, then check `bg_held_by` from `/proc` | [fault_agent.c:170–171](qnx/fault_agent.c#L170-L171) |
| `server-monitor` shipped and run (needs `PROCMGR_AID_SERVER_MONITOR`) | `server-monitor -f -v 100 controller SIGKILL` via `spawnl` | [build.sh:15–16](build.sh#L15-L16) · [fault_agent.c:205](qnx/fault_agent.c#L205) |
| Priority inheritance off / on | `_NTO_CHF_FIXED_PRIORITY` (`INJECT_INVERSION`) vs a normal channel (`inherit`) | [fault_agent.c:264](qnx/fault_agent.c#L264) |
| Budgeted CPU hog | `SCHED_SPORADIC`, `sched_ss_low_priority`, `sched_ss_repl_period`, `sched_ss_init_budget` | [fault_agent.c:139–144](qnx/fault_agent.c#L139-L144) |
| Message-passing servers | `ChannelCreate`, `MsgReceive`, `MsgReply` | [controller.c:23](qnx/controller.c#L23), [:29](qnx/controller.c#L29), [:45](qnx/controller.c#L45) · [actuator.c:7–17](qnx/actuator.c#L7-L17) |
| Synchronous clients, 3-stage chain | `MsgSend` (sensor → controller → actuator) | [sensor.c:34](qnx/sensor.c#L34) · [controller.c:40](qnx/controller.c#L40) |
| Connecting to a server | `ConnectAttach(ND_LOCAL_NODE, pid, chid, _NTO_SIDE_CHANNEL)` | [faultlab.h:67](qnx/faultlab.h#L67) |
| A frozen server can't hang the sensor (plain channel) | `TimerTimeout(_NTO_TIMEOUT_SEND \| _NTO_TIMEOUT_REPLY)` | [sensor.c:33](qnx/sensor.c#L33) |
| Real-time periodic task | `SchedSet(SCHED_FIFO, 15)`, `clock_nanosleep(CLOCK_MONOTONIC, TIMER_ABSTIME)` | [sensor.c:19](qnx/sensor.c#L19), [:24](qnx/sensor.c#L24) |
| HAM restarts the controller | `ham_connect`, `ham_attach`, `ham_condition(CONDDEATH)`, `ham_action_notify_pulse` + `ham_action_restart` (run in order) | [watchdog.c:37–43](qnx/watchdog.c#L37-L43) |
| `ham` / `hamctrl` shipped and run | `ham`, `hamctrl`, `libham.so.2` from the SDP; `hamctrl -stop` | [build.sh:15–16](build.sh#L15-L16) · [backend.sh:36](backend.sh#L36) |
| HAM pulse priority pitfall (prio 253) and its fix | `ChannelCreate(_NTO_CHF_FIXED_PRIORITY)`, `MsgReceivePulse` | [watchdog.c:57](qnx/watchdog.c#L57), [:70](qnx/watchdog.c#L70) |
| Fallback supervision without HAM | `spawnl(P_NOWAIT)`, `waitpid(WNOHANG)`, receive tick via `TimerTimeout(_NTO_TIMEOUT_RECEIVE)` | [watchdog.c:20](qnx/watchdog.c#L20), [:69–71](qnx/watchdog.c#L69-L71) |
| Our processes' threads for the process table | `/proc/<pid>/exefile`, `devctl(DCMD_PROC_TIDSTATUS)` | [fault_agent.c:93](qnx/fault_agent.c#L93), [:103](qnx/fault_agent.c#L103) |
| IPC flood (`INJECT_IPC_FLOOD [prio]`) | 8 `SCHED_RR` threads `MsgSend` to the controller | [fault_agent.c:139](qnx/fault_agent.c#L139), [:151](qnx/fault_agent.c#L151) |
| CPU hog on every CPU | `_syspage_ptr->num_cpu` threads | [fault_agent.c:271](qnx/fault_agent.c#L271) |
| Crash and freeze (`INJECT_KILL`, `INJECT_FREEZE`) | `kill(SIGKILL)`, `kill(SIGSTOP)` | [fault_agent.c:280–281](qnx/fault_agent.c#L280-L281) |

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
python3 smoke_test.py            # 20 checks, incl. every fault and detector; exit 0 only if all pass
cd dashboard && npm install && npm start   # dashboard on http://127.0.0.1:5173
```

In the dashboard, the **Blocking Graph** panel shows every SEND/REPLY edge on the target; the chaos buttons cause the failures. Press **Run Full Resilience Suite** for the 30 s audit: baseline, crash recovery, deadlock detection and IPC flood, scored out of 100. PASS needs at least 90 and every critical check. **Export JSON** / **Export Markdown** save the audit report; see [docs/sample-audit-report.md](docs/sample-audit-report.md).

From a shell, the same faults and the graph are one line each, e.g. `printf 'INJECT_HOSTAGE\nGET_GRAPH\n' | nc localhost 9090`. [tools/graph_vs_pidin.py](tools/graph_vs_pidin.py) checks the graph against `pidin`'s Blocked column.

When you're done: `./backend.sh stop` and `./run_qnx.sh --stop`.

**Using it as a CI gate.** `smoke_test.py` needs nothing but Python 3 and a reachable fault agent. It exits 1 if any check fails, and `--junit out.xml` writes JUnit XML for CI test views ([a real one](docs/evidence/a9-smoke-junit.xml), 20/20 in 45 s), so any CI job that can reach a QNX target (this VM or a board) can block a merge on it. We haven't wired it into a hosted CI service: building the QNX side needs the licensed SDP.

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

## Honest limits

- **Emulator timing, no hardware claims.** Every number here was measured in QEMU TCG on a Mac (see the note above). Thresholds are set for emulation; behaviour carries over, timing does not.
- **A lab tool.** The control port (TCP :9090) is unauthenticated and can SIGKILL processes. Never run the agent on a production target or a reachable network.
- **The observer costs CPU.** A full `/proc` scan of ~120 threads took 8–16 ms (avg) on this emulated target, so the default 200 ms period costs about 5–7 % of one vCPU; the sampler's own thread CPU time was 2.4–2.9 %. The procnto worker that serves its `devctl` runs at the sampler's priority, which is visible in the graph and excluded from `STARVATION`.
- **Detectors are heuristics on samples**, not kernel events: an episode shorter than one sample (50–200 ms) can be missed, and `held_ms` is a lower bound within one sample. The detector can't see channel flags, so a freeze of a plain-channel server fires `HOSTAGE` until the client's own timeout frees it. It happens: in the recorded replay run the 157 ms hostage was rescued with no HOSTAGE event (the dashboard's Matrix shows "not detected"), while the smoke-test hostage a minute earlier was caught 26 ms after the hold.
- **Hostage rescue is not 100 %.** In most runs server-monitor freed the sensor at 153–159 ms (20/24 in the A2 batch, 6/6 in the kill-then-hostage batch). In a minority the sensor got a late reply without a kill, or was released by its own 50 ms timeout despite `_NTO_CHF_UNBLOCK`. Cause not found; every case is in [NIGHT_LOG.md](NIGHT_LOG.md).
- **Inversion is not reproduced every time.** In one run of five, straight after an IPC flood, the prio-12 hog didn't hold the controller off the CPU (no misses), although the controller was on the fixed-priority channel at prio 10. Cause not found.
- **Untested:** real hardware; SDPs other than 8.0; the `DEADLOCK` and `LONG_BLOCK` rules (implemented, but no fault tonight produced a deadlock); targets with many more threads than this VM's ~120.

## Repository layout

```text
faultlab/
├── qnx/                 QNX programs (C, qcc for aarch64le, -Wall -Wextra -Werror)
│   ├── blockgraph.c/.h  the live Blocking Graph: /proc sampler, flight recorder, detectors
│   ├── fault_agent.c    TCP :9090 control port: faults, telemetry, GET_GRAPH, server-monitor
│   ├── sensor.c         50 Hz SCHED_FIFO 15 client with a TimerTimeout-bounded MsgSend
│   ├── controller.c     server: runs at its client's priority, can move to another channel
│   ├── actuator.c       end of the chain
│   ├── watchdog.c       sets up QNX HAM for the controller; starts and supervises the rest
│   ├── faultlab.h       shared message format and helpers
│   └── hello_ipc.c      first-contact MsgSend/MsgReceive/MsgReply timing demo
├── dashboard/           React dashboard + bridge.mjs (WebSocket :8080 ↔ TCP :9090, --record)
├── docs/evidence/       raw output of every run quoted in this README
├── tools/               graph_vs_pidin.py (graph vs pidin), check_links.py (README links vs source)
├── run_qnx.sh           boot / stop the QNX VM in QEMU (FAULTLAB_SSH_PORT, default 2222)
├── build.sh, deploy.sh  compile with qcc (local, or in the SDP container), copy into QNX
├── backend.sh           start / stop / status / logs for the programs inside QNX
├── smoke_test.py        20 end-to-end checks, CI-friendly exit code, --junit out.xml
├── mcp/                 MCP server: FaultLab's faults and graph as tools for AI assistants
├── NIGHT_LOG.md         the build log: decisions, measurements, failures
└── SETUP.md             full setup log: SDP, VM image, gotchas, protocol, lessons learned
```

The fault agent's protocol is one command per line on TCP port 9090, with JSON replies: `PING`, `STREAM_ON`/`STREAM_OFF`, `GET_TELEMETRY`, `GET_PROCS`, `GET_GRAPH`, `GET_GRAPH_HISTORY [s]`, `INJECT_KILL [name|pid]`, `INJECT_FREEZE [name|pid] [ms]`, `INJECT_HOSTAGE [name|pid] [ms] [plain|fixed]`, `INJECT_INVERSION [inherit]`, `INJECT_CPU_HOG [sporadic]`, `INJECT_IPC_FLOOD [prio]`, `SERVER_MONITOR on|off` and `RESET`; add `force` to target a protected process. The header of [fault_agent.c](qnx/fault_agent.c) documents each one; SETUP.md sections 5–6 have the v1 details.

## License

[MIT](LICENSE)

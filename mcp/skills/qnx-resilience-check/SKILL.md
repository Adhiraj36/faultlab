---
name: qnx-resilience-check
description: "Change a QNX 8.0 real-time service, deploy it, and prove it still survives faults, using FaultLab's MCP tools (ping, get_procs, get_graph, inject_*, run_smoke, get_report). Read before editing anything in FaultLab's qnx/ (sensor, controller, actuator, watchdog, fault_agent) or any QNX service built on MsgSend/MsgReceive, HAM or priority inheritance; and whenever a FaultLab smoke check or Resilience Suite verdict turns FAIL. Covers the change-deploy-check-diagnose-fix-verify loop, how to read the process table and blocking graph, and the four failures we actually hit on QNX 8.0: name_attach()'s _NTO_CHF_UNBLOCK channel holding clients past their timeout, HAM's priority-253 pulses being inherited, priority inversion when inheritance is switched off, a flood that outranks the real-time client, and a CPU hog that starves every thread below it (STARVATION, guarded with SCHED_SPORADIC). Core rule: no PASS without a run, and no fix without the evidence that motivated it."
---

# QNX resilience check

## Overview

This skill is a loop for changing a QNX service without breaking what makes it real-time:
messages served in priority order, servers running at their client's priority, a frozen
server costing bounded time, and a dead server coming back without anything else restarting.

You make the change, deploy it into QNX, run the resilience check through FaultLab's MCP
server, and read the verdict. On a FAIL you read the process table or blocking graph, find
which QNX mechanism broke, propose the smallest fix, and run the check again. You stop when
the check passes, or when you can show the user exactly which evidence still fails.

## Environment context

- **Target**: QNX SDP 8.0, `aarch64le`, in QEMU's `virt` machine under software emulation
  (TCG), or a QNX 8.0 board. FaultLab's `run_qnx.sh` boots the VM; you do not boot it unless
  the user asks.
- **Pipeline**: `sensor` (SCHED_FIFO 15, every 20 ms, 10 ms deadline, `TimerTimeout` on its
  `MsgSend`) → `controller` (runs at its client's priority) → `actuator`. QNX HAM restarts the
  controller on death (`watchdog.c`, `ham_guard()`); the watchdog restarts it if `ham` isn't
  running.
- **Fault agent**: `qnx/fault_agent.c`, TCP port 9090, one command per line, JSON replies. The
  MCP server `mcp/faultlab_mcp.py` wraps it; `FAULTLAB_HOST`/`FAULTLAB_PORT` select the target.
- **Timing is emulated.** On TCG a `SCHED_FIFO` thread woke 4 ms late on average, 7 ms at worst,
  and the host can pause the emulator. Trust behaviour (who ran at which priority, who was
  blocked on whom, did it come back). Treat absolute times as rough, and if only a timing
  check fails, rerun once before you blame the change.

## The tools

| Tool | Changes the system? | Use it for |
|---|---|---|
| `ping` | no | first call; ok=false means QNX or the backend is down |
| `get_procs` | no | live threads: prio right now (inherited included), policy, state; `hints` flags known failure patterns |
| `get_graph` | no | the whole system's blocking graph: `edges` (who is SEND/REPLY-blocked on whom, prio, `blocked_ms`), `stopped`, `ready`, `alerts`. On a v1 agent, `supported: false` and a state-only `fallback` |
| `get_graph_history(seconds)` | no | the flight recorder: each blocked-on edge over the last seconds, recorded above the chaos at prio 45 |
| `get_telemetry` | no | recent frames (OK/DEGRADED/STALLED/RECOVERING, misses), events (`controller_restarted` with `recovery_ms`) and `detections` (HOSTAGE, PRIORITY_INVERSION, DEADLOCK, LONG_BLOCK, STARVATION) |
| `inject_kill(target, force)` / `inject_freeze(target, ms, force)` / `inject_cpu_hog(sporadic)` / `inject_ipc_flood(prio)` | **yes** | one fault, then `observe_s` seconds of telemetry, events and detections. Without a target, the controller |
| `inject_hostage(target, ms, channel)` / `inject_inversion(inherit)` | **yes** | agent v2. Hostage: a server frozen while it holds a client's message. Inversion: a prio-12 hog with the controller's inheritance off (`inherit=true` is the control run) |
| `server_monitor(on)` | yes | QNX's server-monitor: kills a server that ignores an unblock request for 100 ms, so HAM restarts it |
| `reset` | ends a fault | after anything that looks stuck |
| `run_smoke` | **yes**, ~30 s | the CI gate: 13 checks, every fault, verdict PASS only on exit 0 |
| `get_report` | no | the last `run_smoke` result, or a dashboard audit export by `path` |

Fault tools hit a live system. On a shared VM or a board, say what you will inject before you
do it. The agent refuses system processes (procnto, ham, sshd, drivers, itself) as targets;
pass `force` only when the user named that exact target. Never run them in parallel: the agent runs one hog, flood or freeze at a time and
rejects the next with `another fault is still running`.

## Core workflow

### 1. Baseline before you change anything
1. `ping`. If it fails, tell the user to run `./run_qnx.sh --bg` and `./backend.sh start`; do not
   boot or ssh into the VM yourself unless asked.
2. `get_procs`. All of `sensor controller actuator watchdog fault_agent` present, the sensor
   `FIFO 15`, `hints` empty.
3. `run_smoke`. Record the verdict and the failed checks. A baseline that already fails is a
   finding in itself: report it before you change code, or you will not be able to tell your
   regression from an existing one.

### 2. Make the change
Edit `qnx/*.c`. Keep each QNX decision visible in the diff: channel flags
(`ChannelCreate(flags)`), priorities and policies (`SchedSet`), timeouts (`TimerTimeout`),
HAM conditions and actions.

### 3. Build and deploy
```bash
./build.sh && ./deploy.sh     # qcc in the SDP; deploy.sh stops the running backend first
./backend.sh start            # ham, then the watchdog, which starts the rest
```
QNX won't overwrite a running executable; `deploy.sh` stops the backend for that reason. If a
copy fails with `Failure`, something is still running: `./backend.sh stop`, then deploy again.

### 4. Run the check
`ping`, `get_procs` (did everything start, at the right priority?), then `run_smoke`. Quote the
verdict and the failed check names exactly as returned.

### 5. On FAIL: find the mechanism
Map the failed check to its fault, reproduce that fault alone with `observe_s`, and read the
state while it is happening:

1. `get_graph` (or `get_procs` if unsupported) **during** the fault: for a freeze, inject with
   `observe_s=0` and read the graph within 2.5 s; for a flood or hog, within 2 s.
2. `get_telemetry` afterwards for the events and the frame states.
3. Match the evidence against the table below. Name the QNX mechanism, the file and line.

| Evidence | Mechanism | Fix |
|---|---|---|
| A non-HAM thread at prio ≥ 200 (usually 253) long after a HAM restart (`get_procs` hint) | HAM sends its notify pulses at priority 253; a thread that receives a pulse takes that priority and keeps it | create that receiver's channel with `ChannelCreate(_NTO_CHF_FIXED_PRIORITY)` (FaultLab: `watchdog.c`, `main()`) |
| Sensor `REPLY`-blocked, controller `READY` at a lower prio, a hog in between; deadline misses far beyond the timeout | priority inversion: inheritance is off on the controller's channel, so it can't outrun the hog. Don't count on the client's timeout: in the codelab's experiment D on QNX 8.0, a 10 ms `TimerTimeout` did not release the REPLY-blocked sensor, which waited 1.98 s | remove `_NTO_CHF_FIXED_PRIORITY` from the server's channel. Use that flag only on channels whose senders' priority you must *not* inherit |
| Freeze: the client hangs for the full freeze although it has a timeout, on a server that uses `name_attach(NULL, name, 0)` | `name_attach()`'s own channel has `_NTO_CHF_UNBLOCK`: when a REPLY-blocked client's timeout fires, the kernel pulses the server and keeps the client waiting until the server replies | create the channel yourself with `ChannelCreate()` (no `_NTO_CHF_UNBLOCK`) and hand it to `name_attach()` through `dispatch_create_channel()` |
| Freeze: sensor never `STALLED`, frames stop | the `MsgSend` has no `TimerTimeout(_NTO_TIMEOUT_SEND \| _NTO_TIMEOUT_REPLY)` before it, or the timeout is longer than the period | arm the timeout on every send (`sensor.c`) |
| Kill: no `controller_restarted` event, or only the first kill recovers | HAM entity/condition/action not set up, or set up without `HREARMAFTERRESTART` | check `ham_guard()`; every condition and action needs `HREARMAFTERRESTART` |
| Kill: restart logged, but the sensor stays `RECOVERING` | the client doesn't reconnect after its `MsgSend` fails | on a non-timeout error, `ConnectDetach()` and reconnect next period (`sensor.c`) |
| Flood at prio 8: sensor misses | the flood is no longer below the sensor, or inheritance is off on the controller | check the sensor's `SchedSet` priority and the controller's channel flags |
| `STARVATION` detection: a thread above prio 10 READY for 3 samples in a row; `server` names the process RUNNING above it. In FaultLab's A5 run a SCHED_FIFO prio-25 hog raised it for the sensor (15), `io-sock` (21) and `devb-virtio` (21) | plain CPU starvation: a higher-priority thread keeps the CPU. No message is involved, so priority inheritance can't help, and the victims are READY, not blocked | bound the hog's CPU time with `SCHED_SPORADIC` (A5: prio 25 with a 2 ms budget per 10 ms, then prio 5). Recorded, two runs each: FIFO hog 100 and 101 sensor misses, sporadic 1 and 0, and no STARVATION (`a5-cpu-hog-fifo-vs-sporadic.txt`, `a5-detectors-across-faults.txt`) |
| Flood at prio 20: sensor `STALLED` | **expected.** The flood outranks the sensor, and the kernel serves by priority. The smoke check `contrast` requires these misses | nothing to fix. If such a flood is possible in production, its priority is a design decision |

Do not make a check pass by relaxing it: no larger timeouts, deadlines or recovery budgets,
no fewer flood threads, unless the user asks for exactly that.

### 6. Propose the fix
State, in this order: the failed check, the evidence (the tool output that shows it, quoted),
the mechanism, and the smallest diff that addresses it. One mechanism per fix. If the evidence
fits none of the rows above, say so and show what you saw; do not guess a cause.

### 7. Verify again
Build, deploy, `backend.sh start`, `get_procs`, the single fault that failed (with
`observe_s`), then the full `run_smoke`. Report before and after side by side: verdict, the
check that failed, and the number that changed (misses, `recovery_ms`, the priority in
`get_procs`). If it still fails, go back to step 5 with the new evidence.

## Worked example: a frozen server holds its clients

Recorded by FaultLab on QNX 8.0 in QEMU (`docs/evidence/` on branch `v2`). The actuator was
frozen with `INJECT_FREEZE actuator`, which is `inject_freeze(target="actuator")`. `get_graph`
during the freeze (`a1-get-graph-freeze-actuator.json`, abridged to these fields):

```text
sensor      pid 1859603  SEND   prio 15  on 1859601 (controller)  ms 40
controller  pid 1859601  REPLY  prio 15  on 1859586 (actuator)    ms 1479
actuator    pid 1859586  STOPPED prio 15
alerts: [{"rule": "HOSTAGE", "client_pid": 1859601, "server_pid": 1859586, "ms": 1479, ...}]
```

Read it from the root: the actuator is STOPPED; the controller has sent to it and is
REPLY-blocked, so it can't receive; the sensor's next message waits SEND-blocked behind it.
One frozen process stalls the whole chain, and HAM's CONDDEATH never fires, because nothing
died. The remedy QNX ships is `server-monitor`. With `inject_hostage` on the controller
(`a2-hostage-5-trials-diagnostic.txt`), events with and without it:

```text
server-monitor on:  fault_cleared  held_ms 155   freed_by "server killed"
                    controller_restarted  recovery_engine QNX_HAM  recovery_ms 16.352
server-monitor off: fault_cleared  held_ms 2012  freed_by "SIGCONT"
```

The same reading finds an inversion. From `inject_inversion` (`a3-inversion-fixed-vs-inherit.txt`):

```text
{'event': 'detector', 'rule': 'PRIORITY_INVERSION', 'client': 'sensor', 'client_prio': 15,
 'client_state': 'REPLY', 'server': 'controller', 'server_state': 'READY', 'server_prio': 10, ...}
INJECT_INVERSION           channel _NTO_CHF_FIXED_PRIORITY  frames   8 misses 101 ... worst rtt 1973.2 ms
INJECT_INVERSION inherit   channel 0                        frames 106 misses   9 ... worst rtt 1.7 ms
```

A REPLY-blocked high-priority client on a READY lower-priority server is the signature; the
fix is the channel without `_NTO_CHF_FIXED_PRIORITY`, and the inherit run is the proof.

## Rules

1. **No PASS without a run.** Every verdict you report comes from a `run_smoke` or
   `get_report` result in this session. Quote it.
2. **Evidence first.** A fix cites the tool output that motivated it.
3. **One fault at a time**, and `reset` if anything looks stuck.
4. **Emulated timing.** Distinguish behaviour failures (wrong priority, no restart, a client
   blocked forever) from timing noise (one late frame, one slow restart).
5. **Leave the VM to its owner.** Don't boot, stop or ssh into it unless the user asks.

## References

- FaultLab: `qnx/` sources, `SETUP.md` §5–6 (protocol), `smoke_test.py` (the 13 checks).
- Companion codelab, with every pitfall above reproduced and measured on QEMU:
  https://github.com/Adhiraj36/qnx8-self-healing-ipc-codelab
- QNX docs: `ChannelCreate()` flags, `TimerTimeout()`, `name_attach()`, the HAM library
  (`ham_attach()`, `ham_condition()`, `ham_action_*()`).

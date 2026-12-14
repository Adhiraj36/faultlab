# FaultLab v2: night log (2026-12-14 → 15, IST)

Resume from here if context resets. Plan: [PLAN.md](PLAN.md). Branch: `v2`.

## 6 PM HANDOFF (updated 04:40 IST, 15 Dec)

**On `main` (e58e3d3; tag `v2.0-hackathon` = 0e55d64, the 04:14 insurance state):** everything from v2
through A5, the README top, the MCP server, the Matrix panel, the replay page. Live Blocking Graph for every process (`GET_GRAPH`, `GET_GRAPH_HISTORY`, 30 s flight recorder),
detectors `HOSTAGE`, `PRIORITY_INVERSION`, `STARVATION` (READY or queued), `DEADLOCK`, `LONG_BLOCK`. Faults:
`INJECT_KILL|FREEZE [name|pid]`, `INJECT_HOSTAGE [plain|fixed]`, `INJECT_INVERSION [inherit]`,
`INJECT_CPU_HOG [sporadic]`, `INJECT_IPC_FLOOD [prio]`, `SERVER_MONITOR on|off`. The dashboard has the
Blocking Graph panel, `bridge.mjs --record` and `?replay=` mode. smoke_test.py now 20 checks (20/20,
`--junit out.xml`). The MCP server (feat/mcp, Session B) is merged after passing its live check.
**Done:** Codelab Module 6 (codelab 32e3a13; Session B: PR #158 updated). Dashboard Resilience Matrix panel.
Replay page on Pages. **Not done:** new phases in the dashboard's 30 s suite (it is still v1: baseline,
kill, freeze, flood; the v2 faults are covered by smoke_test.py and the Matrix panel instead).
mcp/TESTING.md still says "tested on mock": the live pass is docs/evidence/a9-mcp-live-check*.txt (I don't
edit mcp/; feat/mcp is frozen). Flip that banner yourself if you want.

**VM state:** shut down cleanly at 04:38 IST (backend stopped, `sync`, `./run_qnx.sh --stop`); dev servers
stopped. The codelab VM (Session B's, port 2222) was left alone. Nothing after this used the VM.
**Real numbers:** README "Resilience Matrix", every cell linked to `docs/evidence/`.
**Dashboard Resilience Matrix panel:** fills from live/replayed events (no typed-in numbers).
**Replay page (GitHub Pages, branch gh-pages):** https://adhiraj36.github.io/faultlab/ replays
`docs/captures/2026-12-15-live-suite-and-faults.jsonl` (live suite PASS 100/100 + every v2 fault).

**Bring it up for recording** (repo root; the codelab VM may hold :2222, so use 2223 if it is running):
```
export FAULTLAB_SSH_PORT=2223
./run_qnx.sh --bg            # wait ~60 s for boot
./build.sh && ./deploy.sh && ./backend.sh start
python3 smoke_test.py        # expect 20/20, exit 0 (~45 s)
cd dashboard && npm start    # http://127.0.0.1:5173
```
Faults from a second terminal: `printf 'INJECT_HOSTAGE\n' | nc localhost 9090` (or the dashboard buttons).
To stop: `./backend.sh stop && ./run_qnx.sh --stop`.

**Best on-screen moments (each verified tonight):**
1. Freeze the actuator: `printf 'INJECT_FREEZE actuator 6000\n' | nc localhost 9090`. Graph: sensor SEND →
   controller REPLY → actuator STOPPED, red HOSTAGE badges (the README hero shot, 04:10).
2. Hostage rescue: `SERVER_MONITOR off`, `INJECT_HOSTAGE` → the sensor is held ~2 s (100 drops). Then
   `SERVER_MONITOR on`, `INJECT_HOSTAGE` → freed at ~155 ms, HAM restarts the controller in ~15 ms (Event log).
3. Inversion: `INJECT_INVERSION` → 101 misses, PRIORITY_INVERSION in the Event log. Then `INJECT_INVERSION
   inherit` → about 6 misses. (The dashboard freezes for 2 s during the hog: the agent's TCP thread is at
   prio 10. Say so on camera, it's the point.) Rerun if a fixed run shows no misses (1 in 5).
4. Starvation: `INJECT_CPU_HOG` → STARVATION for sensor, io-sock and devb-virtio, naming fault_agent;
   `INJECT_CPU_HOG sporadic` → 0 misses.
5. Flood: dashboard "prio 20" then IPC flood → STARVATION (sensor queued behind prio-20 senders); "prio 8" → 0 misses.
6. Whole system toggle in the graph: all 24 processes; click procnto or io-sock to expand its threads.
7. CI: `python3 smoke_test.py --junit out.xml; echo $?` → 20/20, exit 0. `python3 tools/check_links.py` → 89 links, 0 failed.
8. Kill: "Kill controller" button → HAM restart ~10–30 ms in the crash-recovery chart.
9. Resilience Matrix panel (under the graph): run the faults of 2–5 in both variants plus a kill, and each row
   fills itself and turns PASS. Or open https://adhiraj36.github.io/faultlab/ (no VM needed) and let the 80 s
   replay run: all five rows fill (the hostage row shows "not detected": true for that run, see Honest limits).

**Known broken / caveats:** inversion reproduces in about 4 of 5 runs; hostage rescue fails in a minority of
runs (released by the client's own timeout); the HOSTAGE detector can miss a hold shorter than its 200 ms
sample. All are in README "Honest limits". Leave the VM shut down
after recording (`./run_qnx.sh --stop`).


## Environment notes

- The codelab's own QEMU VM (pid 97399, started 20:44) already holds `localhost:2222`. It belongs to the
  codelab / Session B, so I left it running. **Decision:** `run_qnx.sh`, `deploy.sh` and `backend.sh` now
  read `FAULTLAB_SSH_PORT` (default 2222, unchanged for users). Tonight's FaultLab VM runs with
  `export FAULTLAB_SSH_PORT=2223`. The agent port stays 9090.
- The SDP ships the 8.0 docs: `/root/qnx800/target/qnx/usr/help/eclipse/plugins/com.qnx.doc.neutrino.utilities/`
  inside `qnx-sdp`. `server-monitor` syntax was read from there (same text as the online page).
- The VM kernel is `procnto-smp-instr` (instrumented).
- Session B (codelab) couldn't be messaged (not reachable); A4 leaves a note in the codelab's NIGHT_LOG.md.

## Log

### 23:03 A0 baseline
- VM booted on 2223, `./build.sh && ./deploy.sh && ./backend.sh start && python3 smoke_test.py` on `main`.
- Run 1 (right after boot, Mac load average 8.85 with two TCG VMs): **12/13**. Baseline had 88 misses and HAM
  recovery took 109 ms. Kept as [docs/evidence/a0-baseline-smoke-main.txt](docs/evidence/a0-baseline-smoke-main.txt).
- Run 2, a minute later: **13/13 PASS**, baseline 0 misses, HAM recovery **16.1 ms**, flood 12,282 msgs with
  0 misses. [docs/evidence/a0-baseline-smoke-main-run2.txt](docs/evidence/a0-baseline-smoke-main-run2.txt).
  Lesson for the docs: the first run after a cold boot is noisy on TCG; CI should warm up first.
- `build.sh` now uses the local `qcc` when it's on PATH, else Docker (tested both: the local path inside the
  container with the SDP env sourced). It also ships `server-monitor` (`$QNX_TARGET/aarch64le/sbin`).
- README: platform line, codelab linked (README, SETUP).
- Headers checked (`sys/debug.h`, `debug_thread64_t`): `blocked.connect.{nd,pid,coid,chid,scoid,flags}`,
  `nsec_since_block` (kernel-measured, ms resolution), `priority`, `real_priority`, `policy`, `state`,
  `tid_flags`, `timeout`. No `_NTO_TF_UNBLOCK_REQ` in the public headers; `_NTO_MI_UNBLOCK_REQ` (server-side,
  MsgInfo) and `_NTO_CHF_UNBLOCK_TIMER` (0x8000) exist.

### 23:13–23:25 A1 Blocking Graph engine (commit "A1: live Blocking Graph sampler…")
- `qnx/blockgraph.c` inside `fault_agent`: sampler `SCHED_FIFO` 45, every 200 ms, all processes (23–25
  processes, 116–125 threads on this VM). Payload: `GET_GRAPH` ≈ 12–18 KB JSON; `GET_GRAPH_HISTORY 30` ≈ 88 KB.
- **Sampler cost (measured, TCG):** scan 14–16.5 ms avg, 25–27 ms max per full pass → duty 6.5–7.3 % of one
  vCPU at 200 ms; the sampler thread's own CPU time 2.4–2.9 % (the rest is procnto serving the devctl()s).
  For scale: one `pidin` run takes 40–50 ms on the same VM. Keeping the `/proc/<pid>/ctl` fds open between
  scans saved only ~8 %: per-thread `DCMD_PROC_TIDSTATUS` round trips dominate. No bulk call exists in 8.0's
  `sys/procfs.h` (checked).
- **Acceptance vs pidin** (`tools/graph_vs_pidin.py`, GET_GRAPH and `pidin -F "%a %b %N %p %J %B"` taken in
  parallel): quiet 1/1, actuator frozen 3/3, IPC flood 6/6 blocked threads agree on the server pid.
  Evidence: `docs/evidence/a1-graph-vs-pidin-*.txt`.
- First detector hit: freezing the *actuator* fired `HOSTAGE` (controller REPLY-blocked on a STOPPED
  actuator) 316 ms after the freeze; cleared with held_ms 5855. The sensor was correctly *not* flagged:
  its own 50 ms timeout keeps freeing it.
- **Flight recorder works:** during `INJECT_CPU_HOG` a `GET_GRAPH` took 1.71 s to be answered (TCP thread at
  prio 10 starved), while the prio-45 sampler kept a snapshot every ~210 ms
  (`docs/evidence/a1-flight-recorder-cpu-hog.json`): sensor READY at 15, io-sock/devb-virtio threads READY
  at 21, all starved. Bug found and fixed: the recorder hid *all* RUNNING agent threads (incl. the hog);
  now only the sampler's own tid is hidden.
- Observer effect, kept visible: the sampler shows REPLY-blocked on procnto (pid 1) and a procnto thread
  RUNNING at 45 (serving the sampler's /proc reads at its inherited priority).
- VS Code check (subagent, sourced): Momentics 6.x had a live System Blocking Graph (System Information
  perspective); it's not in the 7.0/8.0 view lists (8.0 has a Process Information table with "Blocked on").
  The VS Code QNX Toolkit's System Profiler reads .kev traces; its monitoring views list no blocking graph.
  No documented headless/CI mode. Safe README wording: "no live, headless, CI-ready blocking graph".

### 23:25–23:39 A2 Hostage rescue with server-monitor (works)
- Controller takes a `CTRL_CHFLAGS` pulse → new channel with those flags, published, old destroyed (the
  sensor loses one frame reconnecting). `INJECT_HOSTAGE [target] [ms]` moves it to `_NTO_CHF_UNBLOCK`,
  then a prio-44 thread polls the server from /proc and SIGSTOPs it when no thread is RECEIVE-blocked,
  confirms a client is REPLY-blocked on it (else SIGCONT, retry; 1–11 tries), and watches the client
  every 0.5 ms until it's free.
- `server-monitor` shipped from the SDP; the agent runs `server-monitor -f -v 100 controller SIGKILL`
  (`SERVER_MONITOR on|off`, on at start). Root on the VM has PROCMGR_AID_SERVER_MONITOR: it registered
  ("Sent config event with timeout 100") and acts ("Server N timed out. Sent signal 9 to server N").
- **Without server-monitor:** sensor (50 ms TimerTimeout) held **1957 ms / 2012 ms** (kernel / sensor rtt),
  100 frames dropped, freed only by our SIGCONT after 2 s. Same as the codelab's 2004 ms.
- **With server-monitor:** 20 of 24 runs rescued exactly as documented: held **153–157 ms** (= 50 ms client
  timeout + 100 ms max_unblock_time + ~5 ms), controller SIGKILLed, **HAM restart 13–41 ms**, detector fired.
- **Kernel finding:** `nsec_since_block` restarts when the client's timeout fires (the unblock request) and
  again when the kernel notifies server-monitor (trace `42ms:R1 141ms:R0 144ms:?0`). So the kernel count is
  "time since the unblock request", not since MsgSend. HOSTAGE now uses ≥ 20 ms of that count on a server
  that can't make progress (transitively: no thread receiving/ready/running, nor its servers).
- **Open anomaly (honest):** 4 of 24 server-monitor runs were *not* rescued by it and it logged nothing:
  2 runs the client got a normal reply after ~158 ms with the server still stopped(?), 2 runs the client was
  released at its own 50 ms timeout. All 4 happened within seconds of server-monitor or the controller
  being (re)started. 14 later runs (incl. 3 off/on cycles with a 3 s settle) were 14/14 rescued.
  Evidence: `docs/evidence/a2-hostage-*.txt` (earlier builds' field names differ: "released" there meant the
  client was free before the killed process left /proc).
- After the fix: 3/3 rescued with the detector firing (blocked_ms 51–76), no false HOSTAGE during CPU hog
  or plain freeze. Smoke test 13/13.

### 23:40–23:58 A3 Inversion on demand + the Experiment D control test
- `INJECT_INVERSION [inherit]`: controller → `_NTO_CHF_FIXED_PRIORITY` channel (or a fresh flags-0 channel
  for `inherit`, so both runs pay the same 2 reconnect frames), prio-12 `SCHED_FIFO` hog on every CPU for
  2 s, channel restored. Evidence `docs/evidence/a3-inversion-fixed-vs-inherit.txt` (2 runs each):
  - **fixed:** `PRIORITY_INVERSION` fired after 3 samples (sensor 15 REPLY-blocked on controller READY at
    10, blocked_ms 237 / 344), **101 deadline misses**, worst rtt **1973 / 1983 ms**.
  - **inherit:** no detection, **7–9 misses** (2 are the reconnects), worst rtt **1.7 ms**.
- **A3 control test (for the codelab's Experiment D, and Session B's FIELD_NOTES).** Script and full output:
  `docs/evidence/a3-experiment-d-control.sh` / `.txt`. The codelab's own step 2/4 programs (sensor with a
  **10 ms** `TimerTimeout`), FaultLab VM, 4 s per scenario, chaos from t = 1 s to 3 s:
  - **D (reproduced):** controller `-F` + hog at 12 → sensor `15f REPLY` on `controller 10r READY`,
    `late 48 / late 50`, worst **1973959 us**.
  - **E (control):** controller SIGSTOPped + hog at 12 → sensor SEND-blocked; `stalled 50` in each of the
    two hog seconds, `late 0`, every frame released by its 10 ms timeout. pidin at 1.5 s: `sensor 15f
    READY`, `controller 15r STOPPED`, chaos `12f RUNNING` / `12f READY`.
  - **F (baseline, no hog):** identical to E (`stalled 50` per second).
  - **Answer: yes, the 10 ms TimerTimeout still fires under the prio-12 hog.** The timer and the sensor's
    ability to run are fine; what fails in D is releasing a client that is REPLY-blocked on a server that
    is READY but starved.
- Two more FaultLab runs pin it down (3/3 each, 50 ms timeout, server frozen *while holding* the message):
  - REPLY-blocked on a **STOPPED** controller, channel flags 0 (`INJECT_HOSTAGE controller 2000 plain`):
    released at **51–53 ms** (STALLED). `docs/evidence/a3-hostage-plain-channel.txt`
  - same with `_NTO_CHF_FIXED_PRIORITY` (`... fixed`): released at **51–52 ms**.
    `docs/evidence/a3-hostage-fixed-channel.txt`. So the fixed-priority flag is not the cause either.
  - Kernel count during the fixed inversion: never restarted (detector cleared with held_ms 1876 after 1.7 s
    active), while in a hostage the count restarts at the timeout. Consistent with the timeout's unblock
    not being processed while the client is REPLY-blocked on a READY, starved server.
  - **Conclusion for the codelab:** "the timeout didn't release the sensor because it was REPLY-blocked"
    is too broad: a REPLY-blocked client of a *stopped* server IS released by the timeout (51–53 ms). The
    observed rule (QNX 8.0 in QEMU TCG): a timeout freed a SEND-blocked client under the hog, and a
    REPLY-blocked client of a stopped server, but not a REPLY-blocked client of a READY server that the hog
    kept off the CPU; it was freed only when the server ran and replied (~1.97 s). We report the
    behaviour; we have not established the kernel mechanism.
- Smoke test after A3: 13/13.

### 23:44–23:57 A5 SCHED_SPORADIC hog + STARVATION detector
- `INJECT_CPU_HOG sporadic`: same hog, but `SCHED_SPORADIC` prio 25 with 2 ms budget per 10 ms
  replenishment, prio 5 when the budget is spent (`docs/evidence/a5-cpu-hog-fifo-vs-sporadic.txt`, 2 runs each):
  FIFO **100 / 101 misses**, sensor woken up to **1991 / 2004 ms** late; sporadic **1 / 0 misses**, worst
  wake-up **9.8 / 6.0 ms** late.
- New detector `STARVATION`: a thread above the default prio 10 READY for 3 samples in a row, one event per
  process RUNNING above it. First version blamed procnto: the worker serving the sampler's own devctl runs at
  the sampler's prio (45/45, so it can't be told apart by base prio); excluded pid 1 at exactly that prio.
- `docs/evidence/a5-detectors-across-faults.txt`, one run of every fault:
  - FIFO hog: STARVATION fired at ~441 ms for **sensor (15), io-sock (21) and devb-virtio (21)**, each naming
    `fault_agent` RUNNING at 25. So a prio-25 hog also starves the network stack and the disk driver.
  - silent: sporadic hog, flood at 8, inversion with inherit, KILL. Inversion fixed: only PRIORITY_INVERSION.
  - **flood at 20: 100 misses and no detector**, because the sensor is SEND-blocked in a queue behind
    higher-priority senders, which none of the rules covers. The Matrix shows that row's detection as the
    priority the controller served at (from telemetry), not as a detector.
  - plain FREEZE (SIGSTOP at a random moment): no detection this run. In the earlier run it did fire
    HOSTAGE at 49 ms and cleared at 49 ms (the sensor's own timeout freed it). Correct: the detector can't see
    channel flags, and the clear event's `held_ms` shows whether the timeout worked.
- Detector fix: `held_ms` in `detector_cleared` was the kernel's last count, which restarts at the unblock
  request and again at the server-monitor notification. A rescued hostage held 156 ms read as 46 ms. Episodes
  now count from when the block began, and a HOSTAGE episode stays open while the client remains
  REPLY-blocked on a stuck server even if the count drops under 20 ms. Now 100 ms for a 159 ms hostage:
  a lower bound, within one 50 ms sample.
- Hostage anomaly, again: 6/6 rescued in a kill-then-hostage sequence (`a5-hostage-after-kill.txt`), so
  "fails after a restart" is **rejected**. But in the across-faults run one hostage released the sensor at
  **41 ms** (trace `41ms:?0`, where good runs show `41ms:R0`, a count restart while still REPLY-blocked). So the
  client's own 50 ms timeout freed it despite `_NTO_CHF_UNBLOCK`, and server-monitor still killed the
  controller afterwards (freed_by "server killed"). Running total: 4/24 + 1/9 runs. Cause not found.
- Smoke after A5: 13/13.

### 04:01–04:20 Insurance pass (after the usage-limit pause)
- New rules from Adhiraj at 00:40: no subagents; README first, then merge + tag; hard stop 16:00 IST.
- The Matrix + suite subagent died at its first step (rate limit) and changed no files.
- Tested and committed the STARVATION queue extension: flood at 20 now detected (413–414 ms).
- Inversion check: the first fixed-channel run after a flood showed no misses (2 of 2 times), although the
  controller was on the fixed channel at prio 10 (read from the graph). Tried resetting the controller to
  its base priority on the switch: no change, so I reverted it. Logged as a limit. My first probe also
  under-counted misses: `cmd()` drops stream lines while it waits for an ack, and the ack is delayed
  ~2 s by the hog. Fixed in the probes by never sending requests during a hog.
- README top rewritten: pitch, platform line, problem, live hero shot (headless Chrome over CDP against
  the live dashboard, 04:10), Resilience Matrix from evidence, For judges, honest limits, a corrected
  verification map. tools/check_links.py: 82 links, 0 failed (fails as expected on a wrong line).

### 04:14–04:35 Module 6, MCP live check, smoke v2 checks
- Codelab Module 6 pushed (codelab 32e3a13): step5-hostage-rescue, 57/2007/166 ms, 57/2002/161 ms,
  full verify-all 5/5 PASS (53/2013/158 ms). Session B re-ran its converter; PR #158 updated.
- MCP live check (Session B's tests/live_check.py, real agent on :9090): exit 0, 8/8 steps; with
  `--v2-faults --smoke`: exit 0, 15/15 steps, HOSTAGE detected (blocked_ms 60), PRIORITY_INVERSION
  (held 1875 ms), smoke through MCP 13/13 PASS. Transcripts in docs/evidence/a9-mcp-live-check*.txt.
  feat/mcp touches only mcp/; merged into v2 with a merge commit.
- smoke_test.py: 7 new checks (STARVATION on the hog and on the prio-20 flood, GET_GRAPH covers all
  processes, hostage freed < 500 ms, inversion detected with one reported retry, inherit quiet,
  sporadic hog capped) and `--junit`. 20/20 in 45 s, exit 0 (`docs/evidence/a9-smoke-v2-checks.txt`).

### 04:24–04:30 A7 capture
- `bridge.mjs --record docs/captures/2026-12-15-live-suite-and-faults.jsonl` (2.6 MB, 3,768 records, 04:24:54–04:26:08
  IST) while headless Chrome ran the live dashboard: a real click on Run Full Resilience Suite → **PASS 100/100**,
  HAM restart **9.665 ms**, flood 15,911 msgs 0 misses; then over TCP: SERVER_MONITOR on, INJECT_HOSTAGE,
  INJECT_INVERSION, INJECT_INVERSION inherit, INJECT_CPU_HOG, INJECT_CPU_HOG sporadic, INJECT_IPC_FLOOD 20,
  INJECT_FREEZE actuator 3000. Detector events in the capture: HOSTAGE, PRIORITY_INVERSION, STARVATION.
  Connection c=1 is a dev-mode double connect with no data; the replay uses c=2.
- README crash cell corrected to 9.7–41 ms (the suite run's restart was faster than the earlier range).
- mcp/TESTING.md on main still carries Session B's "tested on mock, live test pending" banner. I don't edit
  mcp/ (rule), and feat/mcp is frozen; the live pass is in docs/evidence/a9-mcp-live-check*.txt. Adhiraj
  can flip the banner.
- Pages: static build (vite, base './') + the capture pushed to a new `gh-pages` branch, built from a scratch
  repo so the working tree wasn't touched. Pushing the branch enabled Pages; https://adhiraj36.github.io/faultlab/
  returns 200, and headless Chrome showed the banner, the raw-capture link and the suite re-scoring as it plays.

### 04:30–04:50 Resilience Matrix panel (A6, minimal)
- `dashboard/src/components/ResilienceMatrix.jsx`, under the Blocking Graph. One row per failure mode
  (crash, hostage, inversion, starvation, flood); which run is "without" or "with" its remedy comes from the
  agent's own `fault_injected` fields (`channel`, `policy`, `server_monitor`, `prio`). Each cell is measured
  from the telemetry and events between injection and clear, then frozen. A run is scored only if telemetry
  covers it from the injection on (the agent replays old events on connect; they'd read as 0 misses).
- Checked on the real capture (headless Chrome, full 80 s replay): crash back in 9.66 ms; hostage held 157 ms,
  HAM 11.28 ms; inversion 101 misses / worst 1967 ms vs 4 with inheritance; FIFO hog 100 misses vs sporadic 1;
  flood 20: 100 misses vs flood 8: 0 misses, 15,911 msgs. All five PASS.
- Honest result kept: the hostage row says "not detected". In that run the HOSTAGE detector did not fire
  (157 ms hold, 200 ms sampling); the smoke-test hostage a minute earlier was caught 26 ms after the hold.
  README "Honest limits" says so. Smoke 20/20 before the merge.

### 04:36–04:40 Wrap-up
- Did **not** add v2 phases to the dashboard's 30 s suite. The replay page re-runs the suite code against the
  recorded capture, so new phases would break the Pages replay and risk the suite's PASS 100/100, with
  nobody awake to catch it. v2 is covered by smoke_test.py (20 checks, `--junit`) and the Matrix panel.
- FaultLab VM shut down cleanly (see the handoff block). This last commit is NIGHT_LOG-only; the last full
  smoke test (20/20, docs/evidence/a6-smoke-before-matrix-merge.txt) ran on the same code.

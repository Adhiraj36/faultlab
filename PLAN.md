# FaultLab v2: night plan (written 2026-12-14 23:10 IST)

Feature freeze 06:30 IST · docs, screenshots and tag by 08:00 IST · branch `v2`, merged to `main` only when
build + deploy + full smoke test are green. Progress, numbers and decisions go in [NIGHT_LOG.md](NIGHT_LOG.md).

## Story

Cause the failure modes QNX developers ask about on the forums, watch a live kernel blocking graph diagnose
them, apply the QNX-native fix, prove it in CI. Two pillars: a live on-target **Blocking Graph** for any
process, and a **Resilience Matrix** (inject → live detection → QNX-native remedy → measured proof).

## Design

### Blocking Graph engine (on target, inside `fault_agent`, new file `qnx/blockgraph.c`)

- **Sampler thread**, `SCHED_FIFO` prio 45 (`fault_agent -p <prio>`), every 200 ms (`-i <ms>`):
  `readdir(/proc)` → `open(/proc/<pid>/ctl)` → `devctl(DCMD_PROC_TIDSTATUS)` per thread. Per thread it keeps
  state, `priority` (effective), `real_priority`, `policy`, `nsec_since_block`, raw `tid_flags`/`flags`, and
  for SEND/REPLY the union `blocked.connect.{pid,chid,coid}` (field names checked in
  `$QNX_TARGET/usr/include/sys/debug.h`, `debug_thread64_t`). Process names cached per pid from
  `/proc/<pid>/exefile` (read once per new pid).
- There is no public `_NTO_TF_UNBLOCK_REQ` in the 8.0 headers (only `_NTO_MI_UNBLOCK_REQ`, which the
  *server* sees in `MsgInfo`). The sampler records raw `tid_flags`; the hostage run shows whether a bit
  changes when an unblock is requested. Until proven, "unblock pending" is inferred, and documented as such.
- **Flight recorder:** ring of the last 30 s of snapshots (150 × compact: edges, RUNNING/READY/STOPPED
  threads). The sampler runs above the chaos (45 > hog 25), so evidence survives a starved TCP thread.
  Its own CPU cost (`ClockCycles` per scan) is measured and reported by `GET_GRAPH`.
- **Detectors** (stable rule names, events in `/tmp/faultlab_events.jsonl` as
  `{"event":"detector","rule":...}` and `"detector_cleared"` with the episode's duration):
  - `HOSTAGE`: thread REPLY-blocked ≥ 200 ms on a server with no thread RECEIVE-blocked (frozen/wedged).
  - `PRIORITY_INVERSION`: client REPLY-blocked on a server whose thread is READY at a lower effective
    priority, for ≥ 3 consecutive samples.
  - `DEADLOCK`: a cycle in the process wait-for graph in which no process can run (no thread
    RECEIVE/READY/RUNNING), seen in 2 consecutive samples.
  - `LONG_BLOCK`: SEND-blocked ≥ 1 s (a server that isn't draining its channel).
- **Protocol:** `GET_GRAPH [pipeline|all]`, `GET_GRAPH_HISTORY [seconds]`; `INJECT_KILL <name|pid> [force]`,
  `INJECT_FREEZE <name|pid> [ms] [force]` (old forms still target the controller). Denylist: pid 1/procnto,
  ham (both), sshd*, devb-*, io-sock, server-monitor, the agent itself; `force` overrides.
- Acceptance: one `GET_GRAPH` and one `pidin -f anb`-style listing taken back to back must agree on every
  blocked thread's server pid (`docs/evidence/`).

### Hostage rescue (A2)

- The controller accepts a pulse `CTRL_CHFLAGS` (value = channel flags): creates a new channel with those
  flags, publishes it, destroys the old one. No restart, no new process: one `MsgSendPulse` from the agent.
- `INJECT_HOSTAGE [server] [ms]`: switch the controller to `_NTO_CHF_UNBLOCK` (what `name_attach()` and every
  resource manager use), then poll the server's threads at sampler priority and `SIGSTOP` it at a moment
  when it is mid-request (no thread in RECEIVE), then confirm a client is REPLY-blocked on it (else
  `SIGCONT` and retry). Generic: works on any server, needs no hook in the target.
- Remedy: ship `server-monitor` from the SDP (`$QNX_TARGET/aarch64le/sbin/server-monitor`), run
  `server-monitor -v 100 controller SIGKILL` (syntax from the 8.0 utilities reference). It needs
  `PROCMGR_AID_SERVER_MONITOR` (root on the VM). HAM's existing CONDDEATH then restarts the controller.
- Fallback after 60 min: the agent rescues the client itself; document what failed.

### Inversion on demand (A3)

- `INJECT_INVERSION [fixed|inherit] [hog_prio]`: `CTRL_CHFLAGS _NTO_CHF_FIXED_PRIORITY` (or 0), hog at 12 on
  every CPU for 2 s, channel restored afterwards. `fixed` must fire `PRIORITY_INVERSION`; `inherit` must not.
- Control test (for the codelab's Experiment D): hog at 12 while the controller is SIGSTOPped (sensor
  SEND-blocked). Does the 10 ms `TimerTimeout` still fire? Run with the codelab's own binaries.

### Codelab Module 6 (A4)

`step5-hostage-rescue/` (≤ 120 lines C, Makefile, verify.sh), README module, `verify-all.sh` line, Module 5
text updated with A3's result, NIGHT_LOG note for Session B. Run against the FaultLab VM (port 2223).

### Starvation guard (A5)

`INJECT_CPU_HOG [fifo|sporadic] [prio]`: sporadic = `SCHED_SPORADIC` prio 25, low prio 5, budget/period set
in `sched_param.sched_ss_*` (checked in the 8.0 headers). Compare misses FIFO vs sporadic.

### Matrix, CI, replay (A6, A7)

- Suite phases: baseline, crash, hostage, inversion guard, starvation guard, flood (+hang/deadlock if built).
  Score normalized to 100, verdict rule unchanged (≥ 90 and every critical check).
- Dashboard: Blocking Graph panel (plain SVG, layered layout, expandable threads, SEND/REPLY colors, edge
  labels in ms, red detector badges, pipeline/whole-system toggle) and a Resilience Matrix view.
- `smoke_test.py`: new checks, `--junit out.xml`, exit codes unchanged.
- `bridge.mjs --record capture.jsonl` and dashboard `?replay=<url>`; one real suite run recorded,
  committed raw, static build on GitHub Pages with the replay banner.

## Time budget (IST)

| When | Task | Fallback |
|---|---|---|
| 23:05–23:35 | A0 baseline, hygiene, PLAN, NIGHT_LOG | — |
| 23:35–01:30 | A1 sampler, GET_GRAPH, detectors, any-process faults | graph + HOSTAGE + INVERSION only (02:05 hard stop) |
| 00:30–03:00 | (subagent) dashboard Graph panel, then bridge --record / replay | panel only |
| 01:30–02:45 | A2 hostage + server-monitor | agent rescues the client itself |
| 02:45–03:30 | A3 inversion + control test | detector on a hand-run inversion |
| 03:30–04:15 | A5 sporadic hog | document FIFO only |
| 04:15–05:00 | A4 codelab Module 6 | module text only, no new step |
| 05:00–06:00 | A6 suite + matrix + smoke --junit (matrix UI by subagent from 03:30) | smoke test only |
| 06:00–06:30 | A7 record real suite, Pages build | committed capture + local replay |
| 06:30–08:00 | A9 docs, screenshots, link check, fresh clone, merge, tag | ship `main` + docs fixes |

A8 (hang/deadlock) only if ≥ 1.5 h remain before 06:30.

#!/usr/bin/env python3
"""Build replies.json, the mock agent's script, from real FaultLab artifacts only.

Every value is copied mechanically from one of these files; nothing is typed in:

  A. docs/sample-audit-report.json (committed in a3c3f61): a real 30 s Resilience Suite run
     on QEMU, 2026-12-12, recorded by the dashboard.
       - "processes" (lines 204-330): the agent's GET_PROCS reply. The dashboard renamed the
         integer thread states with THREAD_STATES (dashboard/src/lib/format.js:44-49,
         applied in dashboard/src/lib/suite.js:126); we map them back to the integers.
       - "events" (lines 332-385): the agent's event-log lines. The dashboard only prepended
         a "phase" key (suite.js:154); we drop it.
  B. Session A's smoke_test.py run on 2026-12-14, committed in e1ac9e8 on v2:
     docs/evidence/a0-baseline-smoke-main.txt, lines 25-26 (CPU hog) and 35-36 (IPC flood
     at prio 20). smoke_test.py printed these events without ts_ms (smoke_test.py:61), so the
     replayed lines have no ts_ms.

  C. Agent v2 (Session A's A1-A3 on branch v2, 2026-12-14), used only when the mock plays v2.
     Each source is recorded as path@commit, the commit that added the file:
       - a1-get-graph-{quiet,freeze-actuator,flood}.json, a1-get-graph-history-12s.json,
         a1-flight-recorder-cpu-hog.json: real GET_GRAPH / GET_GRAPH_HISTORY replies,
         pretty-printed in the files, re-serialized as the one compact line the agent sends.
       - a2-hostage-5-trials-diagnostic.txt: SERVER_MONITOR acks and the events and telemetry
         frames of 5 INJECT_HOSTAGE trials (4 with server-monitor on, 1 off), printed by A's
         script as Python dicts (with ts_ms). The script left out ctrl_us and jitter_us from
         frames and printed no fault_injected line. The A2 build's fault_cleared has fields
         the final code dropped (freed_after_kill_ms, client_state); replayed as recorded.
       - a2-hostage-after-restart-anomalies.txt:1: the SERVER_MONITOR off ack.
       - a3-inversion-fixed-vs-inherit.txt: PRIORITY_INVERSION detector / detector_cleared
         events of two INJECT_INVERSION runs (printed without ts_ms); the inherit runs printed
         no event.
       - a5-detectors-across-faults.txt (A5): lines 3-8, the STARVATION detector / detector_cleared
         events of a SCHED_FIFO CPU hog, printed as text ("client[pid].tid prio P STATE <-
         server[pid] STATE prio P"). Rebuilt as JSON with blockgraph.c's field names from the
         printed values only; blocked_ms and samples are left out (the "after N ms" column is
         not unambiguously either). Lines 28-30: one INJECT_HOSTAGE trial as raw JSON lines,
         with the final build's fault_injected event.
     v2 acks for INJECT_HOSTAGE / INJECT_INVERSION are not recorded. They are rebuilt from the
     agent's format string (fault_agent.c handle(), same in 26e2716 and 3160d16) with values
     from the recorded events (server pid) and the code's constants (prio 12 and SCHED_FIFO for
     inversion; prio 0 and channel _NTO_CHF_UNBLOCK for a hostage on the controller).

Ack lines ({"ack":"INJECT_X","ok":true,"pid":P,"prio":Q}) are not recorded anywhere. They
are rebuilt from the fault_injected event that the agent logs in the same call with the
same pid and prio (qnx/fault_agent.c:140-141). Error and plain acks follow the agent's
format strings (fault_agent.c:136-137) and carry no numbers.

Not available anywhere: a raw telemetry line (sensor.c:44 format). The report keeps only
aggregates, so the mock never sends telemetry frames.

Run from mcp/:  python tests/fixtures/build_fixtures.py   (after `git fetch origin`)
"""
import ast
import json
import re
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[2]
REPORT = REPO / "docs" / "sample-audit-report.json"
SMOKE_COMMIT, SMOKE_FILE = "e1ac9e8", "docs/evidence/a0-baseline-smoke-main.txt"
EV = "docs/evidence/"
THREAD_STATES = [
    "DEAD", "RUNNING", "READY", "STOPPED", "SEND", "RECEIVE", "REPLY", "MQ_SEND", "MQ_RECEIVE",
    "WAITPAGE", "SIGSUSPEND", "SIGWAITINFO", "NANOSLEEP", "MUTEX", "CONDVAR", "JOIN", "INTR",
    "SEM", "WAITCTX", "RWLOCK_RD", "RWLOCK_WR", "BARRIER", "PIPE", "?", "CREATE", "DESTROY",
    "MUON_MUTEX", "TRACEBUF", "INTR_ATTACH",
]   # dashboard/src/lib/format.js:44-49


def line(obj):
    return json.dumps(obj, separators=(",", ":"), ensure_ascii=False)


def ack(cmd, event):
    return line({"ack": cmd, "ok": True, "pid": event["pid"], "prio": event["prio"]})


def git_show(commit, path):
    """A file as committed (needs `git fetch origin` in this checkout for v2's commits)."""
    return subprocess.run(["git", "-C", str(REPO), "show", f"{commit}:{path}"],
                          capture_output=True, text=True, check=True).stdout


def added_in(path):
    """The commit on origin/v2 that added this file (its provenance)."""
    return subprocess.run(["git", "-C", str(REPO), "log", "--format=%h", "--diff-filter=A", "origin/v2",
                           "--", path], capture_output=True, text=True, check=True).stdout.split()[-1]


def src(path, lines=None):
    return f"{path}{':' + lines if lines else ''}@{added_in(path)}"


def dicts(path, first=1, last=None):
    """Python-dict lines (`{...}`, possibly indented) of an evidence file, lines first..last."""
    rows = git_show(added_in(path), path).splitlines()[first - 1:last]
    return [ast.literal_eval(r.strip()) for r in rows if r.strip().startswith("{")]


def hostage_trials(path):
    """a2-hostage-5-trials-diagnostic.txt: '=== server-monitor on|off', its ack, then events."""
    trials, cur = [], None
    for n, r in enumerate(git_show(added_in(path), path).splitlines(), 1):
        if r.startswith("=== server-monitor"):
            cur = {"monitor": r.split()[-1], "first": n, "lines": []}
            trials.append(cur)
        elif cur and r.startswith("   {"):
            cur["lines"].append(ast.literal_eval(r.strip()))
            cur["last"] = n
    return trials


def v2_entries():
    graph = {k: json.loads(git_show(added_in(f"{EV}a1-{f}.json"), f"{EV}a1-{f}.json"))
             for k, f in (("quiet", "get-graph-quiet"), ("freeze-actuator", "get-graph-freeze-actuator"),
                          ("flood", "get-graph-flood"), ("history-12s", "get-graph-history-12s"),
                          ("cpu-hog", "flight-recorder-cpu-hog"))}
    out = {
        "v2:GET_GRAPH": {
            "reply": [line(graph["quiet"])],
            "alt": {k: [line(graph[k])] for k in ("freeze-actuator", "flood")},
            "source": f"reply: {src(EV + 'a1-get-graph-quiet.json')}; alt freeze-actuator: "
                      f"{src(EV + 'a1-get-graph-freeze-actuator.json')}; alt flood: "
                      f"{src(EV + 'a1-get-graph-flood.json')}; re-serialized compactly"},
        "v2:GET_GRAPH_HISTORY": {
            "reply": [line(graph["history-12s"])],
            "alt": {"cpu-hog": [line(graph["cpu-hog"])]},
            "source": f"reply: {src(EV + 'a1-get-graph-history-12s.json')}; alt cpu-hog: "
                      f"{src(EV + 'a1-flight-recorder-cpu-hog.json')}; re-serialized compactly"},
    }
    for cmd, f in (("INJECT_FREEZE actuator", "a1-graph-vs-pidin-freeze-actuator.txt"),
                   ("INJECT_IPC_FLOOD 8", "a1-graph-vs-pidin-flood.txt")):
        out[f"v2:{cmd}"] = {"reply": [line(dicts(EV + f, 1, 1)[0])],
                            "source": f"{src(EV + f, '1')}: the ack as printed (A1 build: no policy/channel "
                                      "fields yet). No stream recorded"}
    diag = EV + "a2-hostage-5-trials-diagnostic.txt"
    on_ack = dicts(EV + "a2-hostage-8-trials-server-monitor.txt", 1, 1)[0]
    off_ack = dicts(EV + "a2-hostage-after-restart-anomalies.txt", 1, 1)[0]
    out["v2:SERVER_MONITOR on"] = {"reply": [line(on_ack)],
                                   "source": src(EV + "a2-hostage-8-trials-server-monitor.txt", "1")}
    out["v2:SERVER_MONITOR off"] = {"reply": [line(off_ack)],
                                    "source": src(EV + "a2-hostage-after-restart-anomalies.txt", "1")}
    for mon in ("on", "off"):
        trials = []
        for t in hostage_trials(diag):
            if t["monitor"] != mon:
                continue
            server = next(e["server_pid"] for e in t["lines"] if e.get("event") == "hostage_taken")
            ack = {"ack": "INJECT_HOSTAGE", "ok": True, "pid": server, "target": "controller", "prio": 0,
                   "policy": "", "channel": "_NTO_CHF_UNBLOCK", "server_monitor": int(mon == "on")}
            trials.append({"reply": [line(ack)], "stream": [line(e) for e in t["lines"]],
                           "source": f"stream: {src(diag, f'{t['first']}-{t['last']}')}; ack rebuilt "
                                     "(fault_agent.c format string, pid from hostage_taken)"})
        out[f"v2:INJECT_HOSTAGE monitor_{mon}"] = {"trials": trials}
    det = EV + "a5-detectors-across-faults.txt"
    rows = git_show(added_in(det), det).splitlines()
    raw = [json.loads(r) for r in rows[27:30]]                      # lines 28-30, raw JSON
    fi = raw[0]
    ack = {"ack": "INJECT_HOSTAGE", "ok": True, **{k: fi[k] for k in
           ("pid", "target", "prio", "policy", "channel", "server_monitor")}}
    out["v2:INJECT_HOSTAGE monitor_on"]["trials"].append({
        "reply": [line(ack)], "stream": [line(e) for e in raw],
        "source": f"stream: {src(det, '28-30')}; ack from the fault_injected event of the same call"})
    starve, cleared = [], []
    for r in rows[2:8]:                                             # lines 3-8
        m = re.match(r"\s+detector STARVATION\s+(\S+)\[(\d+)\]\.(\d+) prio (\d+) (\w+) <- "
                     r"(\S+)\[(\d+)\] (\w+) prio (\d+)", r)
        if m:
            c, cp, tid, cpr, cst, sv, sp, sst, spr = m.groups()
            starve.append({"event": "detector", "rule": "STARVATION", "client": c, "client_pid": int(cp),
                           "tid": int(tid), "client_prio": int(cpr), "client_state": cst, "server": sv,
                           "server_pid": int(sp), "server_state": sst, "server_prio": int(spr)})
        m = re.match(r"\s+cleared\s+STARVATION\s+(\d+) <- (\d+)\s+held (\d+) ms, active (\d+) ms", r)
        if m:
            cp, sp, held, active = map(int, m.groups())
            cleared.append({"event": "detector_cleared", "rule": "STARVATION", "client_pid": cp, "tid": 0,
                            "server_pid": sp, "held_ms": held, "active_ms": active})
    assert len(starve) == 3 and len(cleared) == 3, (starve, cleared)
    hog_ack = {"ack": "INJECT_CPU_HOG", "ok": True, "pid": starve[0]["server_pid"], "target": "fault_agent",
               "prio": 25, "policy": "SCHED_FIFO", "channel": "", "server_monitor": 0}
    out["v2:INJECT_CPU_HOG"] = {
        "reply": [line(hog_ack)], "stream": [line(e) for e in starve + cleared],
        "source": f"stream: {src(det, '3-8')}, rebuilt from text (no ts_ms, blocked_ms, samples); ack "
                  "rebuilt (format string, code constants, pid = the STARVATION events' server_pid)"}
    inv = EV + "a3-inversion-fixed-vs-inherit.txt"
    fixed = [dicts(inv, 2, 3), dicts(inv, 6, 7)]
    inv_trials = []
    for (a, b), ev in zip(((2, 3), (6, 7)), fixed):
        ack = {"ack": "INJECT_INVERSION", "ok": True, "pid": ev[0]["server_pid"], "target": "controller",
               "prio": 12, "policy": "SCHED_FIFO", "channel": "_NTO_CHF_FIXED_PRIORITY", "server_monitor": 0}
        inv_trials.append({"reply": [line(ack)], "stream": [line(e) for e in ev],
                           "source": f"stream: {src(inv, f'{a}-{b}')}; ack rebuilt (format string, code "
                                     "constants, pid = the detector's server_pid)"})
    out["v2:INJECT_INVERSION"] = {"trials": inv_trials}
    ack = {"ack": "INJECT_INVERSION", "ok": True, "pid": fixed[0][0]["server_pid"], "target": "controller",
           "prio": 12, "policy": "SCHED_FIFO", "channel": "0", "server_monitor": 0}
    out["v2:INJECT_INVERSION inherit"] = {
        "reply": [line(ack)], "stream": [],
        "source": f"{src(inv, '4,8')}: the inherit runs printed no event, so none is streamed. Ack rebuilt; "
                  "its pid is inferred: the same controller pid appears in the fixed runs before and after"}
    return out


def evidence_events(first, last):
    """Events printed by smoke_test.py as `  event: {...}` on lines first..last (1-based)."""
    rows = git_show(SMOKE_COMMIT, SMOKE_FILE).splitlines()[first - 1:last]
    return [ast.literal_eval(r.split("event:", 1)[1].strip()) for r in rows]


def main():
    report = json.loads(REPORT.read_text())
    procs = [{"name": p["name"], "pid": p["pid"],
              "threads": [{"tid": t["tid"], "prio": t["prio"], "policy": t["policy"],
                           "state": THREAD_STATES.index(t["state"])} for t in p["threads"]]}
             for p in report["processes"]]
    events = [{k: v for k, v in e.items() if k != "phase"} for e in report["events"]]
    by_phase = {ph: [line({k: v for k, v in e.items() if k != "phase"})
                     for e in report["events"] if e["phase"] == ph] for ph in ("kill", "freeze", "flood")}
    first = {ph: next(e for e in events if e["event"] == "fault_injected" and
                      e["fault"] == {"kill": "KILL", "freeze": "FREEZE", "flood": "IPC_FLOOD"}[ph])
             for ph in by_phase}
    hog = evidence_events(25, 26)
    flood20 = evidence_events(35, 36)
    src_a = "docs/sample-audit-report.json"
    src_b = f"{SMOKE_COMMIT}:{SMOKE_FILE}"

    out = {
        "_about": "Replies the mock agent replays. Built by build_fixtures.py from real artifacts; "
                  "see 'source' on each entry and the docstring of build_fixtures.py.",
        "PING": {"reply": ["PONG"], "source": "qnx/fault_agent.c:126 (fixed text, no values)"},
        "GET_PROCS": {
            "reply": [line({"ack": "GET_PROCS", "ok": True, "procs": procs})],
            "source": f"{src_a}:204-330 'processes'; states mapped back to integers with "
                      "dashboard/src/lib/format.js:44-49; shape qnx/fault_agent.c:71-92"},
        "GET_TELEMETRY": {
            "reply": [line(e) for e in events],
            "source": f"{src_a}:332-385 'events' minus the dashboard's 'phase' key. The real reply "
                      "starts with ~4 KB of telemetry frames; none is recorded anywhere, so none is sent."},
        "INJECT_KILL": {
            "reply": [ack("INJECT_KILL", first["kill"])], "stream": by_phase["kill"],
            "source": f"stream: {src_a}:333-350; ack rebuilt from the fault_injected event "
                      "(qnx/fault_agent.c:140-141)"},
        "INJECT_FREEZE": {
            "reply": [ack("INJECT_FREEZE", first["freeze"])], "stream": by_phase["freeze"],
            "source": f"stream: {src_a}:351-367; ack rebuilt from the fault_injected event"},
        "INJECT_IPC_FLOOD 8": {
            "reply": [ack("INJECT_IPC_FLOOD", first["flood"])], "stream": by_phase["flood"],
            "source": f"stream: {src_a}:368-384; ack rebuilt from the fault_injected event"},
        "INJECT_CPU_HOG": {
            "reply": [ack("INJECT_CPU_HOG", hog[0])], "stream": [line(e) for e in hog],
            "source": f"stream: {src_b}:25-26 (Session A, 2026-12-14; printed without ts_ms); "
                      "ack rebuilt from the fault_injected event"},
        "INJECT_IPC_FLOOD 20": {
            "reply": [ack("INJECT_IPC_FLOOD", flood20[0])], "stream": [line(e) for e in flood20],
            "source": f"stream: {src_b}:35-36 (Session A, 2026-12-14; printed without ts_ms); "
                      "ack rebuilt from the fault_injected event"},
        **v2_entries(),
        "_errors": {
            "unknown": '{"ack":"%s","ok":false,"error":"unknown command"}',
            "prio": '{"ack":"%s","ok":false,"error":"priority must be 1-63"}',
            "plain_ack": '{"ack":"%s","ok":true}',
            "source": "qnx/fault_agent.c:131-137 format strings (no values)"},
    }
    (HERE / "replies.json").write_text(json.dumps(out, indent=2, ensure_ascii=False) + "\n")
    print(f"wrote {HERE / 'replies.json'}")


if __name__ == "__main__":
    main()

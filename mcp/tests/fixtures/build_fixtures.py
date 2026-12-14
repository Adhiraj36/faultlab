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

  C. Session A's commit 7800c45 on v2 (A1, 2026-12-14): docs/evidence/a1-get-graph-quiet.json,
     a real GET_GRAPH reply from agent v2, pretty-printed in the file and re-serialized here
     as the one compact line the agent sends. Used only when the mock plays agent v2.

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
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[2]
REPORT = REPO / "docs" / "sample-audit-report.json"
SMOKE_COMMIT, SMOKE_FILE = "e1ac9e8", "docs/evidence/a0-baseline-smoke-main.txt"
GRAPH_COMMIT, GRAPH_FILE = "7800c45", "docs/evidence/a1-get-graph-quiet.json"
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
    graph = json.loads(git_show(GRAPH_COMMIT, GRAPH_FILE))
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
        "v2:GET_GRAPH": {
            "reply": [line(graph)],
            "source": f"{GRAPH_COMMIT}:{GRAPH_FILE} (Session A, agent v2, quiet system), "
                      "re-serialized compactly"},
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

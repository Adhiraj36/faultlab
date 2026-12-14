#!/usr/bin/env python3
"""live_check.py - exercise the MCP server against a running fault agent, over stdio,
the way Claude Code or Codex would.

Order: read-only tools first (ping, get_procs, get_telemetry, get_graph, get_graph_history,
get_report on the committed sample), then ONE inject_kill on the controller, then reset.
With --v2-faults (agent v2): server_monitor on, one inject_hostage, inject_inversion (fixed:
must raise PRIORITY_INVERSION) and its inherit control run (must not), then reset.
With --smoke, also run_smoke and get_report (about 30 s more, injects every fault).

FAULTLAB_PORT must be set explicitly, so this never hits an agent by accident:
    FAULTLAB_PORT=9090 mcp/.venv/bin/python mcp/tests/live_check.py [--v2-faults] [--smoke] [--out FILE]
Exit code 0 only if every step's result has ok=true (or supported=false for a v2-only
command on a v1 agent) and the kill was followed by a controller_restarted event.
"""
import argparse
import asyncio
import json
import os
import sys
import tempfile
from pathlib import Path

from mcp import ClientSession
from mcp.client.stdio import StdioServerParameters, stdio_client

SERVER = Path(__file__).resolve().parents[1] / "faultlab_mcp.py"


def payload(result) -> dict:
    sc = getattr(result, "structured_content", None) or getattr(result, "structuredContent", None)
    if sc is not None:
        return sc
    return json.loads(result.content[0].text)


async def run(smoke: bool, v2_faults: bool) -> list[dict]:
    env = {**os.environ}
    params = StdioServerParameters(command=sys.executable, args=[str(SERVER)], env=env)
    steps = [("ping", {}), ("get_procs", {}), ("get_telemetry", {}),
             ("get_graph", {}), ("get_graph_history", {"seconds": 10}),
             ("get_report", {"path": "docs/sample-audit-report.json"}),
             ("inject_kill", {"observe_s": 3}), ("reset", {})]
    if v2_faults:   # agent v2: hostage with server-monitor, inversion and its control run
        steps += [("server_monitor", {"on": True}), ("inject_hostage", {"observe_s": 4}),
                  ("inject_inversion", {"observe_s": 4}), ("inject_inversion", {"inherit": True, "observe_s": 4}),
                  ("reset", {})]
    if smoke:
        junit = str(Path(tempfile.gettempdir()) / "faultlab-smoke-junit.xml")   # outside the repo
        steps += [("run_smoke", {"junit_path": junit}), ("get_report", {})]
    log = []
    async with stdio_client(params) as (read, write):
        async with ClientSession(read, write) as s:
            await s.initialize()
            tools = sorted(t.name for t in (await s.list_tools()).tools)
            print(f"tools ({len(tools)}): {', '.join(tools)}")
            for name, args in steps:
                r = payload(await s.call_tool(name, args, read_timeout_seconds=240))
                log.append({"tool": name, "args": args, "result": r})
                short = {k: r.get(k) for k in ("ok", "supported", "verdict", "passed", "total",
                                               "error", "message", "hints", "reply") if k in r}
                if "observed" in r:
                    o = r["observed"]
                    short["observed"] = {"frames": o["frames"], "states": o["states"],
                                         "events": [e.get("event") for e in o["events"]],
                                         "detections": o.get("detections")}
                print(f"\n== {name} {json.dumps(args)}\n{json.dumps(short, indent=2)}")
    return log


def verdict(log: list[dict]) -> bool:
    good = True
    for step in log:
        r = step["result"]
        fine = r.get("ok") or r.get("supported") is False
        ev = [e.get("event") for e in r.get("observed", {}).get("events", [])]
        rules = [d.get("rule") for d in r.get("observed", {}).get("detections", []) if d.get("event") == "detector"]
        if step["tool"] == "inject_kill":
            fine = fine and "controller_restarted" in ev
        if step["tool"] == "inject_hostage" and r.get("supported") is not False:
            fine = fine and "hostage_taken" in ev
        if step["tool"] == "inject_inversion" and r.get("supported") is not False:
            fine = fine and (("PRIORITY_INVERSION" in rules) != bool(step["args"].get("inherit")))
        note = ""
        if step["tool"] == "run_smoke" or (step["tool"] == "get_report" and not step["args"]):
            fine = r.get("total", 0) > 0   # the tool worked; the gate's own verdict is reported
            note = f"  (smoke verdict {r.get('verdict')}, {r.get('passed')}/{r.get('total')})"
        print(f"  {'PASS' if fine else 'FAIL'}  {step['tool']} {json.dumps(step['args'])}{note}")
        good &= bool(fine)
    return good


def main() -> None:
    ap = argparse.ArgumentParser(description="Live check of the FaultLab MCP server.")
    ap.add_argument("--smoke", action="store_true", help="also run_smoke (about 30 s)")
    ap.add_argument("--v2-faults", action="store_true",
                    help="also inject_hostage and inject_inversion (fixed, then inherit); agent v2")
    ap.add_argument("--out", help="write the full JSON transcript here")
    a = ap.parse_args()
    if "FAULTLAB_PORT" not in os.environ:
        sys.exit("Set FAULTLAB_PORT explicitly (9090 for the real agent).")
    print(f"agent: {os.environ.get('FAULTLAB_HOST', '127.0.0.1')}:{os.environ['FAULTLAB_PORT']}")
    log = asyncio.run(run(a.smoke, a.v2_faults))
    if a.out:
        Path(a.out).write_text(json.dumps(log, indent=2) + "\n")
        print(f"\ntranscript: {a.out}")
    print("\n=== MCP live check ===")
    sys.exit(0 if verdict(log) else 1)


if __name__ == "__main__":
    main()

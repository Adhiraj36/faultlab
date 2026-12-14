#!/usr/bin/env python3
"""faultlab_mcp.py - an MCP server (stdio) for FaultLab's QNX fault agent.

It wraps the agent's control port (qnx/fault_agent.c): TCP, one command per
line, JSON replies {"ack":"<CMD>","ok":true|false,...}; PING answers PONG.
Each tool call opens its own short connection, so it never shares a stream
with the dashboard (the agent accepts 4 clients).

Configuration, all optional, read from the environment:
  FAULTLAB_HOST     agent host                   (default 127.0.0.1)
  FAULTLAB_PORT     agent port                   (default 9090, QEMU forwards it into QNX)
  FAULTLAB_REPO     FaultLab checkout, for run_smoke and get_report
                    (default: the folder above this file)
  FAULTLAB_TIMEOUT  seconds to wait for a reply  (default 5)

Nothing is printed on stdout except the MCP protocol itself.
"""
from __future__ import annotations

import json
import os
import socket
import subprocess
import sys
import time
from collections import Counter
from pathlib import Path
from typing import Any, Callable

try:  # mcp >= 2.0
    from mcp.server.mcpserver import MCPServer as _Server
except ImportError:  # mcp 1.x
    from mcp.server.fastmcp import FastMCP as _Server
from mcp.types import ToolAnnotations

HOST = os.environ.get("FAULTLAB_HOST", "127.0.0.1")
PORT = int(os.environ.get("FAULTLAB_PORT", "9090"))
REPO = Path(os.environ.get("FAULTLAB_REPO") or Path(__file__).resolve().parent.parent)
TIMEOUT = float(os.environ.get("FAULTLAB_TIMEOUT", "5"))

# QNX 8.0 thread states, index = the integer the agent sends (DCMD_PROC_TIDSTATUS).
# Same table as dashboard/src/lib/format.js (THREAD_STATES).
THREAD_STATES = [
    "DEAD", "RUNNING", "READY", "STOPPED", "SEND", "RECEIVE", "REPLY", "MQ_SEND", "MQ_RECEIVE",
    "WAITPAGE", "SIGSUSPEND", "SIGWAITINFO", "NANOSLEEP", "MUTEX", "CONDVAR", "JOIN", "INTR",
    "SEM", "WAITCTX", "RWLOCK_RD", "RWLOCK_WR", "BARRIER", "PIPE", "?", "CREATE", "DESTROY",
    "MUON_MUTEX", "TRACEBUF", "INTR_ATTACH",
]
PIPELINE = ("sensor", "controller", "actuator", "watchdog", "fault_agent")
SENSOR_PRIO = 15

_last_smoke: dict[str, Any] | None = None


# --------------------------------------------------------------------------- transport

class AgentError(Exception):
    """The agent could not be reached or did not answer."""


class Link:
    """One TCP connection to the fault agent, read line by line."""

    def __init__(self) -> None:
        try:
            self.sock = socket.create_connection((HOST, PORT), timeout=TIMEOUT)
        except ConnectionRefusedError:
            raise AgentError(
                f"connection refused at {HOST}:{PORT}. Is QNX running (./run_qnx.sh --bg) "
                "and the backend started (./backend.sh start)?") from None
        except (socket.timeout, TimeoutError):
            raise AgentError(f"timed out connecting to {HOST}:{PORT} after {TIMEOUT:g} s") from None
        except OSError as e:
            raise AgentError(f"cannot connect to {HOST}:{PORT}: {e}") from None
        self.buf = b""

    def __enter__(self) -> "Link":
        return self

    def __exit__(self, *exc: object) -> None:
        self.sock.close()

    def send(self, cmd: str) -> None:
        try:
            self.sock.sendall((cmd + "\n").encode())
        except OSError as e:
            raise AgentError(f"sending {cmd!r} failed: {e}") from None

    def lines(self, total: float, until: Callable[[str], bool] | None = None,
              idle: float | None = None) -> list[str]:
        """Lines that arrive within `total` seconds. Stops early once `until(line)` is
        true, or once `idle` seconds pass with no data after the first line."""
        out: list[str] = []
        end = time.monotonic() + total
        while (left := end - time.monotonic()) > 0:
            if idle is not None and out:
                left = min(left, idle)
            self.sock.settimeout(left)
            try:
                chunk = self.sock.recv(65536)
            except (socket.timeout, TimeoutError):
                if idle is not None and out:
                    break
                continue
            except OSError as e:
                raise AgentError(f"reading from the agent failed: {e}") from None
            if not chunk:
                raise AgentError("the agent closed the connection")
            self.buf += chunk
            *done, self.buf = self.buf.split(b"\n")
            for raw in done:
                line = raw.decode(errors="replace").strip()
                if not line:
                    continue
                out.append(line)
                if until and until(line):
                    return out
        return out


def _json(line: str) -> dict | None:
    if not line.startswith("{"):
        return None
    try:
        obj = json.loads(line)
    except json.JSONDecodeError:
        return None
    return obj if isinstance(obj, dict) else None


def _is_ack(cmd: str) -> Callable[[str], bool]:
    word = cmd.split(" ", 1)[0]            # "INJECT_IPC_FLOOD 20" is acked as INJECT_IPC_FLOOD
    return lambda line: (_json(line) or {}).get("ack") == word


def _find_ack(cmd: str, lines: list[str]) -> dict | None:
    word = cmd.split(" ", 1)[0]
    for line in lines:
        obj = _json(line)
        if obj and obj.get("ack") == word:
            return obj
    return None


def _request(cmd: str) -> dict:
    """Send one command and return its JSON ack."""
    with Link() as link:
        link.send(cmd)
        lines = link.lines(TIMEOUT, until=_is_ack(cmd))
    ack = _find_ack(cmd, lines)
    if ack is None:
        raise AgentError(f"no reply to {cmd} within {TIMEOUT:g} s (got {len(lines)} other line(s))")
    return ack


def _unsupported(ack: dict) -> bool:
    return ack.get("ok") is False and "unknown command" in str(ack.get("error", ""))


def _agent() -> str:
    return f"{HOST}:{PORT}"


def _fail(e: Exception) -> dict:
    return {"ok": False, "agent": _agent(), "error": str(e)}


# --------------------------------------------------------------------------- parsing

def _summarize(lines: list[str]) -> dict:
    """Telemetry frames (lines with "seq", from sensor.c) and events (lines with "event")."""
    objs = [o for o in (_json(line) for line in lines) if o]
    frames = [o for o in objs if "seq" in o]
    events = [o for o in objs if "event" in o]
    states = Counter(str(f.get("state")) for f in frames)
    misses = sum(int(f.get("deadline_missed", 0)) + int(f.get("dropped", 0)) for f in frames)
    ok_rtts = [int(f.get("rtt_us", 0)) for f in frames if f.get("state") == "OK"]
    other = [line for line in lines if not _json(line)]
    return {
        "frames": len(frames),
        "states": dict(states),
        "deadline_misses": misses,
        "ok_rtt_us": {"avg": sum(ok_rtts) // len(ok_rtts), "max": max(ok_rtts)} if ok_rtts else None,
        "last_state": frames[-1].get("state") if frames else None,
        "events": events,
        "non_json_lines": other[:10],
    }


def _procs_view(procs: list[dict]) -> tuple[list[dict], list[str]]:
    """Name every thread state and flag the patterns behind FaultLab's known failures."""
    view, hints = [], []
    for p in procs:
        threads = []
        for t in p.get("threads", []):
            s = t.get("state")
            name = THREAD_STATES[s] if isinstance(s, int) and 0 <= s < len(THREAD_STATES) else str(s)
            threads.append({**t, "state_name": name})
        view.append({"name": p.get("name"), "pid": p.get("pid"), "threads": threads})

    by_name = {p["name"]: p for p in view}
    missing = [n for n in PIPELINE if n not in by_name]
    if missing:
        hints.append(f"not running: {', '.join(missing)}")
    sensor = by_name.get("sensor", {}).get("threads", [{}])[0]
    if sensor and (sensor.get("policy") != "FIFO" or sensor.get("prio") != SENSOR_PRIO):
        hints.append(f"sensor is {sensor.get('policy')} {sensor.get('prio')}, expected FIFO {SENSOR_PRIO}")
    for p in view:
        for t in p["threads"]:
            where = f"{p['name']} pid {p['pid']} tid {t.get('tid')}"
            if p["name"] != "ham" and isinstance(t.get("prio"), int) and t["prio"] >= 200:
                hints.append(f"{where} runs at prio {t['prio']}: HAM sends its pulses at 253 and a "
                             "receiver inherits that. Create its channel with _NTO_CHF_FIXED_PRIORITY.")
            if t["state_name"] == "STOPPED":
                hints.append(f"{where} is STOPPED (frozen, e.g. INJECT_FREEZE): HAM's CONDDEATH won't see it")
    ctrl = by_name.get("controller", {}).get("threads", [{}])[0]
    if sensor.get("state_name") == "REPLY" and ctrl.get("state_name") == "READY":
        hints.append(f"sensor (prio {sensor.get('prio')}) is REPLY-blocked while the controller is READY "
                     f"at prio {ctrl.get('prio')}: it has the message but no CPU. That is priority "
                     "inversion (inheritance off, or something between them holds the CPU).")
    return view, hints


def _get_procs() -> dict:
    ack = _request("GET_PROCS")
    view, hints = _procs_view(ack.get("procs", []))
    return {"ok": bool(ack.get("ok")), "agent": _agent(), "procs": view, "hints": hints}


# --------------------------------------------------------------------------- faults

def _inject(cmd: str, observe_s: float) -> dict:
    """Send an INJECT_* command. With observe_s > 0, stream telemetry and events for that
    long afterwards (STREAM_ON before, STREAM_OFF after) and summarize them."""
    observe_s = max(0.0, min(float(observe_s), 30.0))
    with Link() as link:
        if observe_s > 0:
            link.send("STREAM_ON")
            link.lines(TIMEOUT, until=_is_ack("STREAM_ON"))
        link.send(cmd)
        got = link.lines(TIMEOUT, until=_is_ack(cmd))
        ack = _find_ack(cmd, got)
        if ack is None:
            raise AgentError(f"no reply to {cmd} within {TIMEOUT:g} s")
        if _unsupported(ack):
            if observe_s > 0:
                link.send("STREAM_OFF")
            return {"ok": False, "supported": False, "agent": _agent(), "ack": ack,
                    "message": f"{cmd.split(' ')[0]} is not supported by this agent build "
                               "(it replied 'unknown command'). Update qnx/fault_agent.c and redeploy."}
        if not ack.get("ok"):
            if observe_s > 0:
                link.send("STREAM_OFF")
            return {"ok": False, "agent": _agent(), "ack": ack, "error": ack.get("error")}
        result: dict[str, Any] = {"ok": True, "agent": _agent(), "ack": ack}
        if observe_s > 0:
            seen = got + link.lines(observe_s)   # lines streamed before the ack count too
            link.send("STREAM_OFF")
            result["observed_s"] = observe_s
            result["observed"] = _summarize(seen)
        return result


def _safe(fn: Callable[[], dict]) -> dict:
    try:
        return fn()
    except AgentError as e:
        return _fail(e)


# --------------------------------------------------------------------------- server

mcp = _Server(
    "faultlab",
    instructions=(
        "FaultLab drives a QNX 8.0 real-time pipeline (a SCHED_FIFO 15 sensor at 50 Hz, a controller, "
        "an actuator; QNX HAM restarts the controller) through its fault agent. Read-only tools: ping, "
        "get_procs, get_telemetry, get_graph, get_report. Fault tools change the live system: "
        "inject_kill, inject_freeze, inject_cpu_hog, inject_ipc_flood, inject_hostage, inject_inversion, "
        "reset. run_smoke runs the repo's 13-check CI gate (about 30 s, injects every fault). "
        "Numbers come from QEMU software emulation: trust behaviour, not absolute timing."
    ),
)

RO = ToolAnnotations(readOnlyHint=True, idempotentHint=True, openWorldHint=False)
FAULT = ToolAnnotations(readOnlyHint=False, destructiveHint=True, idempotentHint=False, openWorldHint=False)


@mcp.tool(annotations=RO)
def ping() -> dict:
    """Check that the FaultLab fault agent answers (PING -> PONG) and how long the round trip took.
    Call this first. ok=false with an error means QNX or the backend is not up."""
    def run() -> dict:
        t0 = time.monotonic()
        with Link() as link:
            link.send("PING")
            lines = link.lines(TIMEOUT, until=lambda line: line == "PONG")
        ms = round((time.monotonic() - t0) * 1000, 1)
        return {"ok": "PONG" in lines, "agent": _agent(), "reply": lines[-1] if lines else None,
                "round_trip_ms": ms}
    return _safe(run)


@mcp.tool(annotations=RO)
def get_procs() -> dict:
    """Live QNX process table of the FaultLab programs (ham, watchdog, sensor, controller, actuator,
    fault_agent), read by the agent from /proc/<pid>/ctl with devctl(DCMD_PROC_TIDSTATUS).
    Each thread has tid, prio (its priority right now, including inherited priority), policy
    (FIFO/RR/OTHER), state (QNX integer) and state_name (RECEIVE, REPLY, SEND, READY, STOPPED...).
    'hints' flags known failure patterns: a missing process, the sensor not at FIFO 15, a non-HAM
    thread stuck near prio 253 (inherited from HAM pulses), a STOPPED thread, and the sensor
    REPLY-blocked on a READY controller (priority inversion). The agent does not report which
    thread a blocked thread waits on; use get_graph for that if the agent supports it."""
    return _safe(_get_procs)


@mcp.tool(annotations=RO)
def get_telemetry() -> dict:
    """The recent tail (about 4 KB each) of the sensor's telemetry log and the events log
    (GET_TELEMETRY). Returns a summary: number of frames, frame states (OK, DEGRADED, STALLED,
    RECOVERING), deadline misses (late + dropped slots), round trip of OK frames, the last
    frame's state, and every event line (fault_injected, fault_cleared, controller_restarted with
    recovery_ms and recovery_engine QNX_HAM or WATCHDOG)."""
    def run() -> dict:
        with Link() as link:
            link.send("GET_TELEMETRY")
            lines = link.lines(2.0, idle=0.4)
        return {"ok": True, "agent": _agent(), **_summarize(lines)}
    return _safe(run)


@mcp.tool(annotations=RO)
def get_graph() -> dict:
    """The blocking graph: which thread is SEND-, REPLY- or otherwise blocked on which, and at
    what priority (GET_GRAPH). Use it after a FAIL to find who holds whom. If the agent build
    has no GET_GRAPH, returns supported=false plus the state-only process table from get_procs
    (states and priorities, without the blocked-on edges)."""
    def run() -> dict:
        ack = _request("GET_GRAPH")
        if _unsupported(ack):
            fallback = _get_procs()
            return {"ok": False, "supported": False, "agent": _agent(),
                    "message": "GET_GRAPH is not supported by this agent build (it replied "
                               "'unknown command'). Fallback: process states from GET_PROCS, "
                               "without blocked-on edges.",
                    "fallback": {"procs": fallback["procs"], "hints": fallback["hints"]}}
        return {"supported": True, "agent": _agent(), **ack}
    return _safe(run)


@mcp.tool(annotations=FAULT)
def inject_kill(observe_s: float = 3.0) -> dict:
    """SIGKILL the controller (INJECT_KILL). QNX HAM (or the watchdog fallback) should restart
    it: look for a controller_restarted event with recovery_ms and recovery_engine in
    observed.events, and observed.last_state == "OK". observe_s (0-30, default 3) is how long
    to stream telemetry and events afterwards; 0 returns right after the ack."""
    return _safe(lambda: _inject("INJECT_KILL", observe_s))


@mcp.tool(annotations=FAULT)
def inject_freeze(observe_s: float = 4.0) -> dict:
    """SIGSTOP the controller for 2.5 s, then SIGCONT (INJECT_FREEZE). The sensor's
    TimerTimeout should turn blocked sends into STALLED frames instead of hanging, HAM must
    NOT restart a frozen process, and frames return to OK after the thaw. observe_s 0-30,
    default 4."""
    return _safe(lambda: _inject("INJECT_FREEZE", observe_s))


@mcp.tool(annotations=FAULT)
def inject_cpu_hog(observe_s: float = 5.0) -> dict:
    """Start one SCHED_FIFO prio-25 busy thread per CPU for 2 s (INJECT_CPU_HOG). That is above
    the sensor's 15, so deadline misses are expected during the hog; the check is that the
    pipeline returns to OK afterwards. observe_s 0-30, default 5."""
    return _safe(lambda: _inject("INJECT_CPU_HOG", observe_s))


@mcp.tool(annotations=FAULT)
def inject_ipc_flood(prio: int = 8, observe_s: float = 3.0) -> dict:
    """8 SCHED_RR threads at priority `prio` (1-63, default 8) MsgSend to the controller nonstop
    for 2 s (INJECT_IPC_FLOOD <prio>). Below the sensor's 15, QNX's priority-ordered receive
    queue plus priority inheritance should keep sensor deadline misses at 0; at 20 the flood
    outranks the sensor and STALLED frames are the expected, correct result. The
    fault_cleared event carries msgs, the number of flood messages served. observe_s 0-30."""
    if not 1 <= int(prio) <= 63:
        return {"ok": False, "agent": _agent(), "error": "prio must be 1-63 (the agent's own limit)"}
    return _safe(lambda: _inject(f"INJECT_IPC_FLOOD {int(prio)}", observe_s))


@mcp.tool(annotations=FAULT)
def inject_hostage(arg: str | None = None, observe_s: float = 5.0) -> dict:
    """Hostage scenario (INJECT_HOSTAGE [arg]): a server that receives a client's message and
    never replies, so the client stays REPLY-blocked. Passed through to the agent as is; `arg`
    is appended verbatim if given. Returns supported=false if this agent build has no
    INJECT_HOSTAGE. observe_s 0-30, default 5."""
    cmd = "INJECT_HOSTAGE" + (f" {arg}" if arg else "")
    return _safe(lambda: _inject(cmd, observe_s))


@mcp.tool(annotations=FAULT)
def inject_inversion(arg: str | None = None, observe_s: float = 5.0) -> dict:
    """Priority-inversion scenario (INJECT_INVERSION [arg]): a medium-priority hog while the
    sensor waits on a server that can't inherit its priority. Passed through to the agent as
    is; `arg` is appended verbatim if given. Returns supported=false if this agent build has
    no INJECT_INVERSION. observe_s 0-30, default 5."""
    cmd = "INJECT_INVERSION" + (f" {arg}" if arg else "")
    return _safe(lambda: _inject(cmd, observe_s))


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=False, destructiveHint=False, idempotentHint=True))
def reset() -> dict:
    """End any running hog, flood or freeze now (RESET). A frozen controller gets SIGCONT when
    its freeze thread ends. Safe to call at any time."""
    return _safe(lambda: {"ok": True, "agent": _agent(), "ack": _request("RESET")})


def _parse_smoke(out: str) -> list[dict]:
    checks = []
    for line in out.splitlines():
        s = line.strip()
        if s.startswith(("PASS  ", "FAIL  ")):
            checks.append({"name": s[6:], "pass": s.startswith("PASS")})
    return checks


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=False, destructiveHint=True, idempotentHint=False))
def run_smoke(timeout_s: float = 120.0) -> dict:
    """Run FaultLab's CI gate, smoke_test.py from the repo, against the configured agent. It takes
    about 30 s and injects every fault in turn (kill, freeze, CPU hog, IPC flood at prio 8 and
    20), then prints 13 PASS/FAIL checks. verdict is PASS only if the script exits 0. Returns
    the parsed checks, the counts and the script's full output; get_report returns it again."""
    global _last_smoke
    script = REPO / "smoke_test.py"
    if not script.is_file():
        return {"ok": False, "error": f"{script} not found; set FAULTLAB_REPO to the FaultLab checkout"}
    code = ("import sys; sys.path.insert(0, sys.argv[1]); import smoke_test as s; "
            "s.HOST, s.PORT = sys.argv[2], int(sys.argv[3]); s.main()")
    t0 = time.time()
    try:
        p = subprocess.run([sys.executable, "-B", "-c", code, str(REPO), HOST, str(PORT)],
                           capture_output=True, text=True, timeout=timeout_s, cwd=REPO)
        out, err, rc = p.stdout, p.stderr, p.returncode
    except subprocess.TimeoutExpired as e:
        out = e.stdout.decode() if isinstance(e.stdout, bytes) else (e.stdout or "")
        err, rc = f"timed out after {timeout_s:g} s", None
    checks = _parse_smoke(out)
    passed = sum(c["pass"] for c in checks)
    verdict = "PASS" if rc == 0 else ("ERROR" if not checks else "FAIL")
    _last_smoke = {
        "source": "run_smoke (smoke_test.py) in this MCP session",
        "agent": _agent(),
        "started_at": time.strftime("%Y-%m-%dT%H:%M:%S%z", time.localtime(t0)),
        "duration_s": round(time.time() - t0, 1),
        "verdict": verdict, "exit_code": rc, "passed": passed, "total": len(checks),
        "failed": [c["name"] for c in checks if not c["pass"]],
        "checks": checks,
        "output": out[-12000:],
        "stderr": err[-4000:],
    }
    return {"ok": rc == 0, **_last_smoke}


@mcp.tool(annotations=RO)
def get_report(path: str | None = None) -> dict:
    """The latest resilience report. Without `path`: the last run_smoke result of this MCP
    session (verdict, failed checks, full output). With `path`: an audit report exported from
    the FaultLab dashboard's Resilience Suite (Export JSON or Export Markdown), relative to the
    FaultLab repo or absolute; a .json report is summarized (verdict, score, failed checks).
    docs/sample-audit-report.json is a recorded run from 12 Dec 2026, not a live result."""
    if path is None:
        if _last_smoke is None:
            return {"ok": False, "message": "No report yet in this session. Call run_smoke, or pass "
                    "path= to a report exported from the dashboard (Export JSON/Markdown)."}
        return {"ok": True, **_last_smoke}
    f = Path(path)
    f = f if f.is_absolute() else REPO / f
    if f.suffix.lower() not in (".json", ".md") or not f.is_file():
        return {"ok": False, "error": f"{f} is not an existing .json or .md report"}
    text = f.read_text(encoding="utf-8", errors="replace")
    if f.suffix.lower() == ".md":
        return {"ok": True, "source": str(f), "format": "markdown", "report": text[:20000]}
    try:
        r = json.loads(text)
    except json.JSONDecodeError as e:
        return {"ok": False, "error": f"{f}: not valid JSON ({e})"}
    phases = r.get("phases", [])
    return {
        "ok": True, "source": str(f), "format": "json",
        "generated_at": r.get("generated_at"), "verdict": r.get("verdict"),
        "score": r.get("score"), "max_score": r.get("max_score"),
        "critical_checks_passed": r.get("critical_checks_passed"),
        "phases": [{"id": p.get("id"), "title": p.get("title"), "fault": p.get("fault"),
                    "score": p.get("score"), "max": p.get("max"), "pass": p.get("pass"),
                    "metrics": p.get("metrics")} for p in phases],
        "failed_checks": [{"phase": p.get("id"), **c} for p in phases
                          for c in p.get("checks", []) if not c.get("pass")],
        "processes": r.get("processes"),
        "events": r.get("events"),
    }


def main() -> None:
    mcp.run()


if __name__ == "__main__":
    main()

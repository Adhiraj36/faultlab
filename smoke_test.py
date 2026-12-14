#!/usr/bin/env python3
"""smoke_test.py - check the FaultLab QNX backend end to end, from the Mac.

Talks to the fault agent on localhost:9090 (QEMU forwards it into QNX), reads
the live process table, streams telemetry, injects each fault in turn (kill,
freeze, CPU hog, IPC flood at prio 8 and at prio 20), then the v2 checks: the
Blocking Graph, a hostage rescued by server-monitor, priority inversion with and
without inheritance, a SCHED_SPORADIC hog. Prints PASS/FAIL; exit code 0 only if
every check passed.  usage: smoke_test.py [--junit out.xml]
Needs: ./run_qnx.sh --bg  and  ./backend.sh start  first. No extra packages.
"""
import json
import socket
import sys
import time
from collections import Counter
from xml.sax.saxutils import quoteattr

HOST, PORT = "localhost", 9090


class Agent:
    def __init__(self):
        self.sock = socket.create_connection((HOST, PORT), timeout=5)
        self.buf = b""

    def send(self, cmd):
        self.sock.sendall((cmd + "\n").encode())

    def collect(self, seconds):
        """All lines that arrive during the next `seconds`."""
        lines, end = [], time.time() + seconds
        while (left := end - time.time()) > 0:
            self.sock.settimeout(left)
            try:
                chunk = self.sock.recv(65536)
            except socket.timeout:
                break
            if not chunk:
                sys.exit("The fault agent closed the connection.")
            self.buf += chunk
            *done, self.buf = self.buf.split(b"\n")
            lines += [line.decode() for line in done if line]
        return lines


def parse(lines):
    objs = [json.loads(line) for line in lines if line.startswith("{")]
    tel = [o for o in objs if "seq" in o]
    events = [o for o in objs if "event" in o]
    acks = [o for o in objs if "ack" in o]
    return tel, events, acks


def report(name, tel, events):
    states = Counter(t["state"] for t in tel)
    # A frame slot can fail two ways: it ran late (deadline_missed), or it never
    # ran at all because an earlier frame overran (counted in "dropped").
    missed = sum(t["deadline_missed"] + t["dropped"] for t in tel)
    ok_rtts = [t["rtt_us"] for t in tel if t["state"] == "OK"] or [0]
    print(f"\n[{name}] {len(tel)} frames sent, {missed} deadline misses (late + dropped), "
          f"states {dict(states)}")
    print(f"  OK-frame round trip: avg {sum(ok_rtts) // len(ok_rtts)} us, max {max(ok_rtts)} us")
    for e in events:
        print("  event:", {k: v for k, v in e.items() if k != "ts_ms"})
    return states, missed


def detections(events, rule, client=None):
    return [e for e in events if e["event"] == "detector" and e["rule"] == rule
            and (client is None or e["client"] == client)]


def write_junit(path, checks, seconds):
    """JUnit XML, one testcase per check, for CI systems that render test results."""
    failed = sum(not ok for _, ok in checks)
    with open(path, "w") as f:
        f.write(f'<?xml version="1.0" encoding="UTF-8"?>\n<testsuite name="faultlab-smoke" '
                f'tests="{len(checks)}" failures="{failed}" time="{seconds:.1f}">\n')
        for name, ok in checks:
            f.write(f'  <testcase classname="faultlab" name={quoteattr(name)}>'
                    + ("" if ok else "<failure message=\"check failed\"/>") + "</testcase>\n")
        f.write("</testsuite>\n")


def main():
    junit = sys.argv[sys.argv.index("--junit") + 1] if "--junit" in sys.argv[:-1] else None
    started = time.time()
    checks = []
    agent = Agent()
    agent.send("PING")
    checks.append(("PING answered with PONG", "PONG" in agent.collect(1)))

    agent.send("GET_PROCS")
    _, _, acks = parse(agent.collect(1.5))
    procs = {p["name"]: p for a in acks if a["ack"] == "GET_PROCS" for p in a["procs"]}
    print("\n[GET_PROCS] (from /proc/<pid>/ctl via devctl)")
    for name, p in procs.items():
        print(f"  {name:12} pid {p['pid']:>8}  threads " +
              ", ".join(f"{t['policy']} {t['prio']}" for t in p["threads"]))
    sensor = procs.get("sensor", {"threads": [{}]})["threads"][0]
    checks.append(("GET_PROCS: pipeline listed, sensor is SCHED_FIFO priority 15",
                   {"sensor", "controller", "actuator", "watchdog", "fault_agent"} <= procs.keys()
                   and sensor.get("policy") == "FIFO" and sensor.get("prio") == 15))

    agent.send("STREAM_ON")
    tel, ev, _ = parse(agent.collect(3))
    states, missed = report("baseline, 3 s", tel, ev)
    checks.append(("baseline: frames flowing, zero deadline misses", len(tel) > 100 and missed == 0))

    agent.send("INJECT_KILL")
    tel, ev, acks = parse(agent.collect(3))
    report("INJECT_KILL, 3 s", tel, ev)
    restarts = [e for e in ev if e["event"] == "controller_restarted"]
    engine = restarts[0]["recovery_engine"] if restarts else "none"
    checks.append((f"kill: controller restarted by {engine}, recovery_ms logged",
                   bool(restarts) and restarts[0]["recovered"] == 1))
    checks.append(("kill: pipeline back to OK afterwards", bool(tel) and tel[-1]["state"] == "OK"))

    agent.send("INJECT_FREEZE")
    tel, ev, _ = parse(agent.collect(4))
    states, _ = report("INJECT_FREEZE, 4 s", tel, ev)
    checks.append(("freeze: sensor reported STALLED (blocked MsgSend timed out)", states["STALLED"] > 0))
    checks.append(("freeze: pipeline back to OK after SIGCONT", bool(tel) and tel[-1]["state"] == "OK"))

    agent.send("INJECT_CPU_HOG")
    tel, ev, _ = parse(agent.collect(5))
    _, missed = report("INJECT_CPU_HOG, 5 s", tel, ev)
    checks.append(("cpu hog: deadline misses detected", missed > 0))
    checks.append(("cpu hog: pipeline back to OK afterwards", bool(tel) and tel[-1]["state"] == "OK"))
    above = {e["server"] for e in detections(ev, "STARVATION", "sensor")}
    checks.append((f"cpu hog: STARVATION detector named what ran above the sensor ({', '.join(above) or 'none'})",
                   "fault_agent" in above))

    agent.send("INJECT_IPC_FLOOD")
    tel, ev, _ = parse(agent.collect(3))
    _, missed = report("INJECT_IPC_FLOOD (8 threads, prio 8), 3 s", tel, ev)
    flood = [e for e in ev if e["event"] == "fault_cleared" and e["fault"] == "IPC_FLOOD"]
    msgs = flood[0]["msgs"] if flood else 0
    checks.append((f"ipc flood: {msgs} low-priority messages hit the controller in 2 s", msgs > 1000))
    checks.append(("ipc flood: priority-ordered IPC kept the sensor at zero misses", missed == 0))

    agent.send("INJECT_IPC_FLOOD 20")
    tel, ev, _ = parse(agent.collect(3))
    states, missed = report("INJECT_IPC_FLOOD 20 (flood outranks the sensor), 3 s", tel, ev)
    checks.append(("contrast: a prio-20 flood DOES starve the sensor", missed > 0))
    checks.append(("contrast: STARVATION detector saw the sensor queued behind the flood",
                   bool(detections(ev, "STARVATION", "sensor"))))

    # v2: the Blocking Graph covers every process, not only the pipeline.
    agent.send("GET_GRAPH")
    _, _, acks = parse(agent.collect(2))
    graph = next((a for a in acks if a["ack"] == "GET_GRAPH"), {"procs": []})
    names = {p["name"] for p in graph["procs"]}
    print(f"\n[GET_GRAPH] {len(graph['procs'])} processes, sampler {graph.get('sampler')}")
    checks.append((f"GET_GRAPH: every process ({len(names)}), procnto and io-sock included",
                   {"procnto-smp-instr", "io-sock", "sensor", "controller"} <= names))

    # v2: hostage. The controller holds the sensor's message on an _NTO_CHF_UNBLOCK channel and is
    # frozen; server-monitor (started by the agent) kills it, HAM restarts it.
    agent.send("SERVER_MONITOR on")
    agent.send("INJECT_HOSTAGE")
    tel, ev, _ = parse(agent.collect(3.5))
    report("INJECT_HOSTAGE (server-monitor on), 3.5 s", tel, ev)
    freed = [e for e in ev if e["event"] == "fault_cleared" and e["fault"] == "HOSTAGE" and e.get("held")]
    held = freed[0]["held_ms"] if freed else None
    checks.append((f"hostage: the sensor was freed in {held} ms (< 500), by {freed[0]['freed_by'] if freed else '-'}",
                   held is not None and held < 500))

    # v2: priority inversion. Fixed-priority channel: the failure must happen and be detected
    # (it reproduces about 4 runs in 5 under emulation, so one retry, reported). Then inheritance.
    for attempt in (1, 2):
        agent.send("INJECT_INVERSION")
        tel, ev, _ = parse(agent.collect(4.5))
        _, missed = report(f"INJECT_INVERSION (fixed priority, attempt {attempt}), 4.5 s", tel, ev)
        if detections(ev, "PRIORITY_INVERSION", "sensor"):
            break
    checks.append((f"inversion: PRIORITY_INVERSION detected, {missed} misses (attempt {attempt} of 2)",
                   bool(detections(ev, "PRIORITY_INVERSION", "sensor")) and missed >= 50))
    agent.send("INJECT_INVERSION inherit")
    tel, ev, _ = parse(agent.collect(4.5))
    _, missed = report("INJECT_INVERSION inherit, 4.5 s", tel, ev)
    checks.append((f"inversion: with inheritance, no detection and {missed} misses (<= 10)",
                   not detections(ev, "PRIORITY_INVERSION") and missed <= 10))

    # v2: the same prio-25 hog with a SCHED_SPORADIC budget.
    agent.send("INJECT_CPU_HOG sporadic")
    tel, ev, _ = parse(agent.collect(4.5))
    _, missed = report("INJECT_CPU_HOG sporadic, 4.5 s", tel, ev)
    checks.append((f"sporadic hog: {missed} misses (<= 5), no STARVATION of the sensor",
                   missed <= 5 and not detections(ev, "STARVATION", "sensor")))

    agent.send("STREAM_OFF")
    agent.collect(0.5)
    agent.send("GET_TELEMETRY")
    tel, ev, _ = parse(agent.collect(2))
    checks.append(("GET_TELEMETRY returned recent lines", len(tel) > 0 and len(ev) > 0))

    print("\n=== Smoke test ===")
    for name, ok in checks:
        print(f"  {'PASS' if ok else 'FAIL'}  {name}")
    passed = sum(ok for _, ok in checks)
    print(f"\n{passed}/{len(checks)} checks passed")
    if junit:
        write_junit(junit, checks, time.time() - started)
        print(f"JUnit XML: {junit}")
    sys.exit(0 if passed == len(checks) else 1)


if __name__ == "__main__":
    main()

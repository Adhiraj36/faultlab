#!/usr/bin/env python3
"""smoke_test.py - check the FaultLab QNX backend end to end, from the Mac.

Talks to the fault agent on localhost:9090 (QEMU forwards it into QNX), reads
the live process table, streams telemetry, injects each fault in turn (kill,
freeze, CPU hog, IPC flood at prio 8 and at prio 20) and prints PASS/FAIL.
Needs: ./run_qnx.sh --bg  and  ./backend.sh start  first. No extra packages.
"""
import json
import socket
import sys
import time
from collections import Counter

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


def main():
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
    sys.exit(0 if passed == len(checks) else 1)


if __name__ == "__main__":
    main()

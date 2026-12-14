#!/usr/bin/env python3
"""graph_vs_pidin.py - check the Blocking Graph against QNX's own pidin, at the same moment.

Sends GET_GRAPH to the fault agent and runs `pidin` over ssh in parallel, then compares, for every
thread that both show as SEND- or REPLY-blocked, the pid it is blocked on (pidin's Blocked column).
Threads whose state changed between the two reads (a few ms apart) are listed separately, not hidden.

    python3 tools/graph_vs_pidin.py [scenario]      scenario: quiet (default) | freeze-actuator | flood
Exit code 0 only if every thread seen blocked by both agrees on the server pid. (SEND and REPLY can
swap between the two reads while a server works through its queue; that is shown, not counted.)
Uses FAULTLAB_SSH_PORT (default 2222).
"""
import json
import os
import socket
import subprocess
import sys
import threading
import time

PORT = os.environ.get("FAULTLAB_SSH_PORT", "2222")
SSH = ["ssh", "-p", PORT, "-i", os.path.expanduser("~/.ssh/faultlab_qnx"), "-o", "ConnectTimeout=10", "root@localhost"]


def agent(cmd, ack, wait=5.0):
    s = socket.create_connection(("localhost", 9090), timeout=5)
    s.sendall((cmd + "\n").encode())
    buf, end = b"", time.time() + wait
    while time.time() < end:
        while b"\n" in buf:
            line, buf = buf.split(b"\n", 1)
            if line.startswith(b'{"ack":"' + ack.encode()):
                return json.loads(line)
        s.settimeout(max(0.05, end - time.time()))
        try:
            buf += s.recv(1 << 20)
        except socket.timeout:
            pass
    sys.exit(f"no {ack} reply")


def main():
    scenario = sys.argv[1] if len(sys.argv) > 1 else "quiet"
    if scenario == "freeze-actuator":
        print(agent("INJECT_FREEZE actuator 6000", "INJECT_FREEZE"))
        time.sleep(2.5)                      # let the sampler see the chain settle
    if scenario == "flood":
        print(agent("INJECT_IPC_FLOOD 8", "INJECT_IPC_FLOOD"))
        time.sleep(0.6)
    graph, pidin = {}, {}
    # Start ssh first (it takes ~100 ms to connect), and ask the agent while pidin runs.
    proc = subprocess.Popen(SSH + ['sleep 0.15; pidin -F "%a %b %N %p %J %B"'], stdout=subprocess.PIPE, text=True)
    t = threading.Thread(target=lambda: graph.update(agent("GET_GRAPH", "GET_GRAPH")))
    time.sleep(0.25)
    t.start()
    out, _ = proc.communicate()
    t.join()
    for line in out.splitlines()[1:]:
        f = line.split()
        if len(f) >= 6 and f[-2] in ("SEND", "REPLY"):
            pidin[(int(f[0]), int(f[1]))] = (f[2], f[-2], int(f[-1]))
    names = {p["pid"]: p["name"] for p in graph["procs"]}
    ours = {(p["pid"], t["tid"]): (p["name"], t["state"], t["on"])
            for p in graph["procs"] for t in p["threads"] if t["state"] in ("SEND", "REPLY")}
    both = sorted(set(ours) & set(pidin))
    print(f"scenario: {scenario} · GET_GRAPH snapshot t_ms {graph['t_ms']} · "
          f"{len(graph['procs'])} processes, {sum(len(p['threads']) for p in graph['procs'])} threads")
    print(f"{'pid':>9} {'tid':>3} {'name':18} {'GET_GRAPH':18} {'pidin':18} match")
    bad = 0
    for k in both:
        (name, st, on), (_, pst, pon) = ours[k], pidin[k]
        ok = on == pon
        bad += not ok
        print(f"{k[0]:>9} {k[1]:>3} {name:18} {st + ' ' + str(on):18} {pst + ' ' + str(pon):18} {'yes' if ok else 'NO'}"
              f"   ({names.get(on, '?')})")
    only = [(k, "GET_GRAPH", ours[k]) for k in set(ours) - set(pidin)] + \
           [(k, "pidin", pidin[k]) for k in set(pidin) - set(ours)]
    for k, who, v in sorted(only):
        reason = "pidin's own ssh/pidin/grep processes" if k[0] not in names else "state changed between the two reads"
        print(f"  only in {who}: pid {k[0]} tid {k[1]} {v} ({reason})")
    print(f"\n{len(both) - bad}/{len(both)} blocked threads agree on the server pid")
    sys.exit(0 if both and not bad else 1)


if __name__ == "__main__":
    main()

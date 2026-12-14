#!/usr/bin/env python3
"""mock_agent.py - a stand-in for qnx/fault_agent.c that replays recorded replies.

It speaks the agent's protocol (one command per line, JSON replies) and answers from
fixtures/replies.json, which build_fixtures.py copies from real FaultLab runs. It never
invents values: commands it has no recording for get the agent's own error format.
Faults don't "happen" here; after an INJECT_* ack, a streaming client gets the event
lines recorded for that fault.

Standalone, for trying the MCP server by hand (never on 9090, the real agent's port):
    python tests/mock_agent.py --port 19090
"""
import argparse
import json
import socket
import threading
import time
from pathlib import Path

FIXTURES = Path(__file__).resolve().parent / "fixtures" / "replies.json"
REAL_AGENT_PORT = 9090


class MockAgent:
    def __init__(self, host: str = "127.0.0.1", port: int = 0, stream_delay: float = 0.05,
                 version: str = "v1", graph: str | None = None, history: str | None = None):
        """version "v1": the released agent (no GET_GRAPH). "v2": also answers the v2 commands
        that have a recording ("v2:<CMD>" entries); others stay unknown. graph / history pick an
        alternate GET_GRAPH / GET_GRAPH_HISTORY recording (e.g. "freeze-actuator", "cpu-hog").
        A command with several recorded trials replays them in recorded order, then repeats."""
        self.version, self.alt = version, {"GET_GRAPH": graph, "GET_GRAPH_HISTORY": history}
        self.monitor = True              # the v2 agent starts server-monitor with itself
        self.next_trial: dict[str, int] = {}
        if port == REAL_AGENT_PORT:
            raise SystemExit("refusing port 9090: that's the real fault agent's port")
        self.fx = json.loads(FIXTURES.read_text())
        self.err = self.fx["_errors"]
        self.stream_delay = stream_delay
        self.received: list[str] = []
        self.lock = threading.Lock()
        self.srv = socket.create_server((host, port))
        self.host, self.port = self.srv.getsockname()[:2]
        assert self.port != REAL_AGENT_PORT
        self._stop = False

    # -- protocol --------------------------------------------------------------------
    def replies(self, cmd: str) -> tuple[list[str], list[str]]:
        """(lines sent at once, lines streamed afterwards if the client is streaming)."""
        word, _, arg = cmd.partition(" ")
        if word == "INJECT_IPC_FLOOD":
            p = int(arg) if arg.strip().lstrip("-").isdigit() else 8   # atoi(), default 8
            if not 1 <= p <= 63:
                return [self.err["prio"] % word], []
            key = f"INJECT_IPC_FLOOD {p}"
            if key not in self.fx:   # only prio 8 and 20 were recorded
                return [json.dumps({"ack": word, "ok": False, "error": f"mock: no recording for prio {p}"},
                                   separators=(",", ":"))], []
        else:
            key = cmd if cmd in self.fx else word
        if key in ("STREAM_ON", "STREAM_OFF", "RESET"):
            return [self.err["plain_ack"] % key], []
        entry = self.v2_entry(cmd, word) if self.version == "v2" else None
        entry = entry or self.fx.get(key)
        if entry is None or key.startswith(("_", "v2:")):
            return [self.err["unknown"] % word], []
        return list(entry["reply"]), list(entry.get("stream", []))

    def v2_entry(self, cmd: str, word: str) -> dict | None:
        if word == "SERVER_MONITOR":
            self.monitor = cmd.split(" ")[1:2] != ["off"]
            return self.fx.get(f"v2:SERVER_MONITOR {'on' if self.monitor else 'off'}")
        if (word == "INJECT_HOSTAGE" and {"plain", "fixed"} & set(cmd.split())) or \
                (word == "INJECT_CPU_HOG" and "sporadic" in cmd.split()):
            return {"reply": [json.dumps({"ack": word, "ok": False, "error": f"mock: no recording for {cmd}"},
                                         separators=(",", ":"))]}
        name = f"{word} monitor_{'on' if self.monitor else 'off'}" if word == "INJECT_HOSTAGE" else cmd
        entry = self.fx.get(f"v2:{name}") or self.fx.get(f"v2:{word}")
        if entry and self.alt.get(word):
            entry = {"reply": entry["alt"][self.alt[word]]}
        if entry and "trials" in entry:
            k = f"v2:{name}"
            i = self.next_trial.get(k, 0)
            self.next_trial[k] = (i + 1) % len(entry["trials"])
            entry = entry["trials"][i]
        return entry

    def serve_client(self, conn: socket.socket) -> None:
        streaming, buf = False, b""
        with conn:
            while not self._stop:
                try:
                    chunk = conn.recv(4096)
                except OSError:
                    return
                if not chunk:
                    return
                buf += chunk
                while b"\n" in buf:
                    raw, buf = buf.split(b"\n", 1)
                    cmd = raw.decode(errors="replace").strip("\r")
                    with self.lock:
                        self.received.append(cmd)
                    if cmd in ("STREAM_ON", "STREAM_OFF"):
                        streaming = cmd == "STREAM_ON"
                    now, later = self.replies(cmd)
                    try:
                        conn.sendall("".join(line + "\n" for line in now).encode())
                        for line in later if streaming else []:
                            time.sleep(self.stream_delay)
                            conn.sendall((line + "\n").encode())
                    except OSError:
                        return

    def serve_forever(self) -> None:
        self.srv.settimeout(0.2)
        while not self._stop:
            try:
                conn, _ = self.srv.accept()
            except (socket.timeout, TimeoutError):
                continue
            except OSError:
                return
            threading.Thread(target=self.serve_client, args=(conn,), daemon=True).start()

    def start(self) -> "MockAgent":
        threading.Thread(target=self.serve_forever, daemon=True).start()
        return self

    def stop(self) -> None:
        self._stop = True
        self.srv.close()


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=19090)
    ap.add_argument("--version", choices=("v1", "v2"), default="v1")
    ap.add_argument("--graph", choices=("freeze-actuator", "flood"), help="alternate GET_GRAPH recording")
    ap.add_argument("--history", choices=("cpu-hog",), help="alternate GET_GRAPH_HISTORY recording")
    a = ap.parse_args()
    m = MockAgent(a.host, a.port, version=a.version, graph=a.graph, history=a.history)
    print(f"mock fault agent on {m.host}:{m.port} (replays {FIXTURES.name})", flush=True)
    try:
        m.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()

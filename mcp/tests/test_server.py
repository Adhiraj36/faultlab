"""End-to-end tests: the MCP server, spawned over stdio, against the mock fault agent.

Run from mcp/:  .venv/bin/python -m unittest discover -s tests -v

The mock listens on an ephemeral port; every server under test gets FAULTLAB_PORT set to it
explicitly. Nothing here connects to 9090, the real agent's port.
"""
import json
import os
import socket
import sys
import tempfile
import unittest
from pathlib import Path

from mcp import ClientSession
from mcp.client.stdio import StdioServerParameters, stdio_client

sys.path.insert(0, str(Path(__file__).resolve().parent))
from mock_agent import REAL_AGENT_PORT, MockAgent  # noqa: E402

MCP_DIR = Path(__file__).resolve().parents[1]
REPO = MCP_DIR.parent
SERVER = MCP_DIR / "faultlab_mcp.py"
EXPECTED_TOOLS = {
    "ping", "get_procs", "get_telemetry", "get_graph", "get_graph_history", "inject_kill", "inject_freeze",
    "inject_cpu_hog", "inject_ipc_flood", "inject_hostage", "inject_inversion", "reset",
    "run_smoke", "get_report", "server_monitor",
}


def server_params(port: int) -> StdioServerParameters:
    assert port != REAL_AGENT_PORT, "tests must never target the real agent"
    env = {k: v for k, v in os.environ.items() if not k.startswith("FAULTLAB_")}
    env.update(FAULTLAB_HOST="127.0.0.1", FAULTLAB_PORT=str(port),
               FAULTLAB_REPO=str(REPO), FAULTLAB_TIMEOUT="3")
    return StdioServerParameters(command=sys.executable, args=[str(SERVER)], env=env)


def data(result) -> dict:
    """A tool result's structured content (dict-returning tools)."""
    is_error = getattr(result, "is_error", None)                # mcp 2.x
    is_error = result.isError if is_error is None else is_error  # mcp 1.x
    assert not is_error, result.content
    sc = getattr(result, "structured_content", None)
    sc = result.structuredContent if sc is None and hasattr(result, "structuredContent") else sc
    if sc is None:                                  # plain dict returns arrive as JSON text
        return json.loads(result.content[0].text)
    return sc.get("result", sc) if isinstance(sc, dict) and set(sc) == {"result"} else sc


def each_test_in_a_session(cls):
    """Run every test_* coroutine inside its own stdio session, opened and closed in the
    test's own task (anyio cancel scopes can't span asyncSetUp and asyncTearDown)."""
    for name, fn in list(vars(cls).items()):
        if name.startswith("test_"):
            def make(fn):
                async def wrapper(self):
                    async with stdio_client(server_params(self.mock.port)) as (read, write):
                        async with ClientSession(read, write) as sess:
                            await sess.initialize()
                            self.s = sess
                            await fn(self)
                wrapper.__name__, wrapper.__doc__ = fn.__name__, fn.__doc__
                return wrapper
            setattr(cls, name, make(fn))
    return cls


@each_test_in_a_session
class AgainstMock(unittest.IsolatedAsyncioTestCase):
    """Each test opens its own stdio session inside its own task (anyio needs that)."""

    def setUp(self):
        self.mock = MockAgent().start()

    def tearDown(self):
        self.mock.stop()

    async def call(self, name, **args):
        return data(await self.s.call_tool(name, args))

    async def test_lists_every_tool(self):
        names = {t.name for t in (await self.s.list_tools()).tools}
        self.assertEqual(names, EXPECTED_TOOLS)

    async def test_ping(self):
        r = await self.call("ping")
        self.assertTrue(r["ok"])
        self.assertEqual(r["reply"], "PONG")
        self.assertEqual(r["agent"], f"127.0.0.1:{self.mock.port}")

    async def test_get_procs(self):
        r = await self.call("get_procs")
        self.assertTrue(r["ok"])
        by = {p["name"]: p for p in r["procs"]}
        self.assertEqual(by["sensor"]["threads"][0]["policy"], "FIFO")
        self.assertEqual(by["sensor"]["threads"][0]["prio"], 15)
        self.assertEqual(by["sensor"]["threads"][0]["state_name"], "NANOSLEEP")
        self.assertEqual(by["fault_agent"]["threads"][0]["state_name"], "REPLY")
        self.assertEqual(len(r["procs"]), 7)
        # ham's own 253 threads are normal; nothing else is at 253 in this snapshot
        self.assertEqual(r["hints"], [])

    async def test_get_telemetry_events(self):
        r = await self.call("get_telemetry")
        self.assertTrue(r["ok"])
        self.assertEqual(r["frames"], 0)          # no raw telemetry line is recorded anywhere
        self.assertEqual([e["event"] for e in r["events"]],
                         ["fault_injected", "controller_restarted", "fault_injected",
                          "fault_cleared", "fault_injected", "fault_cleared"])

    async def test_inject_kill_observes_restart(self):
        r = await self.call("inject_kill", observe_s=0.5)
        self.assertTrue(r["ok"])
        self.assertEqual(r["ack"], {"ack": "INJECT_KILL", "ok": True, "pid": 3235857, "prio": 0})
        restarted = [e for e in r["observed"]["events"] if e["event"] == "controller_restarted"]
        self.assertEqual(restarted[0]["recovery_engine"], "QNX_HAM")
        self.assertEqual(restarted[0]["recovery_ms"], 16.929)
        self.assertEqual(self.mock.received, ["STREAM_ON", "INJECT_KILL", "STREAM_OFF"])

    async def test_inject_kill_without_observing(self):
        r = await self.call("inject_kill", observe_s=0)
        self.assertTrue(r["ok"])
        self.assertNotIn("observed", r)
        self.assertEqual(self.mock.received, ["INJECT_KILL"])

    async def test_inject_freeze(self):
        r = await self.call("inject_freeze", observe_s=0.5)
        cleared = [e for e in r["observed"]["events"] if e["event"] == "fault_cleared"]
        self.assertEqual(cleared[0]["fault"], "FREEZE")

    async def test_inject_cpu_hog(self):
        r = await self.call("inject_cpu_hog", observe_s=0.5)
        self.assertEqual(r["ack"]["prio"], 25)
        self.assertEqual(r["observed"]["events"][0]["fault"], "CPU_HOG")

    async def test_inject_ipc_flood_below_and_above_sensor(self):
        low = await self.call("inject_ipc_flood", prio=8, observe_s=0.5)
        self.assertEqual(low["observed"]["events"][-1]["msgs"], 11908)
        high = await self.call("inject_ipc_flood", prio=20, observe_s=0.5)
        self.assertEqual(high["observed"]["events"][-1]["msgs"], 12953)
        self.assertIn("INJECT_IPC_FLOOD 8", self.mock.received)
        self.assertIn("INJECT_IPC_FLOOD 20", self.mock.received)

    async def test_flood_prio_checked_before_sending(self):
        r = await self.call("inject_ipc_flood", prio=99)
        self.assertFalse(r["ok"])
        self.assertNotIn("INJECT_IPC_FLOOD 99", self.mock.received)

    async def test_reset(self):
        r = await self.call("reset")
        self.assertEqual(r["ack"], {"ack": "RESET", "ok": True})

    async def test_unsupported_commands_on_this_agent_build(self):
        for tool, cmd in (("inject_hostage", "INJECT_HOSTAGE"), ("inject_inversion", "INJECT_INVERSION")):
            r = await self.call(tool, observe_s=0.2)
            self.assertFalse(r["supported"], tool)
            self.assertIn("not supported", r["message"])
            self.assertIn(cmd, self.mock.received)
        g = await self.call("get_graph")
        self.assertFalse(g["supported"])
        self.assertEqual(len(g["fallback"]["procs"]), 7)
        h = await self.call("get_graph_history", seconds=10)
        self.assertFalse(h["supported"])
        self.assertIn("GET_GRAPH_HISTORY 10", self.mock.received)
        m = await self.call("server_monitor", on=False)
        self.assertFalse(m["supported"])

    async def test_v2_argument_forms_on_the_wire(self):
        # Agent v2's syntax (qnx/fault_agent.c handle() on v2). The v1 mock ignores the
        # arguments like the v1 agent; only the command lines we send are checked here.
        await self.call("get_graph")
        await self.call("inject_kill", target="controller", force=True, observe_s=0)
        await self.call("inject_kill", force=True, observe_s=0)
        await self.call("inject_freeze", target=1234, ms=1000, observe_s=0)
        await self.call("inject_cpu_hog", sporadic=True, observe_s=0)
        await self.call("inject_hostage", target="controller", ms=2000, channel="fixed", observe_s=0)
        await self.call("inject_inversion", observe_s=0)
        await self.call("inject_inversion", inherit=True, observe_s=0)
        await self.call("server_monitor", on=True)
        self.assertEqual(self.mock.received, [
            "GET_GRAPH", "GET_PROCS",   # GET_PROCS: the unsupported-graph fallback
            "INJECT_KILL controller force", "INJECT_KILL force", "INJECT_FREEZE 1234 1000",
            "INJECT_CPU_HOG sporadic", "INJECT_HOSTAGE controller 2000 fixed",
            "INJECT_INVERSION", "INJECT_INVERSION inherit", "SERVER_MONITOR on"])

    async def test_bad_arguments_never_reach_the_agent(self):
        for tool, args in (("inject_kill", {"target": "two words"}), ("inject_freeze", {"ms": 500}),
                           ("inject_hostage", {"channel": "fixed"}), ("inject_hostage", {"channel": "x"}),
                           ("inject_hostage", {"target": "controller", "ms": 0}),
                           ("get_graph_history", {"seconds": 0})):
            r = await self.call(tool, **args)
            self.assertFalse(r["ok"], (tool, args))
        self.assertEqual(self.mock.received, [])

    async def test_get_report_from_file_and_none_yet(self):
        none = await self.call("get_report")
        self.assertFalse(none["ok"])
        r = await self.call("get_report", path="docs/sample-audit-report.json")
        self.assertEqual((r["verdict"], r["score"], r["max_score"]), ("PASS", 100, 100))
        self.assertEqual(r["failed_checks"], [])
        md = await self.call("get_report", path="docs/sample-audit-report.md")
        self.assertIn("PASS (100/100)", md["report"])
        bad = await self.call("get_report", path="smoke_test.py")
        self.assertFalse(bad["ok"])

    async def test_run_smoke_then_report(self):
        # The real smoke_test.py, aimed at the mock. The mock has no telemetry frames, so
        # the frame-based checks must FAIL; the ones the recordings cover must PASS.
        junit = Path(tempfile.mkdtemp()) / "smoke.xml"
        r = await self.s.call_tool("run_smoke", {"timeout_s": 90, "junit_path": str(junit)},
                                   read_timeout_seconds=120)
        r = data(r)
        self.assertEqual(r["verdict"], "FAIL")
        self.assertEqual(r["exit_code"], 1)
        self.assertEqual(r["total"], 13)
        passed = {c["name"] for c in r["checks"] if c["pass"]}
        self.assertIn("PING answered with PONG", passed)
        self.assertIn("GET_PROCS: pipeline listed, sensor is SCHED_FIFO priority 15", passed)
        self.assertIn("kill: controller restarted by QNX_HAM, recovery_ms logged", passed)
        self.assertIn("baseline: frames flowing, zero deadline misses", r["failed"])
        self.assertIn("not written", r["junit"])   # v1 smoke_test.py has no --junit
        rep = await self.call("get_report")
        self.assertEqual(rep["verdict"], "FAIL")
        self.assertEqual(rep["total"], 13)


@each_test_in_a_session
class AgainstMockV2(unittest.IsolatedAsyncioTestCase):
    """The mock playing agent v2 with Session A's recordings (see fixtures/replies.json)."""
    graph = history = None

    def setUp(self):
        self.mock = MockAgent(version="v2", graph=self.graph, history=self.history).start()

    def tearDown(self):
        self.mock.stop()

    async def call(self, name, **args):
        return data(await self.s.call_tool(name, args))

    async def test_get_graph_quiet(self):
        r = await self.call("get_graph")
        self.assertTrue(r["ok"] and r["supported"])
        self.assertEqual((r["processes"], r["alerts"], r["sampler"]["prio"]), (23, [], 45))
        self.assertEqual(len(r["edges"]), 2)
        self.assertEqual(r["graph"]["ack"], "GET_GRAPH")          # the agent's JSON, unchanged
        self.assertEqual(r["graph"]["procs"][0]["name"], "procnto-smp-instr")
        self.assertEqual(self.mock.received, ["GET_GRAPH"])       # no GET_PROCS fallback

    async def test_get_graph_history_digest(self):
        r = await self.call("get_graph_history", seconds=12)
        self.assertTrue(r["ok"] and r["supported"])
        self.assertEqual(r["snapshots"], 60)
        self.assertNotIn("history", r)
        self.assertTrue(r["edges"])
        full = await self.call("get_graph_history", seconds=12, full=True)
        self.assertEqual(full["history"]["ack"], "GET_GRAPH_HISTORY")

    async def test_v2_acks_name_the_target(self):
        r = await self.call("inject_freeze", target="actuator", observe_s=0)
        self.assertEqual(r["ack"], {"ack": "INJECT_FREEZE", "ok": True, "pid": 1859586,
                                    "target": "actuator", "prio": 0})
        f = await self.call("inject_ipc_flood", prio=8, observe_s=0)
        self.assertEqual((f["ack"]["target"], f["ack"]["prio"]), ("controller", 8))

    async def test_server_monitor_on_off(self):
        on = await self.call("server_monitor", on=True)
        self.assertEqual((on["ack"]["running"], on["ack"]["max_unblock_ms"]), (True, 100))
        off = await self.call("server_monitor", on=False)
        self.assertEqual((off["ack"]["running"], off["ack"]["pid"]), (False, 0))

    async def test_hostage_trials_with_server_monitor(self):
        # A's 5 recorded trials with server-monitor on (4 from A2, 1 from A5), replayed in order.
        r = [await self.call("inject_hostage", observe_s=0.6) for _ in range(5)]
        self.assertTrue(all(x["ok"] for x in r))
        first = r[0]["observed"]
        self.assertEqual(first["detections"][0]["rule"], "HOSTAGE")
        self.assertEqual(first["detections"][0]["server_state"], "STOPPED")
        self.assertEqual(first["detections"][1]["event"], "detector_cleared")
        freed = [next(e["freed_by"] for e in x["observed"]["events"] if e["event"] == "fault_cleared") for x in r]
        self.assertEqual(freed, ["released", "released", "server killed", "server killed", "server killed"])
        fifth = r[4]["observed"]["events"]
        self.assertEqual(fifth[0]["event"], "fault_injected")       # A5: the final build's event
        self.assertEqual(r[4]["ack"]["channel"], fifth[0]["channel"])
        third = r[2]["observed"]
        restarted = [e for e in third["events"] if e["event"] == "controller_restarted"]
        self.assertEqual(restarted[0]["recovery_ms"], 16.352)
        # real telemetry frames (as A's script printed them): the frame summary runs on them
        self.assertEqual(third["frames"], 3)
        self.assertEqual(third["states"], {"RECOVERING": 3})
        self.assertEqual(third["deadline_misses"], 3 + 7)

    async def test_hostage_without_server_monitor_waits_for_sigcont(self):
        await self.call("server_monitor", on=False)
        r = await self.call("inject_hostage", observe_s=0.6)
        cleared = next(e for e in r["observed"]["events"] if e["event"] == "fault_cleared")
        self.assertEqual((cleared["freed_by"], cleared["held_ms"]), ("SIGCONT", 2012))
        self.assertEqual(r["ack"]["server_monitor"], 0)
        self.assertIn("DEGRADED", r["observed"]["states"])

    async def test_fifo_hog_starves_threads_above_prio_10(self):
        r = await self.call("inject_cpu_hog", observe_s=0.6)
        self.assertEqual(r["ack"]["policy"], "SCHED_FIFO")
        fired = [d for d in r["observed"]["detections"] if d["event"] == "detector"]
        self.assertEqual({d["rule"] for d in fired}, {"STARVATION"})
        self.assertEqual({d["client"] for d in fired}, {"sensor", "io-sock", "devb-virtio"})
        self.assertTrue(all(d["client_state"] == "READY" and d["server"] == "fault_agent"
                            and d["server_state"] == "RUNNING" for d in fired))
        cleared = [d for d in r["observed"]["detections"] if d["event"] == "detector_cleared"]
        self.assertEqual([d["tid"] for d in cleared], [0, 0, 0])   # one episode per process pair
        sporadic = await self.call("inject_cpu_hog", sporadic=True, observe_s=0)
        self.assertFalse(sporadic["ok"])                           # no sporadic ack is recorded
        self.assertIn("no recording", sporadic["error"])

    async def test_inversion_fixed_vs_inherit(self):
        fixed = await self.call("inject_inversion", observe_s=0.5)
        d = fixed["observed"]["detections"][0]
        self.assertEqual((d["rule"], d["client"], d["client_prio"], d["client_state"]),
                         ("PRIORITY_INVERSION", "sensor", 15, "REPLY"))
        self.assertEqual((d["server"], d["server_state"], d["server_prio"]), ("controller", "READY", 10))
        self.assertEqual(fixed["ack"]["channel"], "_NTO_CHF_FIXED_PRIORITY")
        inherit = await self.call("inject_inversion", inherit=True, observe_s=0.5)
        self.assertEqual(inherit["observed"]["detections"], [])
        self.assertEqual(inherit["ack"]["channel"], "0")
        self.assertEqual(self.mock.received[-3:], ["STREAM_ON", "INJECT_INVERSION inherit", "STREAM_OFF"])


@each_test_in_a_session
class AgainstMockV2Hostage(unittest.IsolatedAsyncioTestCase):
    """GET_GRAPH recorded while the actuator was frozen (a1-get-graph-freeze-actuator.json)."""

    def setUp(self):
        self.mock = MockAgent(version="v2", graph="freeze-actuator").start()

    def tearDown(self):
        self.mock.stop()

    async def test_graph_shows_the_chain_and_the_alert(self):
        r = data(await self.s.call_tool("get_graph", {}))
        self.assertEqual(r["alerts"][0]["rule"], "HOSTAGE")
        chain = {(e["client"], e["state"], e["server"]) for e in r["edges"]}
        self.assertIn(("sensor", "SEND", "controller"), chain)
        self.assertIn(("controller", "REPLY", "actuator"), chain)
        self.assertEqual([x["name"] for x in r["stopped"]], ["actuator"])


class NoAgent(unittest.IsolatedAsyncioTestCase):
    async def test_connection_refused_is_reported(self):
        s = socket.socket()
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
        s.close()                                   # nothing listens there now
        async with stdio_client(server_params(port)) as (read, write):
            async with ClientSession(read, write) as sess:
                await sess.initialize()
                r = data(await sess.call_tool("ping", {}))
                self.assertFalse(r["ok"])
                self.assertIn("refused", r["error"])
                r = data(await sess.call_tool("inject_kill", {"observe_s": 0}))
                self.assertFalse(r["ok"])


if __name__ == "__main__":
    unittest.main()

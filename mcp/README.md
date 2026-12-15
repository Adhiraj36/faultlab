# FaultLab MCP server and the `qnx-resilience-check` skill

Lets an AI coding agent (Claude Code, Codex, any MCP client) drive FaultLab: read the live QNX
process table, inject faults, run the CI gate and read the verdict. With the skill, the agent
can change a QNX service, deploy it, run the resilience check, read the blocking graph on a
FAIL, propose a fix and verify it.

> **Status: tested live on 15 Dec 2026** against the real FaultLab agent on QNX 8.0, with
> `tests/live_check.py`: 8/8 steps PASS ([transcript](../docs/evidence/a9-mcp-live-check.txt)),
> then with the v2 faults and the CI gate 15/15 steps PASS, `run_smoke` verdict PASS 13/13
> ([transcript](../docs/evidence/a9-mcp-live-check-v2-faults-smoke.txt)); both runs exited 0
> ([NIGHT_LOG.md](../NIGHT_LOG.md)). Those runs used 12 of the 15 tools (not `inject_cpu_hog`,
> `inject_freeze` or `inject_ipc_flood`). The mock tests still run offline, with no VM: all 15
> tools over stdio against `tests/mock_agent.py`, which replays replies recorded from real
> FaultLab runs (v1, and agent v2's A1-A5 evidence); 26 tests. See [TESTING.md](TESTING.md)
> for what that covers, what is still untested, and the live-test commands.

```text
Claude Code / Codex ──stdio (MCP)──► faultlab_mcp.py ──TCP :9090, one line per command──► fault_agent (QNX)
```

## Install

```bash
cd mcp
python3 -m venv .venv && .venv/bin/pip install -r requirements.txt    # mcp 2.3, Python 3.10+
```

The server needs the VM up (`./run_qnx.sh --bg`) and the backend running (`./backend.sh start`).
Configuration is by environment variable, all optional:

| Variable | Default | |
|---|---|---|
| `FAULTLAB_HOST` | `127.0.0.1` | where the fault agent is |
| `FAULTLAB_PORT` | `9090` | its port (QEMU forwards 9090 into QNX) |
| `FAULTLAB_REPO` | the folder above `mcp/` | FaultLab checkout, for `run_smoke` and `get_report` |
| `FAULTLAB_TIMEOUT` | `5` | seconds to wait for a reply |

### Claude Code

```bash
# from the FaultLab checkout
claude mcp add faultlab -e FAULTLAB_PORT=9090 -- "$PWD/mcp/.venv/bin/python" "$PWD/mcp/faultlab_mcp.py"
mkdir -p .claude/skills && cp -r mcp/skills/qnx-resilience-check .claude/skills/
```

`run_smoke` takes about 30 s; if your client times tools out sooner, raise its limit
(Claude Code: `MCP_TOOL_TIMEOUT=180000 claude`).

### Codex

`~/.codex/config.toml` (absolute paths):

```toml
[mcp_servers.faultlab]
command = "/path/to/faultlab/mcp/.venv/bin/python"
args = ["/path/to/faultlab/mcp/faultlab_mcp.py"]
env = { FAULTLAB_HOST = "127.0.0.1", FAULTLAB_PORT = "9090" }
tool_timeout_sec = 180
```

Copy `mcp/skills/qnx-resilience-check` into your Codex skills folder (`~/.codex/skills/`), or
point Codex at `SKILL.md` in your prompt.

## Tools

| Tool | Agent command | Changes the system |
|---|---|---|
| `ping` | `PING` | no |
| `get_procs` | `GET_PROCS`, with state names and hints for known failure patterns | no |
| `get_telemetry` | `GET_TELEMETRY`, summarized: frame states, misses, events, detections | no |
| `get_graph` | `GET_GRAPH` (v2): blocked-on edges, STOPPED/READY threads, alerts, plus the raw graph; state-only fallback on v1 | no |
| `get_graph_history(seconds, full)` | `GET_GRAPH_HISTORY [seconds]` (v2): each blocked-on edge over time; raw with `full` | no |
| `inject_kill(target, force)` | `INJECT_KILL [name\|pid] [force]` | yes |
| `inject_freeze(target, ms, force)` | `INJECT_FREEZE [name\|pid] [ms] [force]` | yes |
| `inject_cpu_hog(sporadic)` | `INJECT_CPU_HOG [sporadic]` | yes |
| `inject_ipc_flood(prio)` | `INJECT_IPC_FLOOD <prio>` | yes |
| `inject_hostage(target, ms, channel, force)` | `INJECT_HOSTAGE [name\|pid] [ms] [plain\|fixed] [force]` (v2) | yes |
| `inject_inversion(inherit)` | `INJECT_INVERSION [inherit]` (v2) | yes |
| `server_monitor(on)` | `SERVER_MONITOR on\|off` (v2): QNX's server-monitor, the hostage rescue | yes |
| `reset` | `RESET` | ends a fault |
| `run_smoke(junit_path)` | runs the repo's `smoke_test.py` against the same agent | yes, ~30 s |
| `get_report(path)` | last `run_smoke` result, or a dashboard audit export | no |

Every `inject_*` tool can stream telemetry and events for `observe_s` seconds after the fault
(`STREAM_ON` … `STREAM_OFF`) and return a summary, so one call shows the fault *and* the
system's response, e.g. the `controller_restarted` event with `recovery_ms`.

Each call opens its own TCP connection, so the server can run next to the dashboard (the agent
takes 4 clients). The syntax follows `qnx/fault_agent.c` on branch `v2` (agent v2, commit
`3160d16`). A v1 agent ignores the extra arguments and answers `unknown command` to the
v2-only commands, which the tools report as `supported: false`.

## Files

```text
mcp/
├── faultlab_mcp.py                       the MCP server (stdio)
├── requirements.txt
├── skills/qnx-resilience-check/SKILL.md  the agent skill
├── tests/
│   ├── mock_agent.py                     replays recorded agent replies (never on port 9090)
│   ├── test_server.py                    spawns the server over stdio, calls every tool
│   └── fixtures/                         replies.json + build_fixtures.py (where each reply came from)
└── TESTING.md
```

# FaultLab v2: night log (2026-12-14 → 15, IST)

Resume from here if context resets. Plan: [PLAN.md](PLAN.md). Branch: `v2`.

## Environment notes

- The codelab's own QEMU VM (pid 97399, started 20:44) already holds `localhost:2222`. It belongs to the
  codelab / Session B, so I left it running. **Decision:** `run_qnx.sh`, `deploy.sh` and `backend.sh` now
  read `FAULTLAB_SSH_PORT` (default 2222, unchanged for users). Tonight's FaultLab VM runs with
  `export FAULTLAB_SSH_PORT=2223`. The agent port stays 9090.
- The SDP ships the 8.0 docs: `/root/qnx800/target/qnx/usr/help/eclipse/plugins/com.qnx.doc.neutrino.utilities/`
  inside `qnx-sdp`. `server-monitor` syntax was read from there (same text as the online page).
- The VM kernel is `procnto-smp-instr` (instrumented).
- Session B (codelab) couldn't be messaged (not reachable); A4 leaves a note in the codelab's NIGHT_LOG.md.

## Log

### 23:03 A0 baseline
- VM booted on 2223, `./build.sh && ./deploy.sh && ./backend.sh start && python3 smoke_test.py` on `main`.
- Run 1 (right after boot, Mac load average 8.85 with two TCG VMs): **12/13**. Baseline had 88 misses and HAM
  recovery took 109 ms. Kept as [docs/evidence/a0-baseline-smoke-main.txt](docs/evidence/a0-baseline-smoke-main.txt).
- Run 2, a minute later: **13/13 PASS**, baseline 0 misses, HAM recovery **16.1 ms**, flood 12,282 msgs with
  0 misses. [docs/evidence/a0-baseline-smoke-main-run2.txt](docs/evidence/a0-baseline-smoke-main-run2.txt).
  Lesson for the docs: the first run after a cold boot is noisy on TCG; CI should warm up first.
- `build.sh` now uses the local `qcc` when it's on PATH, else Docker (tested both: the local path inside the
  container with the SDP env sourced). It also ships `server-monitor` (`$QNX_TARGET/aarch64le/sbin`).
- README: platform line, codelab linked (README, SETUP).
- Headers checked (`sys/debug.h`, `debug_thread64_t`): `blocked.connect.{nd,pid,coid,chid,scoid,flags}`,
  `nsec_since_block` (kernel-measured, ms resolution), `priority`, `real_priority`, `policy`, `state`,
  `tid_flags`, `timeout`. No `_NTO_TF_UNBLOCK_REQ` in the public headers; `_NTO_MI_UNBLOCK_REQ` (server-side,
  MsgInfo) and `_NTO_CHF_UNBLOCK_TIMER` (0x8000) exist.

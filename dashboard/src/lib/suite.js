// suite.js - the one-click Resilience Suite: a 30 s hands-free audit.
//
// Each phase records the telemetry and events that arrive while it runs, injects
// its fault 0.5 s in, then scores a list of checks. 4 phases x 25 points = 100.
// Verdict: PASS when the score is >= 90 AND every critical check passed.
//
// Replayable: a live run first sends "#SUITE {opts}" (every parameter the run depends on) and,
// when done, "#RESULT {result}". bridge.mjs records both and never forwards '#' lines to QNX. A
// replay of that capture calls run(opts) at the same moment, with send() a no-op and the capture's
// clock, so this same code scores the replayed stream. New phases need no replay changes: anything
// they need goes into opts.
import { useCallback, useEffect, useRef, useState } from 'react';
import { engineLabel, fmtInt, fmtMs, fmtUs, missesOf, stats, THREAD_STATES } from './format.js';

export const INJECT_AT_S = 0.5;
export const PASS_SCORE = 90;

export const PHASES = [
  { id: 'baseline', title: 'Baseline Stability', secs: 5, fault: null,
    goal: 'Round trip < 10 ms, zero deadline misses' },
  { id: 'kill', title: 'Crash Recovery', secs: 8, fault: 'INJECT_KILL',
    goal: 'Controller SIGKILLed; HAM/watchdog restores it in < 60 ms' },
  { id: 'freeze', title: 'Deadlock Detection', secs: 8, fault: 'INJECT_FREEZE',
    goal: 'Controller SIGSTOPped; TimerTimeout flags STALLED, clean resume' },
  { id: 'flood', title: 'Priority IPC Flood', secs: 9, fault: 'INJECT_IPC_FLOOD',
    goal: 'Channel saturated; priority-ordered IPC keeps the sensor on time' },
];
export const SUITE_SECONDS = PHASES.reduce((s, p) => s + p.secs, 0);

const check = (name, points, pass, detail, critical = false) =>
  ({ name, points: pass ? points : 0, max: points, pass: !!pass, detail, critical });

const okRtts = (frames) => frames.filter((f) => f.state === 'OK').map((f) => f.rtt_us);
const sumMisses = (frames) => frames.reduce((s, f) => s + missesOf(f), 0);
const findEvent = (events, event, fault) =>
  events.find((e) => e.event === event && (!fault || e.fault === fault));

const evaluators = {
  baseline(frames) {
    const missed = sumMisses(frames);
    const rtt = stats(okRtts(frames));
    const jitter = stats(frames.map((f) => f.jitter_us));
    return {
      metrics: { frames: frames.length, deadline_misses: missed, rtt_avg_us: Math.round(rtt.avg ?? 0),
        rtt_p99_us: rtt.p99, rtt_max_us: rtt.max, jitter_max_us: jitter.max },
      checks: [
        check('Telemetry flowing at 50 Hz (≥ 225 of 250 frames)', 5, frames.length >= 225, `${frames.length} frames`),
        check('Zero deadline misses', 10, frames.length > 0 && missed === 0, `${missed} missed`),
        check('Max round trip under the 10 ms deadline', 10, rtt.max != null && rtt.max < 10_000,
          `avg ${fmtUs(rtt.avg)} · p99 ${fmtUs(rtt.p99)} · max ${fmtUs(rtt.max)}`),
      ],
    };
  },

  kill(frames, events) {
    const r = findEvent(events, 'controller_restarted');
    const tail = frames.slice(-100);                       // last 2 s of the phase
    const lost = frames.filter((f) => f.state === 'RECOVERING').length;
    return {
      metrics: { recovery_ms: r?.recovery_ms ?? null, recovery_engine: r?.recovery_engine ?? null,
        old_pid: r?.old_pid ?? null, new_pid: r?.new_pid ?? null, frames_recovering: lost,
        deadline_misses: sumMisses(frames) },
      checks: [
        check('Controller restarted after SIGKILL', 10, r && r.recovered === 1,
          r ? `${engineLabel(r.recovery_engine)} · pid ${r.old_pid} → ${r.new_pid}` : 'no restart seen', true),
        check('Recovery time under 60 ms', 10, r && r.recovery_ms < 60,
          r ? `${fmtMs(r.recovery_ms)} (${lost} frame${lost === 1 ? '' : 's'} in RECOVERING)` : '—', true),
        check('Pipeline back to OK (last 2 s clean)', 5,
          tail.length > 50 && tail.every((f) => f.state === 'OK' && !missesOf(f)), `${tail.length} frames checked`),
      ],
    };
  },

  freeze(frames, events) {
    const inj = findEvent(events, 'fault_injected', 'FREEZE');
    const cleared = findEvent(events, 'fault_cleared', 'FREEZE');
    const stalls = frames.filter((f) => f.state === 'STALLED');
    const detectMs = stalls.length && inj ? stalls[0].ts_ms - inj.ts_ms : null;
    const restarted = events.some((e) => e.event === 'controller_restarted');
    const after = cleared ? frames.filter((f) => f.ts_ms > cleared.ts_ms + 200) : [];
    const firstOk = cleared ? frames.find((f) => f.ts_ms >= cleared.ts_ms && f.state === 'OK') : null;
    return {
      metrics: { stalled_frames: stalls.length, stall_detected_after_ms: detectMs,
        resume_after_ms: firstOk ? firstOk.ts_ms - cleared.ts_ms : null,
        frozen_for_ms: inj && cleared ? cleared.ts_ms - inj.ts_ms : null, deadline_misses: sumMisses(frames) },
      checks: [
        check('Stall detected by TimerTimeout (STALLED frames)', 10, stalls.length > 0,
          stalls.length ? `${stalls.length} STALLED · first ${detectMs} ms after SIGSTOP` : 'sensor never reported STALLED', true),
        check('Frozen ≠ dead: no false restart', 5, !restarted, restarted ? 'controller was restarted' : 'no restart'),
        check('Clean resume after SIGCONT (0 misses afterwards)', 10,
          cleared && after.length > 50 && after.every((f) => f.state === 'OK' && !missesOf(f)),
          cleared ? `${after.length} frames after thaw` : 'never thawed'),
      ],
    };
  },

  flood(frames, events, ctx) {
    const inj = findEvent(events, 'fault_injected', 'IPC_FLOOD');
    const cleared = findEvent(events, 'fault_cleared', 'IPC_FLOOD');
    const during = inj && cleared ? frames.filter((f) => f.ts_ms >= inj.ts_ms && f.ts_ms <= cleared.ts_ms + 100) : [];
    const missed = sumMisses(during);
    const rtt = stats(okRtts(during));
    const prio = cleared?.prio ?? ctx.floodPrio;
    return {
      metrics: { flood_msgs: cleared?.msgs ?? 0, flood_threads: 8, flood_prio: prio, sensor_prio: 15,
        frames_during_flood: during.length, deadline_misses: missed, rtt_avg_us: Math.round(rtt.avg ?? 0),
        rtt_max_us: rtt.max },
      checks: [
        check('Controller channel saturated (> 1,000 msgs)', 5, cleared && cleared.msgs > 1000,
          cleared ? `${fmtInt(cleared.msgs)} msgs from 8 threads @ prio ${prio}` : 'flood never ran'),
        check('Zero sensor deadline misses during the flood', 15, during.length > 50 && missed === 0,
          `${missed} missed in ${during.length} frames`, true),
        check('Max sensor round trip under 10 ms during the flood', 5, rtt.max != null && rtt.max < 10_000,
          `max ${fmtUs(rtt.max)}`),
      ],
    };
  },
};

function score(phase, recording, ctx) {
  const { metrics, checks } = evaluators[phase.id](recording.frames, recording.events, ctx);
  const points = checks.reduce((s, c) => s + c.points, 0);
  const max = checks.reduce((s, c) => s + c.max, 0);
  return { id: phase.id, title: phase.title, secs: phase.secs, goal: phase.goal,
    fault: phase.id === 'flood' ? `INJECT_IPC_FLOOD ${ctx.floodPrio}` : phase.fault,
    score: points, max, pass: checks.every((c) => c.pass), metrics, checks, events: recording.events };
}

function compactProcs(procs) {
  return (procs?.list ?? []).map((p) => ({
    name: p.name, pid: p.pid,
    threads: p.threads.map((t) => ({ tid: t.tid, policy: t.policy, prio: t.prio, state: THREAD_STATES[t.state] ?? t.state })),
  }));
}

function buildResult(phases, ctx) {
  const total = phases.reduce((s, p) => s + p.score, 0);
  const criticalOk = phases.every((p) => p.checks.every((c) => !c.critical || c.pass));
  const engine = phases.find((p) => p.id === 'kill')?.metrics.recovery_engine ?? ctx.engine;
  return {
    tool: 'FaultLab',
    report: 'QNX Resilience Audit',
    ...(ctx.replayOf ? { rescored_from_capture: ctx.replayOf } : {}),
    generated_at: new Date(ctx.clock()).toISOString(),
    started_at: ctx.startedAt.toISOString(),
    duration_s: SUITE_SECONDS,
    target: {
      os: 'QNX 8.0 (SDP 8.0)',
      machine: 'QEMU virt · aarch64le · 2× Cortex-A57 (TCG)',
      pipeline: 'sensor → controller → actuator (QNX native message passing)',
      sensor: { policy: 'SCHED_FIFO', priority: 15, period_ms: 20, deadline_ms: 10, send_timeout_ms: 50 },
      recovery_engine: engine,
    },
    score: total,
    max_score: 100,
    pass_threshold: PASS_SCORE,
    critical_checks_passed: criticalOk,
    verdict: total >= PASS_SCORE && criticalOk ? 'PASS' : 'FAIL',
    phases: phases.map(({ events, ...p }) => p),
    processes: compactProcs(ctx.procs),
    events: phases.flatMap((p) => p.events.map((e) => ({ phase: p.id, ...e }))),
  };
}

export function toMarkdown(r) {
  const yes = (b) => (b ? '✅ PASS' : '❌ FAIL');
  const when = new Date(r.generated_at).toLocaleString();
  const t0 = r.events[0]?.ts_ms;
  const lines = [
    `# FaultLab Resilience Audit — ${r.verdict} (${r.score}/${r.max_score})`,
    '',
    `> Automated ${r.duration_s} s chaos audit of a QNX 8.0 real-time IPC pipeline. ` +
      `PASS needs a score of at least ${r.pass_threshold} and every critical check passing.`,
    '',
    '| | |', '|---|---|',
    `| Verdict | **${r.verdict}** · ${r.score}/${r.max_score} · critical checks ${r.critical_checks_passed ? 'all passed' : 'FAILED'} |`,
    `| Generated | ${when} |`,
    `| Target | ${r.target.os} · ${r.target.machine} |`,
    `| Pipeline | ${r.target.pipeline} |`,
    `| Sensor | ${r.target.sensor.policy} prio ${r.target.sensor.priority} · ${r.target.sensor.period_ms} ms period · ` +
      `${r.target.sensor.deadline_ms} ms deadline · ${r.target.sensor.send_timeout_ms} ms TimerTimeout |`,
    `| Recovery engine | ${engineLabel(r.target.recovery_engine)} |`,
    '',
    '## Summary', '',
    '| # | Phase | Fault injected | Score | Result |', '|---|---|---|---|---|',
    ...r.phases.map((p, i) => `| ${i + 1} | ${p.title} (${p.secs} s) | ${p.fault ? `\`${p.fault}\`` : '—'} | ${p.score}/${p.max} | ${yes(p.pass)} |`),
    '',
  ];
  r.phases.forEach((p, i) => {
    lines.push(`## Phase ${i + 1} — ${p.title}`, '', `**Goal:** ${p.goal}`, '',
      '| Check | Points | Result | Detail |', '|---|---|---|---|',
      ...p.checks.map((c) => `| ${c.name}${c.critical ? ' *(critical)*' : ''} | ${c.points}/${c.max} | ${yes(c.pass)} | ${c.detail} |`),
      '', '**Metrics:** ' + Object.entries(p.metrics).map(([k, v]) => `\`${k}\` ${v ?? '—'}`).join(' · '), '');
  });
  if (r.processes.length) {
    lines.push('## Process snapshot (GET_PROCS via /proc devctl)', '',
      '| Process | PID | TID | Policy | Priority | State |', '|---|---|---|---|---|---|');
    r.processes.forEach((p) => p.threads.forEach((t, j) =>
      lines.push(`| ${j ? '' : p.name} | ${j ? '' : p.pid} | ${t.tid} | ${t.policy} | ${t.prio} | ${t.state} |`)));
    lines.push('');
  }
  lines.push('## Event timeline', '', '| t (s) | Phase | Event |', '|---|---|---|',
    ...r.events.map((e) => {
      const { ts_ms: ts, phase, event, ...rest } = e;
      const detail = Object.entries(rest).map(([k, v]) => `${k}=${v}`).join(' ');
      return `| ${t0 ? ((ts - t0) / 1000).toFixed(3) : '—'} | ${phase} | \`${event}\` ${detail} |`;
    }),
    '', `*Generated by FaultLab — QNX 8.0 chaos testing & resilience scorecard.*`, '');
  return lines.join('\n');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Replay: what differs between the result the live run recorded and the one re-scored from the
// replayed stream. `scoring` = a point or pass/fail changed; otherwise only a measured detail did.
export function compareResults(recorded, rescored) {
  const diffs = [];
  if (recorded.score !== rescored.score) diffs.push({ scoring: true, text: `score ${recorded.score} → ${rescored.score}` });
  if (recorded.verdict !== rescored.verdict) diffs.push({ scoring: true, text: `verdict ${recorded.verdict} → ${rescored.verdict}` });
  for (const p of recorded.phases ?? []) {
    const q = rescored.phases.find((x) => x.id === p.id);
    if (!q) { diffs.push({ scoring: true, text: `${p.title}: not in this suite` }); continue; }
    for (const c of p.checks) {
      const d = q.checks.find((x) => x.name === c.name);
      if (!d) diffs.push({ scoring: true, text: `${p.title}: "${c.name}" not in this suite` });
      else if (d.points !== c.points || d.pass !== c.pass) diffs.push({ scoring: true, text: `${c.name}: ${c.points}/${c.max} → ${d.points}/${d.max}` });
      else if (d.detail !== c.detail) diffs.push({ scoring: false, text: `${c.name}: ${c.detail} → ${d.detail}` });
    }
  }
  return diffs;
}

// The suite runner. `fl` is the useFaultLab() object; `floodPrio` is the flood
// priority selected in the chaos panel (8 = below the sensor, the correct setup).
// Phases are timed with fl.clock(): wall time live, the capture's own time in a replay.
export function useSuite(fl, floodPrio) {
  const [state, setState] = useState({ status: 'idle' });
  const abort = useRef(false);
  const gen = useRef(0);             // bumped by a replay restart: a stale run then exits quietly
  const live = useRef({});
  live.current = { fl, floodPrio };

  // recorded: the opts of a replayed "#SUITE" marker; null for a live run.
  const run = useCallback(async (recorded) => {
    const { fl: f, floodPrio: livePrio } = live.current;
    const opts = recorded ?? { floodPrio: livePrio };
    const prio = opts.floodPrio;
    const me = ++gen.current;
    const stale = () => me !== gen.current;
    const wait = async (ms) => { const end = f.clock() + ms; while (f.clock() < end && !stale()) await sleep(20); };
    abort.current = false;
    f.store.suiteActive = true;
    f.send(`#SUITE ${JSON.stringify(opts)}`);        // capture marker: recorded by the bridge, not sent to QNX
    const ctx = { startedAt: new Date(f.clock()), floodPrio: prio, engine: f.store.engine, procs: null,
      clock: f.clock, replayOf: recorded ? f.replay?.url : null };
    const done = [];
    f.send('RESET');                                 // end any fault still running
    await wait(400);
    for (let i = 0; i < PHASES.length && !abort.current && !stale(); i++) {
      const phase = PHASES[i];
      const recording = { frames: [], events: [] };
      f.store.recorder = recording;
      const t0 = f.clock();
      setState({ status: 'running', phase: i, phaseStart: t0, suiteStart: ctx.startedAt.getTime(), results: [...done], replay: !!recorded });
      let injected = !phase.fault;
      while (!abort.current && f.clock() - t0 < phase.secs * 1000) {
        if (!injected && f.clock() - t0 >= INJECT_AT_S * 1000) {
          f.send(phase.id === 'flood' ? `INJECT_IPC_FLOOD ${prio}` : phase.fault);
          injected = true;
        }
        await sleep(50);
        if (stale()) return;
      }
      if (i === PHASES.length - 1) ctx.procs = f.store.procs;
      done.push(score(phase, recording, ctx));
    }
    if (stale()) return;
    f.store.recorder = null;
    f.store.suiteActive = false;
    if (abort.current) {
      f.send('RESET');
      setState({ status: 'idle', aborted: true });
      return;
    }
    const result = buildResult(done, ctx);
    f.send(`#RESULT ${JSON.stringify(result)}`);     // recorded with the capture, to compare a replay against
    setState({ status: 'done', results: done, result, replay: !!recorded });
  }, []);

  // A replay starts the recorded suite, and stops it on restart.
  useEffect(() => {
    const { store } = live.current.fl;
    store.startSuite = (opts) => run(opts);
    store.resetSuite = () => {
      gen.current += 1;
      store.recorder = null;
      store.suiteActive = false;
      setState({ status: 'idle' });
    };
  }, [run]);

  const start = useCallback(() => run(null), [run]);
  const stop = useCallback(() => { abort.current = true; }, []);
  return { suite: state, runSuite: start, abortSuite: stop };
}

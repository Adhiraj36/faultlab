// Resilience Matrix: one row per failure mode, filled live from the agent's own events.
// Each fault is run without its QNX-native remedy (the failure must happen and a detector must
// name it) and with it (the remedy must hold). Nothing here is typed in: every cell comes from
// fault_injected / fault_cleared / detector / controller_restarted events and the telemetry
// frames between them, live or replayed. A row stays "not run yet" until its fault has run.
import { useRef } from 'react';
import Panel from './Panel.jsx';
import { fmtInt, fmtMs, missesOf } from '../lib/format.js';

// Which run is the control (no remedy) and which the remedy, from what the agent reported.
const ROWS = [
  { id: 'crash', title: 'Crash', fault: 'KILL', remedy: 'HAM restarts it on death (CONDDEATH)',
    variant: () => 'with', detect: null, budget: (r) => r.restart != null && r.restart < 60 },
  { id: 'hostage', title: 'Hostage: server holds the message', fault: 'HOSTAGE', remedy: 'server-monitor, then HAM',
    variant: (e) => (e.server_monitor ? 'with' : 'without'), detect: 'HOSTAGE', seenWith: true, budget: (r) => r.held != null && r.held < 500 },
  { id: 'inversion', title: 'Priority inversion', fault: 'INVERSION', remedy: 'priority inheritance (normal channel)',
    variant: (e) => (e.channel === '_NTO_CHF_FIXED_PRIORITY' ? 'without' : 'with'), detect: 'PRIORITY_INVERSION',
    budget: (r) => r.misses <= 10 && !r.detected },
  { id: 'starvation', title: 'CPU starvation', fault: 'CPU_HOG', remedy: 'SCHED_SPORADIC budget',
    variant: (e) => (e.policy === 'SCHED_SPORADIC' ? 'with' : 'without'), detect: 'STARVATION', budget: (r) => r.misses <= 5 },
  { id: 'flood', title: 'IPC flood', fault: 'IPC_FLOOD', remedy: 'priority-ordered receive (flood below the sensor)',
    variant: (e) => (e.prio > 15 ? 'without' : 'with'), detect: 'STARVATION', budget: (r) => r.misses <= 5 },
];

// One finished run of a fault: what was detected, and what it cost the sensor.
function measure(row, inj, clr, events, frames) {
  const after = (e, from, to) => e.ts_ms >= from && e.ts_ms <= to;
  const end = clr.ts_ms + 500;
  const taken = events.find((e) => e.event === 'hostage_taken' && after(e, inj.ts_ms, end));
  const det = row.detect && events.find((e) => e.event === 'detector' && e.rule === row.detect
    && (row.detect !== 'STARVATION' || e.client === 'sensor') && after(e, inj.ts_ms, end));
  const restart = events.find((e) => e.event === 'controller_restarted' && after(e, inj.ts_ms, end + 1000));
  const win = frames.filter((f) => after(f, inj.ts_ms, clr.ts_ms + 100));
  return {
    at: inj.ts_ms, cmd: `INJECT_${inj.fault}`, detected: det ? det.rule : null,
    detect_ms: det ? det.ts_ms - (taken ?? inj).ts_ms : null, culprit: det?.server,
    misses: win.reduce((s, f) => s + missesOf(f), 0), worst: Math.max(0, ...win.map((f) => f.rtt_us)),
    held: clr.held ? clr.held_ms : null, freed_by: clr.freed_by, restart: restart?.recovery_ms ?? null, msgs: clr.msgs,
  };
}

function cost(row, r) {
  if (!r) return 'not run yet';
  if (row.id === 'crash') return r.restart != null ? `back in ${fmtMs(r.restart)}` : 'no restart seen';
  if (row.id === 'hostage') return r.held != null ? `held ${fmtInt(r.held)} ms${r.freed_by === 'server killed' && r.restart != null ? `, HAM ${fmtMs(r.restart)}` : ''}` : 'not caught holding';
  return `${r.misses} miss${r.misses === 1 ? '' : 'es'}${r.worst >= 10_000 ? `, worst ${fmtMs(r.worst / 1000)}` : ''}${row.id === 'flood' && r.msgs ? `, ${fmtInt(r.msgs)} msgs` : ''}`;
}

export default function ResilienceMatrix({ events, frames }) {
  const done = useRef(new Map());          // fault_injected ts -> result, frozen once the fault is over
  if (!events.length) done.current.clear();   // a replay restart or a fresh session
  const oldest = events.slice().reverse();
  for (const inj of oldest) {
    if (inj.event !== 'fault_injected' || done.current.has(inj.ts_ms)) continue;
    const row = ROWS.find((r) => r.fault === inj.fault);
    // A kill ends when the controller is back; every other fault reports fault_cleared.
    const clr = row && oldest.find((e) => e.ts_ms >= inj.ts_ms && (inj.fault === 'KILL'
      ? e.event === 'controller_restarted' : e.event === 'fault_cleared' && e.fault === inj.fault));
    // Score a run only if the telemetry covers it from the injection on: events the agent replays
    // on connect (GET_TELEMETRY) are older than the first frame, and would read as 0 misses.
    if (clr && frames.length && frames[0].ts_ms <= inj.ts_ms && frames[frames.length - 1].ts_ms > clr.ts_ms + 600)
      done.current.set(inj.ts_ms, { row: row.id, variant: row.variant(inj), ...measure(row, inj, clr, oldest, frames) });
  }
  const last = (id, variant) => [...done.current.values()].filter((r) => r.row === id && r.variant === variant).pop();
  return (
    <Panel title="Resilience Matrix · each failure without and with its QNX-native remedy"
      right="from the agent's events, live or replayed · detection time from injection (hostage: from the hold)"
      bodyClass="overflow-x-auto">
      <table className="w-full text-left text-sm">
        <thead className="label text-ink-3">
          <tr>{['Failure mode', 'Detector', 'QNX-native remedy', 'Without remedy', 'With remedy', 'Verdict']
            .map((h) => <th key={h} className="px-4 py-2 font-normal">{h}</th>)}</tr>
        </thead>
        <tbody>
          {ROWS.map((row) => {
            const without = last(row.id, 'without'), withR = last(row.id, 'with');
            const seen = without ?? withR;
            // The hostage detector fires before server-monitor acts, so a run with the remedy shows it too.
            const d = without ?? (row.seenWith ? withR : null);
            const det = d?.detected ? `${d.detected} in ${fmtInt(d.detect_ms)} ms${d.culprit && row.detect === 'STARVATION' ? ` · ${d.culprit} ran above` : ''}`
              : row.id === 'crash' ? (withR ? 'HAM death notification' : '—') : d ? 'not detected' : 'not run yet';
            const verdict = withR ? (row.budget(withR) ? 'PASS' : 'FAIL') : null;
            return (
              <tr key={row.id} className="border-t border-line align-top">
                <td className="px-4 py-2 text-ink">{row.title}<div className="num text-xs text-ink-3">{seen ? seen.cmd : 'not run yet'}</div></td>
                <td className="px-4 py-2 text-ink-2">{d?.detected
                  ? <span style={{ color: 'var(--color-crit)' }}><span aria-hidden>⚠ </span>{det}</span> : det}</td>
                <td className="px-4 py-2 text-ink-2">{row.remedy}</td>
                <td className="num px-4 py-2 text-ink-2">{row.id === 'crash' ? '—' : cost(row, without)}</td>
                <td className="num px-4 py-2 text-ink">{cost(row, withR)}</td>
                <td className="whitespace-nowrap px-4 py-2">{verdict
                  ? <span className="inline-flex items-center gap-1.5 rounded px-1.5 py-0.5 text-[11px] font-bold tracking-wider"
                      style={{ background: `var(--color-${verdict === 'PASS' ? 'good' : 'crit'})`, color: '#fff' }}>
                      <span aria-hidden>{verdict === 'PASS' ? '✓' : '✗'}</span>{verdict}</span>
                  : <span className="text-xs text-ink-3">not run yet</span>}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </Panel>
  );
}

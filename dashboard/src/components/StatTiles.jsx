import { engineLabel, fmtInt, fmtMs, fmtUs, stats, STATE_STYLE } from '../lib/format.js';

export function StateBadge({ state, big = false }) {
  const s = STATE_STYLE[state] ?? STATE_STYLE.GAP;
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded font-bold tracking-wider ${big ? 'px-3 py-1 text-xl' : 'px-1.5 py-0.5 text-[11px]'}`}
      style={{ background: s.color, color: s.ink }}
    >
      <span aria-hidden>{s.icon}</span>{s.label}
    </span>
  );
}

function Tile({ label, children, sub }) {
  return (
    <div className="rounded-lg border border-line bg-panel px-4 py-3">
      <div className="label">{label}</div>
      <div className="mt-2 flex min-h-9 items-center">{children}</div>
      <div className="num mt-1 truncate text-xs text-ink-3">{sub}</div>
    </div>
  );
}

export default function StatTiles({ frames, totals, recoveries, link }) {
  const last = frames[frames.length - 1];
  const recent = frames.slice(-50);                                   // last ~1 s
  const rtt = stats(recent.filter((f) => f.state === 'OK').map((f) => f.rtt_us));
  const rec = recoveries[recoveries.length - 1];
  const pct = totals.frames ? ((100 * totals.missed) / totals.frames).toFixed(2) : '0.00';

  return (
    <div className="grid grid-cols-2 gap-4 xl:grid-cols-4">
      <Tile label="Pipeline state" sub={last ? `seq ${fmtInt(last.seq)} · 20 ms period · FIFO 15 sensor` : 'waiting for telemetry'}>
        {link.agent && last ? <StateBadge state={last.state} big /> : <span className="text-xl font-semibold text-ink-3">OFFLINE</span>}
      </Tile>
      <Tile label="Round trip · last 1 s" sub={`max ${fmtUs(rtt.max)} · deadline 10 ms`}>
        <span className="num text-3xl font-semibold">{fmtUs(rtt.avg)}</span>
      </Tile>
      <Tile label="Deadline misses · session" sub={`${fmtInt(totals.frames)} frames · ${pct}% missed or dropped`}>
        <span className="num text-3xl font-semibold">{fmtInt(totals.missed)}</span>
      </Tile>
      <Tile label="Last crash recovery" sub={rec ? `${engineLabel(rec.recovery_engine)} · pid ${rec.old_pid} → ${rec.new_pid}` : 'no kill injected yet'}>
        <span className="num text-3xl font-semibold">{rec ? fmtMs(rec.recovery_ms) : '—'}</span>
      </Tile>
    </div>
  );
}

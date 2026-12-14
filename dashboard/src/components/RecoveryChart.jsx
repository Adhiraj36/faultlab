// Controller recovery time for each INJECT_KILL, against the 60 ms budget.
import { Bar, BarChart, CartesianGrid, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import Panel from './Panel.jsx';
import { C, engineLabel, fmtMs, stats } from '../lib/format.js';

function Tip({ active, payload }) {
  const r = active && payload?.[0]?.payload;
  if (!r) return null;
  return (
    <div className="num rounded-md border border-line bg-raised px-3 py-2 text-xs text-ink shadow-xl">
      <div className="font-semibold">Kill {r.n} · {fmtMs(r.ms)}</div>
      <div className="text-ink-2">{engineLabel(r.engine)}</div>
      <div className="text-ink-3">pid {r.oldPid} → {r.newPid}</div>
    </div>
  );
}

export default function RecoveryChart({ recoveries }) {
  const recent = recoveries.slice(-12);
  const offset = recoveries.length - recent.length;
  const data = recent.map((r, i) => ({ n: `#${offset + i + 1}`, ms: r.recovery_ms, engine: r.recovery_engine, oldPid: r.old_pid, newPid: r.new_pid }));
  const s = stats(recoveries.map((r) => r.recovery_ms));
  const top = Math.max(80, Math.ceil(((s.max ?? 0) * 1.15) / 20) * 20);

  return (
    <Panel title="Crash recovery time per kill" right={recoveries.length ? <span className="num">best {fmtMs(s.min)} · worst {fmtMs(s.max)}</span> : null}>
      {data.length === 0 ? (
        <div className="flex h-40 items-center justify-center text-sm text-ink-3">No recoveries yet: inject a kill.</div>
      ) : (
        <div className="h-44">
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={data} margin={{ top: 14, right: 8, bottom: 0, left: 0 }} barCategoryGap="20%">
              <CartesianGrid stroke={C.grid} vertical={false} />
              <XAxis dataKey="n" tick={{ fill: C.ink2, fontSize: 11 }} tickLine={false} stroke={C.axis} />
              <YAxis width={48} domain={[0, top]} tick={{ fill: C.ink2, fontSize: 11 }} tickFormatter={(v) => `${v} ms`} axisLine={false} tickLine={false} />
              <ReferenceLine y={60} stroke={C.crit} strokeDasharray="6 4" strokeWidth={1.5}
                label={{ value: '60 ms budget', position: 'insideTopRight', fill: C.ink2, fontSize: 11 }} />
              <Tooltip content={<Tip />} cursor={{ fill: 'rgba(255,255,255,0.04)' }} isAnimationActive={false} />
              <Bar dataKey="ms" fill={C.s1} radius={[4, 4, 0, 0]} maxBarSize={26} isAnimationActive={false} />
            </BarChart>
          </ResponsiveContainer>
        </div>
      )}
    </Panel>
  );
}

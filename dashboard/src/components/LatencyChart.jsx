// Live latency chart: the sensor's round trip (rtt_us) and wake-up jitter (jitter_us)
// over the last 10 s, on a log axis so a 300 us round trip and a 50 ms stall both read.
// Fault windows are shaded and labelled; a state strip underneath shows OK/STALLED/...
import { CartesianGrid, Line, LineChart, ReferenceArea, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import Panel from './Panel.jsx';
import { C, fmtUs, stats, STATE_STYLE } from '../lib/format.js';

const WINDOW_S = 10;
const FLOOR = 100;
const CEIL = 100_000;
const GAP_MS = 70;                    // > 3 frame periods without data = a gap
const Y_W = 62;
const MARGIN = { top: 18, right: 16, bottom: 0, left: 0 };
const clamp = (v) => Math.min(CEIL, Math.max(FLOOR, v));
const yTick = (v) => (v >= 1000 ? `${v / 1000} ms` : `${v} µs`);
const tickStyle = { fill: C.ink2, fontSize: 11 };

function build(frames, events) {
  if (!frames.length) return { data: [], segs: [], marks: [] };
  const latest = frames[frames.length - 1].ts_ms;
  const from = latest - WINDOW_S * 1000;
  const x = (ts) => (ts - latest) / 1000;
  const data = [];
  const segs = [];
  let prev = null;
  for (const f of frames) {
    if (f.ts_ms >= from) {
      if (prev && f.ts_ms - prev.ts_ms > GAP_MS) data.push({ t: x(prev.ts_ms) + 0.01, rtt: null, jitter: null });
      data.push({ t: x(f.ts_ms), rtt: f.state === 'RECOVERING' ? null : clamp(f.rtt_us), jitter: clamp(f.jitter_us), f });
      const x2 = x(f.ts_ms);                  // a frame's state covers the time since the last frame
      const x1 = Math.max(-WINDOW_S, prev && f.ts_ms - prev.ts_ms <= GAP_MS ? x(prev.ts_ms) : x2 - 0.02);
      const last = segs[segs.length - 1];
      if (last && last.state === f.state && x1 - last.x2 < 0.005) last.x2 = x2;
      else segs.push({ state: f.state, x1, x2 });
    }
    prev = f;
  }
  const sorted = events.filter((e) => e.ts_ms >= from - 4000).sort((a, b) => a.ts_ms - b.ts_ms);
  const marks = sorted
    .filter((e) => e.event === 'fault_injected')
    .map((e) => {
      const end = sorted.find((c) => c.event === 'fault_cleared' && c.fault === e.fault && c.ts_ms >= e.ts_ms);
      const label = e.fault === 'IPC_FLOOD' ? `IPC FLOOD · prio ${e.prio}` : e.fault.replace('_', ' ');
      return { key: `${e.ts_ms}${e.fault}`, label, x1: x(e.ts_ms), x2: e.fault === 'KILL' ? null : end ? x(end.ts_ms) : 0 };
    })
    .filter((m) => (m.x2 ?? m.x1) >= -WINDOW_S)
    .map((m) => ({ ...m, x1: Math.max(-WINDOW_S, m.x1), x2: m.x2 == null ? null : Math.min(0, m.x2) }));
  return { data, segs, marks };
}

function Tip({ active, payload }) {
  const f = active && payload?.[0]?.payload?.f;
  if (!f) return null;
  return (
    <div className="num rounded-md border border-line bg-raised px-3 py-2 text-xs shadow-xl">
      <div className="mb-1 flex items-center justify-between gap-4">
        <span className="text-ink-2">seq {f.seq}</span>
        <span className="font-bold" style={{ color: C.ink }}>
          <span style={{ color: STATE_STYLE[f.state]?.color }}>{STATE_STYLE[f.state]?.icon}</span> {f.state}
        </span>
      </div>
      <Row color={C.s1} label="Round trip" value={f.state === 'RECOVERING' ? 'no controller' : fmtUs(f.rtt_us)} />
      <Row color={C.s2} label="Wake jitter" value={fmtUs(f.jitter_us)} />
      <Row label="In controller" value={fmtUs(f.ctrl_us)} />
      {f.deadline_missed ? <Row label="Deadline" value="MISSED" /> : null}
      {f.dropped ? <Row label="Slots dropped" value={f.dropped} /> : null}
    </div>
  );
}
const Row = ({ color, label, value }) => (
  <div className="flex items-center justify-between gap-6 text-ink">
    <span className="flex items-center gap-1.5 text-ink-2">
      <span className="inline-block h-0.5 w-3 rounded" style={{ background: color ?? 'transparent' }} />{label}
    </span>
    <span>{value}</span>
  </div>
);

export default function LatencyChart({ frames, events }) {
  const { data, segs, marks } = build(frames, events);
  const recent = stats(frames.slice(-50).filter((f) => f.state === 'OK').map((f) => f.rtt_us));
  const jit = stats(frames.slice(-50).map((f) => f.jitter_us));

  return (
    <Panel
      title="Sensor round trip & jitter · last 10 s"
      right={<span className="num">rtt {fmtUs(recent.avg)} · jitter {fmtUs(jit.avg)} · 50 Hz</span>}
    >
      <div className="mb-2 flex flex-wrap items-center gap-x-5 gap-y-1 text-xs text-ink-2">
        <Legend swatch={<span className="h-0.5 w-5 rounded" style={{ background: C.s1 }} />} label="Round trip (rtt_us): sensor → controller → actuator → back" />
        <Legend swatch={<span className="h-0.5 w-5 rounded" style={{ background: C.s2 }} />} label="Wake-up jitter (jitter_us)" />
        <Legend swatch={<span className="w-5 border-t-2 border-dashed" style={{ borderColor: C.crit }} />} label="10 ms deadline" />
      </div>
      <div className="h-[270px]">
        {data.length === 0 ? (
          <div className="flex h-full items-center justify-center text-sm text-ink-3">Waiting for telemetry from QNX…</div>
        ) : (
          <ResponsiveContainer width="100%" height="100%">
            <LineChart data={data} margin={MARGIN}>
              <CartesianGrid stroke={C.grid} vertical={false} />
              <XAxis dataKey="t" type="number" domain={[-WINDOW_S, 0]} ticks={[-10, -8, -6, -4, -2, 0]}
                tickFormatter={(v) => (v === 0 ? 'now' : `${v} s`)} tick={tickStyle} tickLine={false}
                stroke={C.axis} allowDataOverflow />
              <YAxis width={Y_W} type="number" scale="log" domain={[FLOOR, CEIL]} ticks={[100, 1000, 10_000, 100_000]}
                tickFormatter={yTick} tick={tickStyle} axisLine={false} tickLine={false} allowDataOverflow />
              {marks.map((m) =>
                m.x2 == null ? (
                  <ReferenceLine key={m.key} x={m.x1} stroke={C.ink3} strokeDasharray="3 3"
                    label={{ value: `⚡ ${m.label}`, position: 'insideTopLeft', fill: C.ink2, fontSize: 10 }} />
                ) : (
                  <ReferenceArea key={m.key} x1={m.x1} x2={Math.max(m.x2, m.x1 + 0.05)} fill="#ffffff" fillOpacity={0.05}
                    stroke={C.ink3} strokeOpacity={0.4}
                    label={{ value: `⚡ ${m.label}`, position: 'insideTopLeft', fill: C.ink2, fontSize: 10 }} />
                ),
              )}
              <ReferenceLine y={10_000} stroke={C.crit} strokeDasharray="6 4" strokeWidth={1.5} ifOverflow="extendDomain" />
              <Tooltip content={<Tip />} cursor={{ stroke: C.ink3, strokeWidth: 1 }} isAnimationActive={false} />
              <Line dataKey="jitter" stroke={C.s2} strokeWidth={1.5} dot={false} isAnimationActive={false} connectNulls={false} />
              <Line dataKey="rtt" stroke={C.s1} strokeWidth={2} dot={false} isAnimationActive={false} connectNulls={false} />
            </LineChart>
          </ResponsiveContainer>
        )}
      </div>
      <div className="mt-1" style={{ marginLeft: Y_W + MARGIN.left, marginRight: MARGIN.right }}>
        <div className="relative h-3 overflow-hidden rounded-sm" style={{ background: STATE_STYLE.GAP.color }}
          role="img" aria-label="Pipeline state over the last 10 seconds">
          {segs.map((s, i) => (
            <div key={i} className="absolute top-0 h-full"
              style={{ left: `${(s.x1 + WINDOW_S) * 10}%`, width: `${Math.max(0.15, (s.x2 - s.x1) * 10)}%`, background: STATE_STYLE[s.state]?.color }} />
          ))}
        </div>
        <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-ink-2">
          <span className="label text-[10px]!">Pipeline state</span>
          {['OK', 'DEGRADED', 'STALLED', 'RECOVERING', 'GAP'].map((k) => (
            <span key={k} className="flex items-center gap-1.5">
              <span className="inline-flex size-3.5 items-center justify-center rounded-sm text-[9px] font-bold"
                style={{ background: STATE_STYLE[k].color, color: STATE_STYLE[k].ink }}>{STATE_STYLE[k].icon}</span>
              {STATE_STYLE[k].label}
            </span>
          ))}
        </div>
      </div>
    </Panel>
  );
}

const Legend = ({ swatch, label }) => (
  <span className="flex items-center gap-2">{swatch}{label}</span>
);

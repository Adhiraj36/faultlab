// Blocking Graph: who is blocked on whom, across every process on the QNX target.
//
// The fault agent's sampler thread walks /proc every 200 ms and reads each thread with
// DCMD_PROC_TIDSTATUS. A SEND- or REPLY-blocked thread names the process it waits on
// (blocked.connect.pid), so each one is an edge client → server; the dashboard fetches the
// latest snapshot with GET_GRAPH every 500 ms. Waiting flows left to right: a process's column
// is the longest chain of blocked processes leading to it. Red badges are the agent's own
// detectors (graph.alerts); nothing here is inferred by the dashboard. Plain SVG, no libraries.
import { useEffect, useMemo, useRef, useState } from 'react';
import Panel from './Panel.jsx';
import { C, fmtBlock, fmtClock } from '../lib/format.js';

const PIPELINE = ['sensor', 'controller', 'actuator', 'watchdog', 'ham', 'fault_agent', 'server-monitor'];
const EDGE = { SEND: C.s1, REPLY: C.s2 };
const FIRST = ['STOPPED', 'SEND', 'REPLY', 'RUNNING', 'READY', 'RECEIVE'];    // thread summary order

// Geometry (px). Text is monospace: a glyph is 0.6 em wide, so label widths are known up front.
const NODE_W = 224, OPEN_W = 360;       // a process box, collapsed / showing its threads
const GAP_MIN = 230, GAP_MAX = 340;     // between columns: the edge's curve, then its labelled entry
const ENTRY = 168;                      // straight run into the server that carries the edge label
const ROW_GAP = 28;
const SLOT = 26, SLOT_ALERT = 46;       // height per edge entering a box (an alert badge needs more)
const LANE = 36;                        // lanes under the graph for edges that close a cycle
const MARGIN = 16;
const FS = 11, SMALL = 10.5;
const textW = (s, fs = FS) => [...s].length * fs * 0.6;
const clip = (s, n) => ([...s].length > n ? `${[...s].slice(0, n - 1).join('')}…` : s);

const roleRank = (p) => (PIPELINE.includes(p.name) ? PIPELINE.indexOf(p.name) : PIPELINE.length);
const byRole = (a, b) => roleRank(a) - roleRank(b) || a.name.localeCompare(b.name) || a.pid - b.pid;
const stateRank = (s) => (FIRST.includes(s) ? FIRST.indexOf(s) : FIRST.length);

// "1 REPLY · 2 RECEIVE": the threads of a process, counted per state, blocked states first.
function summary(threads) {
  const n = {};
  for (const t of threads) n[t.state] = (n[t.state] ?? 0) + 1;
  return Object.entries(n)
    .sort(([a, x], [b, y]) => stateRank(a) - stateRank(b) || y - x || a.localeCompare(b))
    .map(([s, k]) => `${k} ${s}`);
}

function wrap(parts, max) {
  const lines = [];
  for (const p of parts) {
    const last = lines[lines.length - 1];
    if (last && `${last} · ${p}`.length <= max) lines[lines.length - 1] = `${last} · ${p}`;
    else lines.push(p);
  }
  return lines;
}

const alertText = (a) => `⚠ ${a.rule}${a.ms ? ` ${fmtBlock(a.ms)}` : ''}`;
const blocked = (t) => (t.state === 'SEND' || t.state === 'REPLY') && t.on > 0;

// The graph for one view. Edges group the blocked threads of one client on one server, per state.
function buildModel(graph, view) {
  const procs = new Map(graph.procs.map((p) => [p.pid, p]));
  const groups = new Map();
  for (const p of graph.procs) {
    for (const t of p.threads) {
      if (!blocked(t) || t.on === p.pid) continue;
      if (!procs.has(t.on)) procs.set(t.on, { pid: t.on, name: `pid ${t.on}`, threads: [] });   // exited, or unreadable
      // FaultLab's own sampler, REPLY-blocked on procnto while it reads /proc: the observer, shown dimmed.
      const observer = p.name === 'fault_agent' && t.on === 1 && t.rprio === graph.sampler?.prio;
      const key = `${p.pid}>${t.on}>${t.state}${observer ? '>obs' : ''}`;
      if (!groups.has(key)) groups.set(key, { key, from: p.pid, to: t.on, state: t.state, observer, threads: [], alerts: [] });
      groups.get(key).threads.push(t);
    }
  }
  const edges = [...groups.values()];
  const alertsOf = new Map();           // pid -> the alerts it is the client or the server of
  for (const a of graph.alerts ?? []) {
    for (const e of edges) {
      if (e.from === a.client_pid && e.to === a.server_pid && (!a.tid || e.threads.some((t) => t.tid === a.tid))) e.alerts.push(a);
    }
    for (const pid of new Set([a.client_pid, a.server_pid])) alertsOf.set(pid, [...(alertsOf.get(pid) ?? []), a]);
  }

  let shown = new Set(procs.keys());
  if (view === 'pipeline') {            // our processes, what they wait on (transitively), and who waits on them
    const core = new Set([...procs.values()].filter((p) => PIPELINE.includes(p.name)).map((p) => p.pid));
    shown = new Set(core);
    for (let grew = true; grew;) {
      grew = false;
      for (const e of edges) if (shown.has(e.from) && !shown.has(e.to)) { shown.add(e.to); grew = true; }
    }
    for (const e of edges) if (core.has(e.to)) shown.add(e.from);
  }
  const vis = edges.filter((e) => shown.has(e.from) && shown.has(e.to));
  const linked = new Set(vis.flatMap((e) => [e.from, e.to]));
  return {
    procs,
    alertsOf,
    edges: vis,
    nodes: [...linked].map((pid) => procs.get(pid)).sort(byRole),
    idle: [...shown].filter((pid) => !linked.has(pid)).map((pid) => procs.get(pid)).sort(byRole),
    shown: shown.size,
  };
}

// What a process box holds, and how tall that makes it.
function card(p, isOpen, alerts) {
  const w = isOpen ? OPEN_W : NODE_W;
  const max = Math.floor((w - 20) / (SMALL * 0.6));
  let lines = wrap(summary(p.threads), max);
  if (lines.length > 3) lines = [...lines.slice(0, 2), clip(lines.slice(2).join(' · '), max)];
  const tags = [];
  if (p.threads.some((t) => t.state === 'STOPPED')) tags.push({ text: '■ STOPPED', fill: C.warn, ink: '#0b0b0b' });
  for (const a of alerts) tags.push({ text: alertText(a), fill: C.crit, ink: '#fff' });
  let x = 10;
  let row = 0;
  for (const t of tags) {
    t.w = textW(t.text, 10) + 16;
    if (x > 10 && x + t.w > w - 10) { x = 10; row += 1; }
    t.x = x;
    t.row = row;
    x += t.w + 6;
  }
  const tagsAt = 42 + lines.length * 14;
  const tableAt = tagsAt + (tags.length ? (row + 1) * 21 + 2 : 0);
  const h = tableAt + (isOpen ? 22 + p.threads.length * 15 : 0) + 8;
  return { w, h, lines, tags, tagsAt, tableAt };
}

function layout(m, open, width) {
  const ids = m.nodes.map((p) => p.pid);
  const out = new Map(ids.map((id) => [id, []]));
  const inn = new Map(ids.map((id) => [id, []]));
  for (const e of m.edges) { out.get(e.from).push(e); inn.get(e.to).push(e); }

  // 1. Cycles (a deadlock): a depth-first walk from the sources marks each edge that closes one.
  const back = new Set();
  const seen = new Map();
  const walk = (id) => {
    seen.set(id, 1);
    for (const e of out.get(id)) {
      if (seen.get(e.to) === 1) back.add(e.key);
      else if (!seen.has(e.to)) walk(e.to);
    }
    seen.set(id, 2);
  };
  for (const id of [...ids.filter((id) => !inn.get(id).length), ...ids]) if (!seen.has(id)) walk(id);
  const fwd = (list) => list.filter((e) => !back.has(e.key));

  // 2. Column = longest path from a process nobody waits on (the rest is acyclic, so this ends).
  const col = new Map();
  const depth = (id) => {
    if (!col.has(id)) col.set(id, Math.max(0, ...fwd(inn.get(id)).map((e) => depth(e.from) + 1)));
    return col.get(id);
  };
  ids.forEach(depth);
  const cols = [];
  for (const id of ids) (cols[col.get(id)] ??= []).push(id);

  // 3. Order inside each column: barycenter sweeps down and up, to untangle the edges.
  const idx = new Map();
  const reindex = () => cols.forEach((c) => c.forEach((id, i) => idx.set(id, i)));
  const sweep = (k, ends) => {
    const at = new Map(cols[k].map((id) => {
      const v = ends(id);
      return [id, v.length ? v.reduce((s, i) => s + i, 0) / v.length : Infinity];
    }));
    cols[k].sort((a, b) => at.get(a) - at.get(b) || byRole(m.procs.get(a), m.procs.get(b)));
    reindex();
  };
  reindex();
  for (let pass = 0; pass < 2; pass++) {
    for (let k = 1; k < cols.length; k++) sweep(k, (id) => fwd(inn.get(id)).map((e) => idx.get(e.from)));
    for (let k = cols.length - 2; k >= 0; k--) sweep(k, (id) => fwd(out.get(id)).map((e) => idx.get(e.to)));
  }

  // 4. Box sizes: content, or the edge slots on either side if that is taller.
  const slotH = (e) => (e.alerts.length ? SLOT_ALERT : SLOT);
  const box = new Map(ids.map((id) => {
    const c = card(m.procs.get(id), open.has(id), m.alertsOf.get(id) ?? []);
    const ins = inn.get(id).reduce((s, e) => s + slotH(e), 0) + 12;
    return [id, { ...c, h: Math.max(c.h, ins, out.get(id).length * SLOT + 12) }];
  }));

  // 5. x per column; y: each box level with the middle of the boxes that wait on it, if there is room.
  const colW = cols.map((c) => Math.max(...c.map((id) => box.get(id).w)));
  const sumW = colW.reduce((a, b) => a + b, 0);
  const side = back.size ? 56 : 0;      // room for a cycle-closing edge to turn round on either side
  const gap = cols.length > 1 ? Math.min(GAP_MAX, Math.max(GAP_MIN, (width - 2 * (MARGIN + side) - sumW) / (cols.length - 1))) : 0;
  let x = MARGIN + side;
  cols.forEach((c, k) => {
    for (const id of c) box.get(id).x = x;
    x += colW[k] + gap;
  });
  const mid = (id) => box.get(id).y + box.get(id).h / 2;
  cols.forEach((c, k) => {
    let bottom = MARGIN - ROW_GAP;
    for (const id of c) {
      const b = box.get(id);
      const from = k ? fwd(inn.get(id)).map((e) => mid(e.from)) : [];
      const want = from.length ? from.reduce((s, v) => s + v, 0) / from.length - b.h / 2 : 0;
      b.y = Math.max(want, bottom + ROW_GAP);
      bottom = b.y + b.h;
    }
  });

  // 6. Ports: edges leave and enter a box in the vertical order of their other end.
  const port = new Map(m.edges.map((e) => [e.key, {}]));
  for (const id of ids) {
    const b = box.get(id);
    const ins = [...inn.get(id)].sort((p, q) => mid(p.from) - mid(q.from));
    let y = b.y + (b.h - ins.reduce((s, e) => s + slotH(e), 0)) / 2;
    for (const e of ins) { port.get(e.key).y2 = y + slotH(e) - SLOT / 2; y += slotH(e); }
    const outs = [...out.get(id)].sort((p, q) => mid(p.to) - mid(q.to));
    y = b.y + (b.h - outs.length * SLOT) / 2;
    for (const e of outs) { port.get(e.key).y1 = y + SLOT / 2; y += SLOT; }
  }

  // 7. Paths. Forward: a curve, then a straight labelled run into the server. A cycle-closing edge
  //    runs back along its own lane under the graph, labelled there.
  const floor = Math.max(...ids.map((id) => box.get(id).y + box.get(id).h));
  let lanes = 0;
  const lines = m.edges.map((e) => {
    const a = box.get(e.from);
    const b = box.get(e.to);
    const { y1, y2 } = port.get(e.key);
    const x1 = a.x + a.w;
    const x2 = b.x;
    if (!back.has(e.key)) {
      const xa = x2 - ENTRY;
      const k = Math.max(24, (xa - x1) / 2);
      return { e, d: `M${x1},${y1} C${x1 + k},${y1} ${xa - k},${y2} ${xa},${y2} L${x2 - 1},${y2}`, lx: x2 - 18, ly: y2, anchor: 'end' };     // clear of the arrowhead
    }
    const yb = floor + LANE * ++lanes;
    return { e, back: true, lx: (x1 + x2) / 2, ly: yb, anchor: 'middle',
      d: `M${x1},${y1} C${x1 + 70},${y1} ${x1 + 70},${yb} ${x1},${yb} L${x2},${yb} C${x2 - 70},${yb} ${x2 - 70},${y2} ${x2 - 1},${y2}` };
  });
  return { W: Math.max(...ids.map((id) => box.get(id).x + box.get(id).w)) + MARGIN + side, H: floor + LANE * lanes + MARGIN, box, lines };
}

function edgeLabel(e) {
  if (e.observer) return 'sampler reading /proc';
  const n = e.threads.length;
  const ms = Math.max(...e.threads.map((t) => t.ms ?? 0));
  return `${n > 1 ? `${n}× ` : ''}${e.state} · ${n > 1 && ms ? '≤ ' : ''}${fmtBlock(ms)}`;
}

function edgeTitle(e, name) {
  const who = `${name(e.from)} (pid ${e.from}) → ${name(e.to)} (pid ${e.to})`;
  const rows = e.threads.map((t) => `tid ${t.tid} ${t.state}-blocked ${fmtBlock(t.ms)} on chid ${t.chid} · prio ${t.prio}/${t.rprio} ${t.policy}`);
  const obs = e.observer ? ['FaultLab’s own Blocking Graph sampler reading /proc (the observer, not a fault)'] : [];
  return [who, ...obs, ...rows, ...e.alerts.map((a) => `detector ${a.rule}: blocked ${fmtBlock(a.ms)}`)].join('\n');
}

function Edge({ line, name }) {
  const { e, d, lx, ly, anchor } = line;
  const color = e.observer ? C.ink3 : EDGE[e.state];
  const text = edgeLabel(e);
  const tw = textW(text) + 12;
  const left = anchor === 'end' ? lx - tw + 6 : lx - tw / 2;
  const alert = e.alerts[0];
  const aw = alert ? textW(alertText(alert), 10) + 16 : 0;
  const aleft = anchor === 'end' ? lx - aw + 6 : lx - aw / 2;
  return (
    <g opacity={e.observer ? 0.75 : 1}>
      <title>{edgeTitle(e, name)}</title>
      <path d={d} fill="none" stroke={color} strokeDasharray={e.observer ? '5 4' : undefined}
        strokeWidth={e.observer ? 1.25 : Math.min(1.75 + (e.threads.length - 1) * 0.5, 5) + (alert ? 0.75 : 0)}
        markerEnd={`url(#bg-arrow-${e.observer ? 'obs' : e.state})`} />
      <rect x={left} y={ly - 9} width={tw} height={18} rx={4} fill={C.panel} stroke={alert ? C.crit : color} strokeOpacity={alert ? 1 : 0.55} />
      <text x={lx} y={ly + 4} textAnchor={anchor} fontSize={FS} fill={e.observer ? C.ink2 : C.ink}>
        {e.observer ? text : (
          <>
            <tspan fill={color} fontWeight={700}>{text.slice(0, text.indexOf(e.state) + e.state.length)}</tspan>
            {text.slice(text.indexOf(e.state) + e.state.length)}
          </>
        )}
      </text>
      {alert && (
        <g>
          <rect x={aleft} y={ly - 31} width={aw} height={18} rx={4} fill={C.crit} />
          <text x={lx} y={ly - 18} textAnchor={anchor} fontSize={10} fontWeight={700} fill="#fff"
            dx={anchor === 'end' ? -2 : 0}>{alertText(alert)}{e.alerts.length > 1 ? ` +${e.alerts.length - 1}` : ''}</text>
        </g>
      )}
    </g>
  );
}

const stateColor = (s) => (s === 'STOPPED' ? C.warn : EDGE[s] ?? C.ink2);

function threadDetail(t, name) {
  if (blocked(t)) return `${fmtBlock(t.ms)} → ${name(t.on)}`;
  if (t.state === 'RECEIVE') return `ch ${t.chid}${t.ms ? ` · ${fmtBlock(t.ms)}` : ''}`;
  return t.ms && t.state !== 'RUNNING' && t.state !== 'READY' ? fmtBlock(t.ms) : '';
}

function Node({ p, b, isOpen, onToggle, name, isObserver, alerts }) {
  const hot = alerts.length > 0;
  const stopped = b.tags.some((t) => t.text.includes('STOPPED'));
  const n = p.threads.length;
  const detailChars = Math.floor((b.w - 10 - 214) / (SMALL * 0.6));
  return (
    <g transform={`translate(${b.x},${b.y})`} role="button" tabIndex={0} aria-expanded={isOpen}
      aria-label={`${p.name}, pid ${p.pid}: ${summary(p.threads).join(', ')}. ${isOpen ? 'Hide' : 'Show'} threads.`}
      onClick={() => onToggle(p.pid)} onKeyDown={(ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); onToggle(p.pid); } }}
      className="cursor-pointer outline-none [&:focus-visible>rect:first-of-type]:stroke-ink">
      <rect width={b.w} height={b.h} rx={6} fill={C.raised} stroke={hot ? C.crit : stopped ? C.warn : C.line} strokeWidth={hot || stopped ? 1.5 : 1} />
      <text x={10} y={19} fontSize={12.5} fontWeight={700} fill={C.ink}>{clip(p.name, Math.floor((b.w - 34) / 7.5))}</text>
      <text x={b.w - 10} y={19} textAnchor="end" fontSize={11} fill={C.ink3}>{isOpen ? '▾' : '▸'}</text>
      <text x={10} y={34} fontSize={SMALL} fill={C.ink3}>pid {p.pid} · {n ? `${n} thread${n === 1 ? '' : 's'}` : 'not in this snapshot'}</text>
      {b.lines.map((l, i) => <text key={l} x={10} y={50 + i * 14} fontSize={SMALL} fill={C.ink2}>{l}</text>)}
      {b.tags.map((t) => (
        <g key={t.text} transform={`translate(${t.x},${b.tagsAt + t.row * 21})`}>
          <rect width={t.w} height={17} rx={3} fill={t.fill} />
          <text x={8} y={12} fontSize={10} fontWeight={700} fill={t.ink}>{t.text}</text>
        </g>
      ))}
      {isOpen && (
        <g transform={`translate(0,${b.tableAt})`}>
          <line x1={8} x2={b.w - 8} y1={0} y2={0} stroke={C.line} />
          {[['tid', 32, 'end'], ['state', 40], ['prio', 124], ['pol', 182], ['blocked · on', 214]].map(([h, hx, a]) => (
            <text key={h} x={hx} y={14} textAnchor={a} fontSize={9} fill={C.ink3} letterSpacing="0.04em">{h.toUpperCase()}</text>
          ))}
          {p.threads.map((t, i) => {
            const y = 32 + i * 15;
            const obs = isObserver(p, t);
            const detail = threadDetail(t, name);
            return (
              <g key={t.tid} opacity={obs ? 0.6 : 1}>
                <title>{`tid ${t.tid} ${t.state} · prio ${t.prio} (base ${t.rprio}) ${t.policy}${t.chid != null ? ` · chid ${t.chid}` : ''}${t.on ? ` on pid ${t.on} (${name(t.on)})` : ''}${t.ms ? ` · ${fmtBlock(t.ms)} in this state` : ''}${obs ? ' · FaultLab’s sampler reading /proc' : ''}`}</title>
                <text x={32} y={y} textAnchor="end" fontSize={SMALL} fill={C.ink2}>{t.tid}</text>
                <text x={40} y={y} fontSize={SMALL} fontWeight={blocked(t) || t.state === 'STOPPED' ? 700 : 400} fill={stateColor(t.state)}>{t.state}</text>
                <text x={124} y={y} fontSize={SMALL} fill={t.prio !== t.rprio ? C.ink : C.ink2} fontWeight={t.prio !== t.rprio ? 700 : 400}>{t.prio}/{t.rprio}</text>
                <text x={182} y={y} fontSize={SMALL} fill={C.ink3}>{t.policy}</text>
                <text x={214} y={y} fontSize={SMALL} fill={C.ink2}>{clip(obs ? `${fmtBlock(t.ms)} · /proc read` : detail, detailChars)}</text>
              </g>
            );
          })}
        </g>
      )}
    </g>
  );
}

// A process that is neither blocked nor waited on: a compact chip under the graph.
function Chip({ p, alerts, isOpen, onToggle, name }) {
  const stopped = p.threads.some((t) => t.state === 'STOPPED');
  const sum = summary(p.threads).join(' · ');
  return (
    <div className={isOpen ? 'col-span-full max-w-3xl rounded-md border border-line' : 'min-w-0'}>
      <button type="button" onClick={() => onToggle(p.pid)} aria-expanded={isOpen}
        className={`w-full rounded-md border bg-raised px-3 py-1.5 text-left transition hover:border-ink-3 ${alerts.length ? 'border-crit' : stopped ? 'border-warn' : isOpen ? 'border-transparent' : 'border-line'}`}>
        <span className="flex items-baseline justify-between gap-2">
          <span className="num truncate text-[13px] font-semibold text-ink" title={p.name}>{p.name}</span>
          <span className="num shrink-0 text-[11px] text-ink-3">pid {p.pid} {isOpen ? '▾' : '▸'}</span>
        </span>
        <span className="num block truncate text-[11px] text-ink-2" title={sum}>{sum || 'no threads in this snapshot'}</span>
        {(stopped || alerts.length > 0) && (
          <span className="mt-1 flex flex-wrap gap-1">
            {stopped && <span className="num rounded-sm bg-warn px-1 text-[10px] font-bold text-[#0b0b0b]">■ STOPPED</span>}
            {alerts.map((a) => <span key={`${a.rule}${a.tid}${a.server_pid}`} className="num rounded-sm bg-crit px-1 text-[10px] font-bold text-white">{alertText(a)}</span>)}
          </span>
        )}
      </button>
      {isOpen && (
        <table className="num mb-1 w-full text-[11px]">
          <thead>
            <tr className="text-left text-ink-3">
              {['tid', 'state', 'prio/base', 'policy', 'blocked · on'].map((h) => <th key={h} className="px-3 py-1 font-normal uppercase tracking-wider">{h}</th>)}
            </tr>
          </thead>
          <tbody>
            {p.threads.map((t) => (
              <tr key={t.tid} className="border-t border-line/60">
                <td className="px-3 py-0.5 text-ink-2">{t.tid}</td>
                <td className="px-3 py-0.5 font-semibold" style={{ color: stateColor(t.state) }}>{t.state}</td>
                <td className={`px-3 py-0.5 ${t.prio !== t.rprio ? 'font-bold text-ink' : 'text-ink-2'}`}>{t.prio}/{t.rprio}</td>
                <td className="px-3 py-0.5 text-ink-3">{t.policy}</td>
                <td className="px-3 py-0.5 text-ink-2">{threadDetail(t, name)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

function SamplerLine({ graph, latestTs, clock }) {
  const s = graph.sampler;
  if (!s) return null;
  const me = graph.procs.find((p) => p.name === 'fault_agent')?.threads.find((t) => t.rprio === s.prio);
  const lag = Math.max(latestTs != null ? latestTs - graph.t_ms : 0, clock() - graph.at);
  return (
    <span className="num" title={`${s.scans} scans · scan max ${s.scan_ms_max} ms · sampler thread CPU ${s.thread_cpu_pct} %`}>
      sampler {me ? `${me.policy} ` : 'prio '}{s.prio} · every {s.period_ms} ms · scan {s.scan_ms_avg.toFixed(1)} ms avg · {s.duty_pct.toFixed(1)} % of one vCPU
      {lag > 2000 && (
        <span className="ml-2 font-semibold text-ink">
          <span className="mr-1 inline-block rounded-sm bg-warn px-1 text-[10px] text-[#0b0b0b]">!</span>stale {(lag / 1000).toFixed(1)} s
        </span>
      )}
    </span>
  );
}

const Key = ({ swatch, children }) => <span className="flex items-center gap-2">{swatch}{children}</span>;

export default function BlockingGraph({ graph, latestTs, clock }) {
  const [view, setView] = useState('pipeline');
  const [open, setOpen] = useState(() => new Set());
  const [width, setWidth] = useState(1200);
  const [, setTick] = useState(0);
  const wrapRef = useRef(null);

  useEffect(() => {                                  // lay out for the panel's width
    const ro = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    ro.observe(wrapRef.current);
    return () => ro.disconnect();
  }, []);
  useEffect(() => {                                  // keeps the stale check moving without telemetry
    const id = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, []);

  const ok = graph?.procs != null;
  const m = useMemo(() => (ok ? buildModel(graph, view) : null), [graph, view, ok]);
  const L = useMemo(() => (m?.nodes.length ? layout(m, open, width) : null), [m, open, width]);
  const toggle = (pid) => setOpen((s) => { const n = new Set(s); if (n.has(pid)) n.delete(pid); else n.add(pid); return n; });
  const name = (pid) => m?.procs.get(pid)?.name ?? `pid ${pid}`;
  const isObserver = (p, t) => p.name === 'fault_agent' && t.on === 1 && t.rprio === graph?.sampler?.prio && blocked(t);
  const threads = ok ? graph.procs.reduce((s, p) => s + p.threads.length, 0) : 0;

  return (
    <Panel
      title="Blocking graph · who is blocked on whom · every process, live from /proc"
      right={ok ? <SamplerLine graph={graph} latestTs={latestTs} clock={clock} /> : 'waiting for GET_GRAPH'}
    >
      <div className="mb-3 flex flex-wrap items-center gap-x-5 gap-y-2 text-xs text-ink-2">
        <div className="flex gap-1 rounded-md bg-page p-1" role="radiogroup" aria-label="Graph scope">
          {[['pipeline', 'Pipeline'], ['whole', 'Whole system']].map(([v, label]) => (
            <button key={v} type="button" role="radio" aria-checked={view === v} onClick={() => setView(v)}
              className={`rounded px-2.5 py-1 text-xs transition ${view === v ? 'bg-raised font-semibold text-ink ring-1 ring-ink-3' : 'text-ink-3 hover:text-ink-2'}`}>
              {label}
            </button>
          ))}
        </div>
        {ok && (
          <span className="num text-ink-3">
            {m.shown} of {graph.procs.length} processes · {threads} threads · snapshot {fmtClock(graph.t_ms)}
          </span>
        )}
        <span className="ml-auto flex flex-wrap items-center gap-x-4 gap-y-1">
          <Key swatch={<span className="h-0.5 w-5 rounded" style={{ background: C.s1 }} />}><b className="font-semibold text-ink">SEND</b> waiting for the server to receive</Key>
          <Key swatch={<span className="h-0.5 w-5 rounded" style={{ background: C.s2 }} />}><b className="font-semibold text-ink">REPLY</b> received, no reply yet</Key>
          <Key swatch={<span className="w-5 border-t-2 border-dashed" style={{ borderColor: C.ink3 }} />}>FaultLab’s sampler (observer)</Key>
          <Key swatch={<span className="num rounded-sm bg-crit px-1 text-[10px] font-bold text-white">⚠</span>}>agent detector</Key>
          <Key swatch={<span className="num rounded-sm bg-warn px-1 text-[10px] font-bold text-[#0b0b0b]">■</span>}>STOPPED</Key>
          <span className="text-ink-3">prio = effective/base · click a process for its threads</span>
        </span>
      </div>

      <div ref={wrapRef} className="overflow-x-auto">
        {!graph ? (
          <div className="flex h-40 items-center justify-center text-sm text-ink-3">Waiting for the first GET_GRAPH reply from QNX…</div>
        ) : !ok ? (
          <div className="flex h-40 items-center justify-center px-6 text-center text-sm text-ink-2">
            The agent answered GET_GRAPH with “{graph.error}”. The Blocking Graph needs the fault_agent with the /proc sampler.
          </div>
        ) : !L ? (
          <div className="flex h-24 items-center justify-center text-sm text-ink-3">No thread in this view is SEND- or REPLY-blocked right now.</div>
        ) : (
          <svg width={L.W} height={L.H} viewBox={`0 0 ${L.W} ${L.H}`} className="mx-auto block" style={{ fontFamily: 'var(--font-mono)' }}
            role="img" aria-label="Blocking graph: processes and the processes their threads are blocked on">
            <defs>
              {[['SEND', C.s1], ['REPLY', C.s2], ['obs', C.ink3]].map(([k, c]) => (
                <marker key={k} id={`bg-arrow-${k}`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="9" markerHeight="9"
                  markerUnits="userSpaceOnUse" orient="auto-start-reverse">
                  <path d="M0,1 L10,5 L0,9 z" fill={c} />
                </marker>
              ))}
            </defs>
            {L.lines.map((l) => <Edge key={l.e.key} line={l} name={name} />)}
            {m.nodes.map((p) => (
              <Node key={p.pid} p={p} b={L.box.get(p.pid)} isOpen={open.has(p.pid)} onToggle={toggle} name={name}
                isObserver={isObserver} alerts={m.alertsOf.get(p.pid) ?? []} />
            ))}
          </svg>
        )}
      </div>

      {ok && m.idle.length > 0 && (
        <div className="mt-3 border-t border-line pt-3">
          <div className="label mb-2 text-[10px]!">Not blocked on IPC, nobody blocked on them · {m.idle.length} process{m.idle.length === 1 ? '' : 'es'}</div>
          <div className="grid grid-cols-[repeat(auto-fill,minmax(190px,1fr))] gap-2">
            {m.idle.map((p) => (
              <Chip key={p.pid} p={p} alerts={m.alertsOf.get(p.pid) ?? []} isOpen={open.has(p.pid)} onToggle={toggle} name={name} />
            ))}
          </div>
        </div>
      )}
    </Panel>
  );
}

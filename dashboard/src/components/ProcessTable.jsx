// Live QNX process & priority table, from GET_PROCS (the fault agent reads each
// thread's policy, priority and state from /proc/<pid>/ctl with devctl()).
// Watch the controller's priority move: a QNX server runs at its client's priority.
import { useEffect, useState } from 'react';
import Panel from './Panel.jsx';
import { THREAD_STATES } from '../lib/format.js';

const ORDER = ['ham', 'watchdog', 'sensor', 'controller', 'actuator', 'fault_agent'];
const ROLE = {
  watchdog: 'Supervisor · spawns the pipeline',
  sensor: 'Periodic client · 20 ms, 10 ms deadline',
  controller: 'Server · runs at its client’s priority',
  actuator: 'Server · end of the chain',
  fault_agent: 'TCP :9090 · chaos injector + /proc reader',
};

function threadLabel(proc, t, samplerPrio) {
  if (proc === 'fault_agent') {
    if (t.tid === 1) return 'control loop';
    if (t.policy === 'FIFO' && t.prio === samplerPrio) return 'graph sampler';   // walks /proc every 200 ms
    if (t.policy === 'FIFO' && t.prio === 25) return 'CPU hog';
    if (t.policy === 'RR' && t.state !== 12) return 'IPC flood';
    return 'freeze timer';
  }
  if (proc === 'ham') return t.prio > 63 ? 'event threads' : 'worker threads';
  return 'main thread';
}

function inheritNote(name, prio) {
  if (name !== 'controller' && name !== 'actuator') return null;
  if (prio === 15) return { up: true, text: 'inherited from sensor (15)' };
  if (prio < 10) return { up: false, text: `inherited from IPC flood (${prio})` };
  if (prio > 15) return { up: true, text: `inherited from IPC flood (${prio})` };
  return null;
}

function rows(list, samplerPrio) {
  let hamSeen = false;
  return [...list]
    .sort((a, b) => ORDER.indexOf(a.name) - ORDER.indexOf(b.name) || b.threads.length - a.threads.length)
    .map((p) => {
      let role = ROLE[p.name];
      if (p.name === 'ham') {
        role = hamSeen ? 'HAM Guardian · restarts HAM itself' : 'QNX High Availability Manager';
        hamSeen = true;
      }
      const groups = [];
      for (const t of p.threads) {
        const label = threadLabel(p.name, t, samplerPrio);
        const g = groups.find((x) => x.label === label && x.policy === t.policy && x.prio === t.prio);
        if (g) { g.count += 1; g.states.add(t.state); } else groups.push({ label, policy: t.policy, prio: t.prio, count: 1, states: new Set([t.state]), tid: t.tid });
      }
      return { ...p, role, groups };
    });
}

function PolicyBadge({ policy }) {
  const style = policy === 'FIFO'
    ? 'border-ink-2 text-ink font-bold'
    : policy === 'RR' ? 'border-line text-ink-2' : 'border-line text-ink-3';
  return <span className={`num inline-block w-14 rounded border px-1 py-0.5 text-center text-[11px] ${style}`}>{policy}</span>;
}

function PrioCell({ prio }) {
  return (
    <div className="flex items-center gap-2">
      <span className="num w-8 text-right font-semibold text-ink">{prio}</span>
      <span className="h-1.5 w-16 overflow-hidden rounded-full bg-page" aria-hidden>
        <span className="block h-full rounded-full bg-ink-3" style={{ width: `${(100 * Math.min(prio, 63)) / 63}%` }} />
      </span>
    </div>
  );
}

function StateCell({ states }) {
  const names = [...states].map((s) => THREAD_STATES[s] ?? s);
  const stopped = names.includes('STOPPED');
  return (
    <span className={`num whitespace-nowrap text-xs ${stopped ? 'font-bold text-ink' : 'text-ink-2'}`}>
      {stopped && <span className="mr-1 inline-block rounded-sm bg-warn px-1 text-[10px] text-[#0b0b0b]">!</span>}
      {names.join(' / ')}
    </span>
  );
}

export default function ProcessTable({ procs, clock = Date.now, samplerPrio }) {
  const [now, setNow] = useState(clock());
  useEffect(() => { const id = setInterval(() => setNow(clock()), 1000); return () => clearInterval(id); }, [clock]);
  const age = procs ? Math.max(0, (now - procs.at) / 1000) : null;
  const list = procs ? rows(procs.list, samplerPrio) : [];
  const threads = procs ? procs.list.reduce((s, p) => s + p.threads.length, 0) : 0;

  return (
    <Panel
      title="QNX processes & priorities · live from /proc"
      right={procs ? (
        <span className="num">{list.length} processes · {threads} threads · {age > 4 ? <span className="font-semibold text-ink">stale {age.toFixed(0)} s (agent starved?)</span> : `updated ${age.toFixed(0)} s ago`}</span>
      ) : 'waiting for GET_PROCS'}
      bodyClass="overflow-x-auto"
    >
      <table className="w-full min-w-[720px] text-sm">
        <thead>
          <tr className="border-b border-line text-left">
            {['Process', 'PID', 'Thread', 'Policy', 'Priority', 'State', 'Notes'].map((h) => (
              <th key={h} className="label px-4 py-2 text-[10px]!">{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {list.map((p) => p.groups.map((g, i) => {
            const note = inheritNote(p.name, g.prio);
            return (
              <tr key={`${p.pid}-${g.label}-${g.prio}`} className={`${i === p.groups.length - 1 ? 'border-b border-line/70' : ''} hover:bg-white/[0.02]`}>
                <td className="px-4 py-1.5 align-top">
                  {i === 0 && (<><div className="num font-semibold text-ink">{p.name}</div><div className="text-[11px] text-ink-3">{p.role}</div></>)}
                </td>
                <td className="num px-4 py-1.5 align-top text-xs text-ink-2">{i === 0 ? p.pid : ''}</td>
                <td className="whitespace-nowrap px-4 py-1.5 align-top text-xs text-ink-2">
                  {g.label}{g.count > 1 ? <span className="num ml-1 text-ink">×{g.count}</span> : <span className="num ml-1 text-ink-3">tid {g.tid}</span>}
                </td>
                <td className="px-4 py-1.5 align-top"><PolicyBadge policy={g.policy} /></td>
                <td className="px-4 py-1.5 align-top"><PrioCell prio={g.prio} /></td>
                <td className="px-4 py-1.5 align-top"><StateCell states={g.states} /></td>
                <td className="px-4 py-1.5 align-top text-xs text-ink-2">
                  {note ? <span className="num">{note.up ? '▲' : '▼'} {note.text}</span>
                    : p.name === 'sensor' ? 'outranks the flood, not the hog'
                    : g.label === 'IPC flood' ? 'SEND-blocked on controller channel'
                    : g.label === 'CPU hog' ? 'spinning, outranks everything' : ''}
                </td>
              </tr>
            );
          }))}
          {!list.length && (
            <tr><td colSpan={7} className="px-4 py-8 text-center text-ink-3">No process data yet.</td></tr>
          )}
        </tbody>
      </table>
    </Panel>
  );
}

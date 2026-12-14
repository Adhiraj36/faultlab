// Manual chaos controls. Each button sends one command line to the QNX fault agent.
import { useEffect, useState } from 'react';
import Panel from './Panel.jsx';

const FAULTS = [
  { cmd: 'INJECT_KILL', title: 'Kill controller', tag: 'HAM crash recovery',
    desc: 'SIGKILL the controller. QNX HAM restarts it; FaultLab times the recovery.', lockS: 1 },
  { cmd: 'INJECT_FREEZE', fault: 'FREEZE', title: 'Freeze controller', tag: 'IPC TimerTimeout deadlock test',
    desc: 'SIGSTOP for 2.5 s. The sensor’s kernel timeout turns a would-be deadlock into STALLED frames.', lockS: 2.8 },
  { cmd: 'INJECT_CPU_HOG', fault: 'CPU_HOG', title: 'CPU hog', tag: '2 s SCHED_FIFO starvation',
    desc: 'A FIFO prio-25 spinner on every CPU outranks the whole pipeline (sensor is 15).', lockS: 2.5 },
  { cmd: 'INJECT_IPC_FLOOD', fault: 'IPC_FLOOD', title: 'IPC flood', tag: 'Priority queue saturation',
    desc: '8 SCHED_RR threads MsgSend to the controller nonstop for 2 s.', lockS: 2.5 },
];

export default function ChaosPanel({ send, link, activeFault, lastAck, floodPrio, setFloodPrio, suiteRunning, replay }) {
  const [locks, setLocks] = useState({});
  const [now, setNow] = useState(Date.now());           // button lock-outs run on wall time
  const anyLock = Object.values(locks).some((t) => t > now);
  useEffect(() => {
    if (!anyLock && !activeFault) return undefined;
    const id = setInterval(() => setNow(Date.now()), 100);
    return () => clearInterval(id);
  }, [anyLock, activeFault]);

  const fire = (f) => {
    const cmd = f.cmd === 'INJECT_IPC_FLOOD' ? `INJECT_IPC_FLOOD ${floodPrio}` : f.cmd;
    if (send(cmd)) setLocks((l) => ({ ...l, [f.cmd]: Date.now() + f.lockS * 1000 }));
  };
  const offline = !link.agent || replay;                  // a replay only shows what was captured

  return (
    <Panel title="Chaos controls" right={replay ? 'disabled in a replay' : suiteRunning ? 'locked while the suite runs' : activeFault ? `${activeFault.fault} running…` : 'one fault at a time'}>
      <div className="space-y-2">
        {FAULTS.map((f) => {
          const until = locks[f.cmd] ?? 0;
          const left = Math.max(0, until - now);
          const busy = f.fault && activeFault && activeFault.fault !== 'KILL';
          const disabled = offline || suiteRunning || left > 0 || busy;
          return (
            <button key={f.cmd} type="button" disabled={disabled} onClick={() => fire(f)}
              className="group relative w-full overflow-hidden rounded-md border border-line bg-raised px-3 py-2.5 text-left transition enabled:hover:border-ink-3 enabled:hover:bg-[#222731] disabled:cursor-not-allowed disabled:opacity-55">
              {left > 0 && (
                <span className="absolute inset-y-0 left-0 bg-white/[0.06]" style={{ width: `${(100 * left) / (f.lockS * 1000)}%` }} />
              )}
              <span className="relative flex items-center justify-between gap-2">
                <span className="text-sm font-semibold text-ink">{f.title}</span>
                <span className="num rounded border border-line px-1.5 py-0.5 text-[10px] text-ink-2">
                  {f.cmd === 'INJECT_IPC_FLOOD' ? `${f.cmd} ${floodPrio}` : f.cmd}
                </span>
              </span>
              <span className="relative mt-0.5 block text-xs font-medium text-ink-2">{f.tag}{left > 0 ? ` · ${(left / 1000).toFixed(1)} s` : ''}</span>
              <span className="relative mt-1 block text-xs leading-snug text-ink-3">{f.desc}</span>
            </button>
          );
        })}

        <div className="rounded-md border border-line px-3 py-2.5">
          <div className="text-xs font-semibold text-ink-2">Flood priority (the sensor runs at FIFO 15)</div>
          <div className="mt-2 grid grid-cols-2 gap-1 rounded-md bg-page p-1" role="radiogroup" aria-label="IPC flood priority">
            {[{ p: 8, t: 'below sensor', d: 'QNX serves the sensor first' }, { p: 20, t: 'above sensor', d: 'flood starves the sensor' }].map((o) => (
              <button key={o.p} type="button" role="radio" aria-checked={floodPrio === o.p} onClick={() => setFloodPrio(o.p)}
                disabled={suiteRunning || replay}
                className={`rounded px-2 py-1.5 text-left text-xs transition ${floodPrio === o.p ? 'bg-raised text-ink ring-1 ring-ink-3' : 'text-ink-3 hover:text-ink-2'}`}>
                <span className="num font-bold">prio {o.p}</span> · {o.t}
                <span className="block text-[11px] text-ink-3">{o.d}</span>
              </button>
            ))}
          </div>
        </div>

        <button type="button" disabled={offline || suiteRunning} onClick={() => send('RESET')}
          className="w-full rounded-md border border-line px-3 py-2 text-sm font-semibold text-ink-2 transition enabled:hover:border-ink-3 enabled:hover:text-ink disabled:opacity-50">
          RESET <span className="font-normal text-ink-3">· end a freeze, hog or flood now</span>
        </button>

        <div className="num min-h-5 truncate text-xs text-ink-3" aria-live="polite">
          {lastAck ? (
            <>
              <span className="text-ink-2">reply</span> {lastAck.ack} {lastAck.ok ? '✓' : '✗'}{' '}
              {lastAck.ok ? (lastAck.pid ? `pid ${lastAck.pid}` : 'ok') : lastAck.error}
            </>
          ) : replay ? 'replay: commands are not sent' : offline ? 'agent offline' : 'ready'}
        </div>
      </div>
    </Panel>
  );
}

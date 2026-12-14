// Newest-first list of backend events (watchdog, HAM recoveries, fault injections, and the
// Blocking Graph detectors). Events this list doesn't know yet still show, with their fields.
import Panel from './Panel.jsx';
import { engineLabel, fmtBlock, fmtClock, fmtInt, fmtMs } from '../lib/format.js';

const episode = (e) => `${e.rule}/${e.client_pid}/${e.tid}/${e.server_pid}`;   // one detector episode

function describe(e, opened) {
  switch (e.event) {
    case 'started': return { icon: '▶', text: `Pipeline started · controller guarded by ${engineLabel(e.recovery_engine)}` };
    case 'stopped': return { icon: '■', text: 'Pipeline stopped' };
    case 'fault_injected':
      return { icon: '⚡', strong: true, text: `Injected ${e.fault}${e.prio ? ` · prio ${e.prio}` : ''} → ${e.target ? `${e.target} (pid ${e.pid})` : `pid ${e.pid}`}` };
    case 'fault_cleared':
      return { icon: '✓', text: `${e.fault} over${e.fault === 'IPC_FLOOD' ? ` · ${fmtInt(e.msgs)} msgs delivered` : ''}` };
    case 'controller_restarted':
      return { icon: '↻', strong: true, text: `Controller back in ${fmtMs(e.recovery_ms)} · ${engineLabel(e.recovery_engine)} · pid ${e.old_pid} → ${e.new_pid}` };
    case 'detector': {        // e.g. HOSTAGE · controller REPLY-blocked 294 ms on actuator (STOPPED)
      const how = e.client_state ? `${e.client_state}-blocked` : 'blocked';
      const prio = e.client_prio && e.server_prio && e.client_prio !== e.server_prio ? ` · prio ${e.client_prio} waits on prio ${e.server_prio}` : '';
      return { icon: '⚠', alert: true,
        text: `${e.rule} · ${e.client} ${how}${e.blocked_ms ? ` ${fmtBlock(e.blocked_ms)}` : ''} on ${e.server}${e.server_state ? ` (${e.server_state})` : ''}${prio}` };
    }
    case 'detector_cleared': {
      const d = opened.get(episode(e));
      return { icon: '✓', text: `${e.rule} cleared${d ? ` · ${d.client} on ${d.server}` : ''} · held ${fmtBlock(e.held_ms)}` };
    }
    default: {
      if (e.event?.endsWith('_restarted')) return { icon: '↻', text: `${e.event.replace('_restarted', '')} restarted in ${fmtMs(e.recovery_ms)}` };
      const { ts_ms: _ts, event, ...rest } = e;
      return { icon: '·', text: [event, ...Object.entries(rest).map(([k, v]) => `${k}=${v}`)].join(' ') };
    }
  }
}

export default function EventLog({ events }) {
  const opened = new Map();                  // newest "detector" event of each episode, to name a "cleared"
  for (const e of events) if (e.event === 'detector' && !opened.has(episode(e))) opened.set(episode(e), e);
  return (
    <Panel title="Event log" right={<span className="num">{events.length} events</span>} bodyClass="max-h-72 overflow-y-auto">
      <ol className="divide-y divide-line/60">
        {events.map((e) => {
          const d = describe(e, opened);
          return (
            <li key={`${e.ts_ms}-${e.event}-${e.fault ?? ''}-${e.new_pid ?? ''}-${e.rule ?? ''}-${e.client_pid ?? ''}-${e.tid ?? ''}`}
              className={`flex gap-3 px-4 py-1.5 text-xs ${d.alert ? 'bg-crit/10' : ''}`}>
              <span className="num shrink-0 text-ink-3">{fmtClock(e.ts_ms)}</span>
              <span className={`w-3 shrink-0 text-center ${d.alert ? 'font-bold text-crit' : 'text-ink-2'}`} aria-hidden>{d.icon}</span>
              <span className={d.alert ? 'font-semibold text-ink' : d.strong ? 'text-ink' : 'text-ink-2'}>{d.text}</span>
            </li>
          );
        })}
        {!events.length && <li className="px-4 py-6 text-center text-sm text-ink-3">No events yet.</li>}
      </ol>
    </Panel>
  );
}

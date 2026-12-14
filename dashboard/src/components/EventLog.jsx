// Newest-first list of backend events (watchdog, HAM recoveries, fault injections).
import Panel from './Panel.jsx';
import { engineLabel, fmtClock, fmtInt, fmtMs } from '../lib/format.js';

function describe(e) {
  switch (e.event) {
    case 'started': return { icon: '▶', text: `Pipeline started · controller guarded by ${engineLabel(e.recovery_engine)}` };
    case 'stopped': return { icon: '■', text: 'Pipeline stopped' };
    case 'fault_injected':
      return { icon: '⚡', strong: true, text: `Injected ${e.fault}${e.prio ? ` · prio ${e.prio}` : ''} → pid ${e.pid}` };
    case 'fault_cleared':
      return { icon: '✓', text: `${e.fault} over${e.fault === 'IPC_FLOOD' ? ` · ${fmtInt(e.msgs)} msgs delivered` : ''}` };
    case 'controller_restarted':
      return { icon: '↻', strong: true, text: `Controller back in ${fmtMs(e.recovery_ms)} · ${engineLabel(e.recovery_engine)} · pid ${e.old_pid} → ${e.new_pid}` };
    default:
      if (e.event?.endsWith('_restarted')) return { icon: '↻', text: `${e.event.replace('_restarted', '')} restarted in ${fmtMs(e.recovery_ms)}` };
      return { icon: '·', text: e.event };
  }
}

export default function EventLog({ events }) {
  return (
    <Panel title="Event log" right={<span className="num">{events.length} events</span>} bodyClass="max-h-72 overflow-y-auto">
      <ol className="divide-y divide-line/60">
        {events.map((e) => {
          const d = describe(e);
          return (
            <li key={`${e.ts_ms}-${e.event}-${e.fault ?? ''}-${e.new_pid ?? ''}`} className="flex gap-3 px-4 py-1.5 text-xs">
              <span className="num shrink-0 text-ink-3">{fmtClock(e.ts_ms)}</span>
              <span className="w-3 shrink-0 text-center text-ink-2" aria-hidden>{d.icon}</span>
              <span className={d.strong ? 'text-ink' : 'text-ink-2'}>{d.text}</span>
            </li>
          );
        })}
        {!events.length && <li className="px-4 py-6 text-center text-sm text-ink-3">No events yet.</li>}
      </ol>
    </Panel>
  );
}

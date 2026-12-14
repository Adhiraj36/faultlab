// Small formatting helpers shared by the components and the audit report.

export const fmtUs = (us) => {
  if (us == null || Number.isNaN(us)) return '—';
  if (us < 1000) return `${Math.round(us)} µs`;
  if (us < 1_000_000) return `${(us / 1000).toFixed(us < 10_000 ? 2 : 1)} ms`;
  return `${(us / 1_000_000).toFixed(2)} s`;
};

export const fmtMs = (ms) => (ms == null ? '—' : `${ms.toFixed(ms < 100 ? 2 : 0)} ms`);

export const fmtInt = (n) => (n == null ? '—' : n.toLocaleString('en-US'));

// How long a thread has been blocked: the kernel's nsec_since_block in whole ms, as GET_GRAPH and
// the detectors report it (GET_GRAPH leaves "ms" out when it is 0, i.e. under 1 ms).
export const fmtBlock = (ms) => {
  if (!ms) return '< 1 ms';
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`;
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)} min ${Math.floor((ms % 60_000) / 1000)} s`;
  return `${Math.floor(ms / 3_600_000)} h ${Math.floor((ms % 3_600_000) / 60_000)} min`;
};

export const fmtClock = (tsMs) => {
  const d = new Date(tsMs);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
};

export const missesOf = (f) => (f.deadline_missed || 0) + (f.dropped || 0);

export function stats(values) {
  if (!values.length) return { avg: null, max: null, p99: null, min: null };
  const sorted = [...values].sort((a, b) => a - b);
  const sum = values.reduce((a, b) => a + b, 0);
  return {
    avg: sum / values.length,
    max: sorted[sorted.length - 1],
    min: sorted[0],
    p99: sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.99))],
  };
}

// Pipeline states (from sensor.c) -> status color + icon + label.
export const STATE_STYLE = {
  OK: { color: 'var(--color-good)', ink: '#fff', icon: '✓', label: 'OK' },
  DEGRADED: { color: 'var(--color-warn)', ink: '#0b0b0b', icon: '!', label: 'DEGRADED' },
  RECOVERING: { color: 'var(--color-serious)', ink: '#0b0b0b', icon: '↻', label: 'RECOVERING' },
  STALLED: { color: 'var(--color-crit)', ink: '#fff', icon: '■', label: 'STALLED' },
  GAP: { color: '#3a3f48', ink: '#fff', icon: '·', label: 'NO DATA' },
};

// QNX 8.0 thread states (sys/states.h), as reported by DCMD_PROC_TIDSTATUS.
export const THREAD_STATES = [
  'DEAD', 'RUNNING', 'READY', 'STOPPED', 'SEND', 'RECEIVE', 'REPLY', 'MQ_SEND', 'MQ_RECEIVE',
  'WAITPAGE', 'SIGSUSPEND', 'SIGWAITINFO', 'NANOSLEEP', 'MUTEX', 'CONDVAR', 'JOIN', 'INTR',
  'SEM', 'WAITCTX', 'RWLOCK_RD', 'RWLOCK_WR', 'BARRIER', 'PIPE', '?', 'CREATE', 'DESTROY',
  'MUON_MUTEX', 'TRACEBUF', 'INTR_ATTACH',
];

export const engineLabel = (e) =>
  e === 'QNX_HAM' ? 'QNX HAM' : e === 'WATCHDOG' ? 'FaultLab watchdog' : 'unknown';

export function download(filename, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = Object.assign(document.createElement('a'), { href: url, download: filename });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// Plain hex for SVG chart attributes (CSS variables don't work in SVG attributes).
export const C = {
  s1: '#338ced', s2: '#e76624', crit: '#dc3c3d', good: '#0aac23', warn: '#fbb315', serious: '#f18a59',
  ink: '#e8eaed', ink2: '#9aa1ad', ink3: '#6b7280', grid: '#2a2f38', axis: '#474b53', panel: '#14171c', raised: '#1b1f26',
  line: '#262b34', page: '#0b0d10',
};

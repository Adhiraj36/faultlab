import { engineLabel } from '../lib/format.js';

function LinkPill({ label, sub, up, status }) {
  return (
    <div className="flex items-center gap-2 rounded-md border border-line bg-raised px-3 py-1.5 text-xs">
      <span className={`size-2 rounded-full ${up ? 'live-dot bg-good' : 'bg-crit'}`} aria-hidden />
      <span className="font-semibold text-ink">{label}</span>
      <span className="num text-ink-3">{sub}</span>
      <span className={up ? 'text-ink-2' : 'font-semibold text-ink'}>{status ?? (up ? 'online' : 'offline')}</span>
    </div>
  );
}

export default function Header({ link, engine, replay }) {
  return (
    <header className="sticky top-0 z-20 flex flex-wrap items-center justify-between gap-4 border-b border-line bg-page/85 px-6 py-3 backdrop-blur">
      <div className="flex items-center gap-3">
        <svg viewBox="0 0 32 32" className="size-9" aria-hidden>
          <rect width="32" height="32" rx="7" fill="#1b1f26" stroke="#262b34" />
          <path d="M5 19h5l3-9 4 14 3-9h7" fill="none" stroke="#338ced" strokeWidth="2.4" strokeLinejoin="round" strokeLinecap="round" />
        </svg>
        <div>
          <div className="flex items-baseline gap-3">
            <span className="text-lg font-bold tracking-[0.22em] text-ink">FAULTLAB</span>
            <span className="label">Mission Control</span>
          </div>
          <div className="num text-xs text-ink-3">QNX 8.0 · aarch64le · QEMU virt · sensor → controller → actuator</div>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {replay ? (
          <LinkPill label="Replay" sub="recorded capture" up={replay.status === 'ready'}
            status={replay.status === 'ready' ? (replay.playing ? 'playing' : 'paused') : replay.status} />
        ) : (
          <LinkPill label="Bridge" sub="ws:8080" up={link.bridge} />
        )}
        <LinkPill label="QNX agent" sub={replay ? 'as captured' : 'tcp:9090'} up={link.agent} />
        <div className="rounded-md border border-line bg-raised px-3 py-1.5 text-xs">
          <span className="text-ink-3">Recovery engine </span>
          <span className="font-semibold text-ink">{engineLabel(engine)}</span>
        </div>
      </div>
    </header>
  );
}

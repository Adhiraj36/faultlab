// Replay banner and transport, shown at the top of every ?replay= page: what is being replayed,
// a link to the raw capture, play/pause, restart, speed, and a progress bar.
const fmtPos = (ms) => {
  const s = Math.max(0, ms) / 1000;
  return `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, '0')}`;
};

// Local time, like every other clock on the page, with its zone so it can't be misread.
const fmtDate = (ms) =>
  new Date(ms).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZoneName: 'short' });

export default function ReplayBar({ replay, ctl }) {
  const ready = replay.status === 'ready';
  const done = ready && !replay.playing && replay.pos >= replay.total;
  const pct = replay.total ? (100 * replay.pos) / replay.total : 0;
  const btn = 'rounded-md border border-line px-3 py-1.5 text-xs font-semibold text-ink-2 transition enabled:hover:border-ink-3 enabled:hover:text-ink disabled:opacity-40';

  return (
    <section className="rounded-lg border border-s1/60 bg-panel" aria-label="Replay">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3">
        <span className="rounded-sm bg-s1 px-1.5 py-0.5 text-[11px] font-bold tracking-wider text-white">REPLAY</span>
        <p className="mr-auto min-w-0 text-sm text-ink-2">
          Replay of a real QNX 8.0 capture (QEMU aarch64le, {replay.startedMs ? fmtDate(replay.startedMs) : '…'}).
          {' '}Raw capture: <a href={replay.raw} className="num break-all text-ink underline decoration-ink-3 underline-offset-2 hover:decoration-ink">{replay.raw}</a>
          {replay.source && <span className="block text-xs text-ink-3">recorded by {replay.source}{replay.sessions > 1 ? ` · ${replay.sessions} sessions, played back to back` : ''}</span>}
        </p>
        <div className="flex items-center gap-2">
          <button type="button" className={btn} disabled={!ready} onClick={ctl.toggle} aria-label={replay.playing ? 'Pause' : 'Play'}>
            {replay.playing ? '❚❚ Pause' : done ? '▶ Play again' : '▶ Play'}
          </button>
          <button type="button" className={btn} disabled={!ready} onClick={ctl.restart}>↺ Restart</button>
          <div className="flex gap-1 rounded-md bg-page p-1" role="radiogroup" aria-label="Replay speed">
            {[1, 2, 4].map((s) => (
              <button key={s} type="button" role="radio" aria-checked={replay.speed === s} disabled={!ready || replay.forced}
                onClick={() => ctl.setSpeed(s)}
                className={`num rounded px-2 py-0.5 text-xs transition disabled:opacity-40 ${replay.speed === s ? 'bg-raised text-ink ring-1 ring-ink-3' : 'text-ink-3 enabled:hover:text-ink-2'}`}>
                {s}×
              </button>
            ))}
          </div>
        </div>
      </div>
      <div className="flex items-center gap-3 border-t border-line px-4 py-2">
        <span className="num w-28 shrink-0 text-xs text-ink-2">{fmtPos(replay.pos)} / {fmtPos(replay.total)}</span>
        <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-page" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)}>
          <div className="h-full rounded-full bg-s1" style={{ width: `${pct}%` }} />
        </div>
        <span className="num shrink-0 text-xs text-ink-3">
          {replay.status === 'loading' ? `loading ${replay.url}…`
            : replay.status === 'error' ? <span className="font-semibold text-ink">couldn’t load {replay.url}: {replay.error}</span>
            : replay.forced ? '1× while the recorded suite replays'
            : done ? 'end of capture' : replay.playing ? `playing at ${replay.speed}×` : 'paused'}
        </span>
      </div>
    </section>
  );
}

// "Run Full Resilience Suite": a 30 s hands-free audit with a live stepper,
// a 0-100 Resilience Score, a PASS/FAIL badge, and JSON + Markdown export.
// In a replay the suite can't be started by hand: it runs when the capture's recorded suite
// starts, re-scores the replayed stream, and is compared with the result recorded live.
import { useEffect, useState } from 'react';
import { download } from '../lib/format.js';
import { compareResults, INJECT_AT_S, PASS_SCORE, PHASES, SUITE_SECONDS, toMarkdown } from '../lib/suite.js';

function Verdict({ pass, big }) {
  return (
    <span className={`inline-flex items-center gap-1.5 rounded font-bold tracking-wider ${big ? 'px-3 py-1 text-lg' : 'px-1.5 py-0.5 text-[11px]'}`}
      style={{ background: pass ? 'var(--color-good)' : 'var(--color-crit)', color: '#fff' }}>
      <span aria-hidden>{pass ? '✓' : '✗'}</span>{pass ? 'PASS' : 'FAIL'}
    </span>
  );
}

function Step({ phase, index, status, progress, result }) {
  const ring = status === 'running' ? 'border-s1' : 'border-line';
  return (
    <div className={`relative min-w-0 overflow-hidden rounded-md border ${ring} bg-raised px-3 py-2`} style={{ flexGrow: phase.secs, flexBasis: 0 }}>
      {status === 'running' && <div className="absolute inset-y-0 left-0 bg-s1/15" style={{ width: `${progress * 100}%` }} />}
      <div className="relative flex items-center justify-between gap-2">
        <span className="flex min-w-0 items-center gap-2">
          <span className={`num inline-flex size-5 shrink-0 items-center justify-center rounded-full border text-[11px] font-bold ${status === 'running' ? 'border-s1 text-ink' : 'border-line text-ink-2'}`}>{index + 1}</span>
          <span className="truncate text-sm font-semibold text-ink">{phase.title}</span>
        </span>
        {result ? <Verdict pass={result.pass} /> : <span className="num shrink-0 text-[11px] text-ink-3">{phase.secs} s</span>}
      </div>
      <div className="relative mt-1 line-clamp-2 min-h-8 text-[11px] leading-4 text-ink-3">
        {result ? <span className="num text-ink-2">{result.score}/{result.max} pts</span> : phase.fault ? <span className="num">{phase.fault} @ +{INJECT_AT_S}s</span> : 'no fault'} · {phase.goal}
      </div>
    </div>
  );
}

// Replay only: the re-scored result next to the one the live run recorded.
function ReplayCheck({ recorded, result, running }) {
  if (!recorded) {
    return result ? <>Re-scored from the replayed stream; this capture holds no recorded live result to compare with.</> : null;
  }
  const live = `${recorded.score}/${recorded.max_score} ${recorded.verdict}`;
  if (!result) return <>Recorded live result: <span className="num text-ink">{live}</span>{running ? ' · re-scoring the replay with the same code…' : ''}</>;
  const diffs = compareResults(recorded, result);
  const scoring = diffs.filter((d) => d.scoring);
  return (
    <>
      Re-scored from the replayed stream by the same suite code · recorded live: <span className="num text-ink">{live}</span> ·{' '}
      {!diffs.length ? <span className="font-semibold text-ink">identical, check for check</span>
        : !scoring.length ? <span className="text-ink">same score and checks; {diffs.length} measured detail{diffs.length > 1 ? 's' : ''} differ</span>
        : <span className="font-semibold text-ink">differs: {scoring.map((d) => d.text).join(' · ')}</span>}
      {diffs.length > 0 && <span className="num block truncate text-ink-3" title={diffs.map((d) => d.text).join('\n')}>{diffs.map((d) => d.text).join(' · ')}</span>}
    </>
  );
}

export default function SuiteBar({ suite, runSuite, abortSuite, link, floodPrio, clock, replay }) {
  const [now, setNow] = useState(clock());
  const [open, setOpen] = useState(true);
  const running = suite.status === 'running';
  useEffect(() => {
    if (!running) return undefined;
    const id = setInterval(() => setNow(clock()), 100);
    return () => clearInterval(id);
  }, [running, clock]);

  const before = running ? PHASES.slice(0, suite.phase).reduce((s, p) => s + p.secs, 0) : 0;
  const inPhase = running ? Math.min(PHASES[suite.phase].secs, Math.max(0, now - suite.phaseStart) / 1000) : 0;
  const elapsed = before + inPhase;
  const results = suite.results ?? [];
  const r = suite.result;
  const stamp = r ? r.generated_at.replace(/[:.]/g, '-').slice(0, 19) : '';

  return (
    <section className="rounded-lg border border-line bg-panel">
      <div className="flex flex-wrap items-center gap-4 border-b border-line px-4 py-3">
        <div className="mr-auto">
          <h2 className="label">Resilience suite · {SUITE_SECONDS} s automated audit</h2>
          <p className="mt-1 text-xs text-ink-3">
            Baseline → crash → deadlock → IPC flood, scored out of 100. PASS = score ≥ {PASS_SCORE} and every critical check.
            {!replay && floodPrio !== 8 && <span className="font-semibold text-ink-2"> Flood priority is {floodPrio} (above the sensor): expect phase 4 to fail.</span>}
          </p>
          {replay && (
            <p className="mt-1 text-xs text-ink-2">
              {replay.recorded || r || running
                ? <ReplayCheck recorded={replay.recorded} result={r} running={running} />
                : 'Replay: the suite runs here only when the capture recorded one (a "#SUITE" marker), re-scoring the replayed stream.'}
            </p>
          )}
        </div>
        {r && (
          <div className="flex items-center gap-3">
            <div className="text-right">
              <div className="num text-3xl font-bold leading-none text-ink">{r.score}<span className="text-base font-normal text-ink-3">/100</span></div>
              <div className="label mt-1 text-[10px]!">Resilience score</div>
            </div>
            <Verdict pass={r.verdict === 'PASS'} big />
          </div>
        )}
        <div className="flex items-center gap-2">
          {r && (
            <>
              <button type="button" onClick={() => download(`faultlab-audit-${stamp}.json`, JSON.stringify(r, null, 2), 'application/json')}
                className="rounded-md border border-line px-3 py-2 text-xs font-semibold text-ink-2 hover:border-ink-3 hover:text-ink">Export JSON</button>
              <button type="button" onClick={() => download(`faultlab-audit-${stamp}.md`, toMarkdown(r), 'text/markdown')}
                className="rounded-md border border-line px-3 py-2 text-xs font-semibold text-ink-2 hover:border-ink-3 hover:text-ink">Export Markdown</button>
            </>
          )}
          {running && replay ? (
            <span className="num rounded-md border border-line px-4 py-2 text-sm text-ink-2">Replaying the recorded suite · {(SUITE_SECONDS - elapsed).toFixed(1)} s left</span>
          ) : running ? (
            <button type="button" onClick={abortSuite} className="rounded-md border border-ink-3 px-4 py-2 text-sm font-semibold text-ink hover:bg-white/5">
              Abort · {(SUITE_SECONDS - elapsed).toFixed(1)} s left
            </button>
          ) : (
            <button type="button" onClick={runSuite} disabled={!link.agent || !!replay} title={replay ? 'Disabled in a replay' : undefined}
              className="rounded-md bg-ink px-4 py-2 text-sm font-bold text-page transition enabled:hover:bg-white disabled:cursor-not-allowed disabled:opacity-40">
              ▶ Run Full Resilience Suite
            </button>
          )}
        </div>
      </div>

      <div className="px-4 py-3">
        <div className="flex gap-2">
          {PHASES.map((p, i) => (
            <Step key={p.id} phase={p} index={i} result={results[i]}
              status={running && i === suite.phase ? 'running' : results[i] ? 'done' : 'pending'}
              progress={running && i === suite.phase ? inPhase / p.secs : 0} />
          ))}
        </div>
        <div className="mt-2 h-1 overflow-hidden rounded-full bg-page">
          <div className="h-full rounded-full bg-s1 transition-[width] duration-100" style={{ width: `${(100 * (r ? SUITE_SECONDS : elapsed)) / SUITE_SECONDS}%` }} />
        </div>
        {suite.aborted && !running && <p className="mt-2 text-xs text-ink-2">Suite aborted, and RESET sent to the agent.</p>}
      </div>

      {r && (
        <div className="border-t border-line">
          <button type="button" onClick={() => setOpen((o) => !o)} className="flex w-full items-center justify-between px-4 py-2 text-left text-xs font-semibold text-ink-2 hover:text-ink">
            <span>Audit details · {r.phases.reduce((s, p) => s + p.checks.filter((c) => c.pass).length, 0)}/{r.phases.reduce((s, p) => s + p.checks.length, 0)} checks passed · recovery engine {r.target.recovery_engine ?? 'unknown'}</span>
            <span aria-hidden>{open ? '▾' : '▸'}</span>
          </button>
          {open && (
            <div className="grid gap-3 px-4 pb-4 md:grid-cols-2 2xl:grid-cols-4">
              {r.phases.map((p, i) => (
                <div key={p.id} className="rounded-md border border-line bg-raised p-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-semibold text-ink">{i + 1}. {p.title}</span>
                    <span className="num text-xs text-ink-2">{p.score}/{p.max}</span>
                  </div>
                  <ul className="mt-2 space-y-1.5">
                    {p.checks.map((c) => (
                      <li key={c.name} className="flex gap-2 text-xs">
                        <span className="mt-px inline-flex size-4 shrink-0 items-center justify-center rounded-sm text-[10px] font-bold text-white"
                          style={{ background: c.pass ? 'var(--color-good)' : 'var(--color-crit)' }} aria-label={c.pass ? 'pass' : 'fail'}>
                          {c.pass ? '✓' : '✗'}
                        </span>
                        <span className="min-w-0">
                          <span className="text-ink">{c.name}</span>{c.critical && <span className="text-ink-3"> · critical</span>}
                          <span className="num block truncate text-ink-3" title={c.detail}>{c.points}/{c.max} · {c.detail}</span>
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

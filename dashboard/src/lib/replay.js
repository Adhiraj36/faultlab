// replay.js - plays a capture recorded by `node bridge.mjs --record <file.jsonl>` back
// through the dashboard, so it runs with no QNX VM and no bridge (a static build is enough).
//
// Open the page as ?replay=<capture url>[&raw=<url to link as the raw capture>][&c=<connection id>].
// A capture is JSON lines: a header, then one record per line (t = ms since the bridge started,
// c = which dashboard connection):
//   {"capture":"faultlab","version":1,"started_ms":<epoch ms>,"source":"bridge.mjs --record"}
//   {"t":..,"c":..,"in":"<raw line from the agent>"}         replayed through handle()
//   {"t":..,"c":..,"bridge":"agent_up"|"agent_down"}         replayed through handle()
//   {"t":..,"c":..,"out":"<command from the dashboard>"}     not replayed: the "in" lines are its effect
//   {"t":..,"c":..,"ui":"suite_start",...opts}               starts the same suite code, re-scoring the replay
//   {"t":..,"c":..,"ui":"suite_result","result":{..}}        what the live suite scored, to compare with
// Records play in real time (1x, 2x or 4x); a suite always replays at 1x, like it ran.

const params = new URLSearchParams(window.location.search);

export const REPLAY = params.get('replay')
  ? { url: params.get('replay'), raw: params.get('raw') || params.get('replay'), conn: params.get('c') }
  : null;

export async function loadCapture(url, conn) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${res.status} ${res.statusText || 'HTTP error'}`);
  const text = await res.text();
  let header = null;
  let offset = 0;
  let last = 0;
  let sessions = 0;
  const records = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let r;
    try { r = JSON.parse(line); } catch { continue; }
    if (r.capture === 'faultlab') {            // --record appends: a file can hold several bridge sessions,
      header ??= r;                            // played one after the other, 1 s apart
      if (sessions++) offset = last + 1000;
      continue;
    }
    if (conn && r.c != null && String(r.c) !== conn) continue;
    r.t = (r.t ?? 0) + offset;
    last = Math.max(last, r.t);
    records.push(r);
  }
  if (!header) throw new Error('not a FaultLab capture (no {"capture":"faultlab"} header line)');
  records.sort((a, b) => a.t - b.t);           // stable: same-ms records keep their order
  return { header, records, total: last, sessions };
}

// The player. `handle` is useFaultLab's line handler, `reset` forgets everything shown so far,
// `publish` merges a patch into the hook's replay state. Takes over store.clock: while replaying,
// "now" is the capture's own time (started_ms + position), so ages, stale checks and suite phases
// follow the replay, pause included.
export function startReplay(src, { handle, reset, store, publish }) {
  let cap = null;
  let next = 0;                    // index of the next record to play
  let pos = 0;                     // replay position, ms since the capture started
  let playing = false;
  let speed = 1;
  let wall = 0;
  let stopped = false;

  const show = (extra) => publish({ pos, playing, speed, forced: store.suiteActive, ...extra });

  const play = (r) => {
    if ('in' in r) handle(r.in);
    else if ('bridge' in r) handle(JSON.stringify({ bridge: r.bridge }));
    else if (r.ui === 'suite_start') {
      const { t, c, ui, ...opts } = r;
      store.startSuite?.(opts);
    } else if (r.ui === 'suite_result') publish({ recorded: r.result });
  };

  const tick = () => {
    if (!cap) return;
    const now = performance.now();
    if (playing) pos = Math.min(cap.total, pos + (now - wall) * (store.suiteActive ? 1 : speed));
    wall = now;
    while (next < cap.records.length && cap.records[next].t <= pos) play(cap.records[next++]);
    if (playing && pos >= cap.total) { playing = false; show(); }
  };

  store.clock = () => (cap ? cap.header.started_ms + pos : Date.now());
  const timer = setInterval(tick, 20);
  const ui = setInterval(() => cap && show(), 200);

  loadCapture(src.url, src.conn).then(
    (c) => {
      if (stopped) return;
      cap = c;
      playing = true;
      wall = performance.now();
      show({ status: 'ready', total: c.total, startedMs: c.header.started_ms, source: c.header.source, sessions: c.sessions });
    },
    (err) => { if (!stopped) publish({ status: 'error', error: err.message ?? String(err) }); },
  );

  const controls = {
    toggle() {
      if (!cap) return;
      if (!playing && pos >= cap.total) { controls.restart(); return; }
      playing = !playing;
      wall = performance.now();
      show();
    },
    restart() {
      if (!cap) return;
      reset();
      next = 0;
      pos = 0;
      playing = true;
      wall = performance.now();
      show({ recorded: null });
    },
    setSpeed(s) { speed = s; show(); },
  };

  return {
    controls,
    stop() {
      stopped = true;
      clearInterval(timer);
      clearInterval(ui);
      store.clock = () => Date.now();
    },
  };
}

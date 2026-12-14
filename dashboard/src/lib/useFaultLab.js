// useFaultLab - the dashboard's single connection to the QNX backend.
//
// Opens a WebSocket to bridge.mjs (localhost:8080), which relays the fault
// agent's TCP stream. Incoming lines are one of:
//   telemetry  {"ts_ms":..,"seq":..,"rtt_us":..,"state":"OK",...}   (50 per second)
//   events     {"ts_ms":..,"event":"controller_restarted",...}
//   replies    {"ack":"INJECT_KILL","ok":true,...} / GET_PROCS process table
//   bridge     {"bridge":"agent_up" | "agent_down"}
// Frames arrive at 50 Hz; React re-renders at most 10x per second.
import { useCallback, useEffect, useRef, useState } from 'react';
import { missesOf } from './format.js';

const WS_URL = `ws://${window.location.hostname || 'localhost'}:8080`;
const KEEP_MS = 12_000;           // telemetry kept for the live chart
const WORKER_FAULTS = ['CPU_HOG', 'IPC_FLOOD', 'FREEZE'];

export function useFaultLab() {
  const wsRef = useRef(null);
  const store = useRef({
    frames: [],
    seen: new Set(),
    seenOrder: [],
    totals: { frames: 0, missed: 0, stalled: 0, recovering: 0 },
    recorder: null,              // set by the resilience suite while it records a phase
    procs: null,
    engine: null,
  }).current;
  const dirty = useRef(false);

  const [link, setLink] = useState({ bridge: false, agent: false });
  const [frames, setFrames] = useState([]);
  const [totals, setTotals] = useState(store.totals);
  const [events, setEvents] = useState([]);
  const [recoveries, setRecoveries] = useState([]);
  const [procs, setProcs] = useState(null);
  const [engine, setEngine] = useState(null);
  const [activeFault, setActiveFault] = useState(null);
  const [lastAck, setLastAck] = useState(null);

  const send = useCallback((cmd) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(cmd);
      return true;
    }
    return false;
  }, []);

  const resetTotals = useCallback(() => {
    store.totals = { frames: 0, missed: 0, stalled: 0, recovering: 0 };
    setTotals(store.totals);
  }, [store]);

  useEffect(() => {
    let ws;
    let retry;
    let alive = true;

    const firstTime = (line) => {             // GET_TELEMETRY may repeat streamed lines
      if (store.seen.has(line)) return false;
      store.seen.add(line);
      store.seenOrder.push(line);
      if (store.seenOrder.length > 5000) store.seen.delete(store.seenOrder.shift());
      return true;
    };

    const onFrame = (f) => {
      store.frames.push(f);
      const cutoff = f.ts_ms - KEEP_MS;
      while (store.frames.length && store.frames[0].ts_ms < cutoff) store.frames.shift();
      const t = store.totals;
      t.frames += 1;
      t.missed += missesOf(f);
      if (f.state === 'STALLED') t.stalled += 1;
      if (f.state === 'RECOVERING') t.recovering += 1;
      store.recorder?.frames.push(f);
      dirty.current = true;
    };

    const onEvent = (e) => {
      store.recorder?.events.push(e);
      setEvents((list) => [e, ...list].slice(0, 200));
      if (e.recovery_engine) {
        store.engine = e.recovery_engine;
        setEngine(e.recovery_engine);
      }
      if (e.event === 'controller_restarted') setRecoveries((r) => [...r, e].slice(-30));
      if (e.event === 'fault_injected' && WORKER_FAULTS.includes(e.fault))
        setActiveFault({ fault: e.fault, prio: e.prio, since: Date.now() });
      if (e.event === 'fault_cleared') setActiveFault(null);
    };

    const handle = (line) => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }      // "PONG"
      if ('bridge' in msg) {
        const up = msg.bridge === 'agent_up';
        setLink({ bridge: true, agent: up });
        if (up) { send('STREAM_ON'); send('GET_TELEMETRY'); send('GET_PROCS'); }
        return;
      }
      if ('seq' in msg) { if (firstTime(line)) onFrame(msg); return; }
      if ('event' in msg) { if (firstTime(line)) onEvent(msg); return; }
      if (msg.ack === 'GET_PROCS') {
        store.procs = { at: Date.now(), list: msg.procs };
        setProcs(store.procs);
        if (!store.engine && msg.procs.some((p) => p.name === 'ham')) setEngine('QNX_HAM');
      } else if ('ack' in msg && (msg.ack.startsWith('INJECT_') || msg.ack === 'RESET' || !msg.ok)) {
        setLastAck({ ...msg, at: Date.now() });       // replies to the chaos buttons
      }
    };

    const open = () => {
      ws = new WebSocket(WS_URL);
      wsRef.current = ws;
      ws.onopen = () => setLink({ bridge: true, agent: false });
      ws.onmessage = (m) => handle(m.data);
      ws.onclose = () => {
        setLink({ bridge: false, agent: false });
        if (alive) retry = setTimeout(open, 1000);
      };
    };
    open();

    const render = setInterval(() => {
      if (!dirty.current) return;
      dirty.current = false;
      setFrames(store.frames.slice());
      setTotals({ ...store.totals });
    }, 100);
    const poll = setInterval(() => send('GET_PROCS'), 1500);
    const expire = setInterval(() => {      // a fault never lasts longer than 3 s
      setActiveFault((a) => (a && Date.now() - a.since > 4000 ? null : a));
    }, 500);

    return () => {
      alive = false;
      clearTimeout(retry);
      clearInterval(render);
      clearInterval(poll);
      clearInterval(expire);
      ws.onclose = null;
      ws.close();
    };
  }, [send, store]);

  return { link, frames, totals, events, recoveries, procs, engine, activeFault, lastAck, send, store, resetTotals };
}

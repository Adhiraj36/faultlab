// bridge.mjs - connects the browser dashboard to the QNX fault agent.
//
// Browsers can't open raw TCP sockets, only WebSockets. So this small Node
// program listens for WebSockets on localhost:8080 and, for each browser tab,
// opens a TCP connection to the fault agent on localhost:9090 (which QEMU
// forwards into the QNX VM). Every line the agent sends becomes one WebSocket
// message; every WebSocket message becomes one command line for the agent.
//
// It also tells the page whether the agent is reachable, with
// {"bridge":"agent_up"} / {"bridge":"agent_down"}, and keeps retrying every
// second while the VM or the backend is down.
//
// Messages from the page that start with '#' are markers for a capture
// ("#SUITE {opts}", "#RESULT {result}" from the resilience suite): never sent to QNX.
//
// `node bridge.mjs --record <file.jsonl>` also appends everything to a capture
// that the dashboard replays with ?replay=<url> (no VM needed). A header line,
// then one JSON line per record (t = ms since the bridge started, c = which tab):
//   {"capture":"faultlab","version":1,"started_ms":<epoch ms>,"source":"bridge.mjs --record"}
//   {"t":..,"c":..,"in":"<raw line from the agent>"}
//   {"t":..,"c":..,"out":"<command from the dashboard>"}
//   {"t":..,"c":..,"bridge":"agent_up"|"agent_down"}
//   {"t":..,"c":..,"ui":"suite_start",...opts}  /  {"t":..,"c":..,"ui":"suite_result","result":{..}}
// Ports: BRIDGE_WS_PORT (default 8080) and BRIDGE_AGENT_PORT (default 9090).
import fs from 'node:fs';
import net from 'node:net';
import { WebSocketServer } from 'ws';

const WS_PORT = Number(process.env.BRIDGE_WS_PORT || 8080);
const AGENT = { host: '127.0.0.1', port: Number(process.env.BRIDGE_AGENT_PORT || 9090) };

const at = process.argv.indexOf('--record');
const file = at > 0 ? process.argv[at + 1] : null;
if (at > 0 && !file) {
  console.error('usage: node bridge.mjs [--record <file.jsonl>]');
  process.exit(2);
}
const t0 = Date.now();
const capture = file ? fs.createWriteStream(file, { flags: 'a' }) : null;
capture?.write(`${JSON.stringify({ capture: 'faultlab', version: 1, started_ms: t0, source: 'bridge.mjs --record' })}\n`);
const record = (c, r) => capture?.write(`${JSON.stringify({ t: Date.now() - t0, c, ...r })}\n`);
if (capture) {
  const close = () => capture.end(() => process.exit(0));   // flush the capture on Ctrl-C / kill
  process.on('SIGINT', close);
  process.on('SIGTERM', close);
}

// "#SUITE {json}" -> {"ui":"suite_start",...json}; "#RESULT {json}" -> {"ui":"suite_result","result":json}.
const MARKERS = { SUITE: 'suite_start', RESULT: 'suite_result' };
function marker(line) {
  const sp = line.indexOf(' ');
  const word = (sp < 0 ? line.slice(1) : line.slice(1, sp)).toUpperCase();
  const text = sp < 0 ? '' : line.slice(sp + 1);
  let data;
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  const ui = MARKERS[word] ?? word.toLowerCase();
  return word === 'RESULT' ? { ui, result: data } : { ui, ...data };
}

const wss = new WebSocketServer({ host: '127.0.0.1', port: WS_PORT });
console.log(`bridge: ws://localhost:${WS_PORT}  <->  tcp://${AGENT.host}:${AGENT.port} (QNX fault agent)`);
if (capture) console.log(`bridge: recording to ${file}`);
let tabs = 0;

wss.on('connection', (ws) => {
  const id = ++tabs;
  let tcp = null;
  let pending = '';
  let closed = false;
  let retry = null;
  let lastStatus = null;

  const status = (s) => {
    if (s === lastStatus || ws.readyState !== ws.OPEN) return;
    lastStatus = s;
    ws.send(JSON.stringify({ bridge: s }));
    record(id, { bridge: s });
    console.log(`bridge: agent ${s === 'agent_up' ? 'connected' : 'unreachable, retrying'}`);
  };

  const connect = () => {
    if (closed) return;
    tcp = net.createConnection(AGENT);
    tcp.setNoDelay(true);
    tcp.on('connect', () => status('agent_up'));
    tcp.on('data', (chunk) => {
      pending += chunk.toString('utf8');
      let nl;
      while ((nl = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, nl).trim();
        pending = pending.slice(nl + 1);
        if (line && ws.readyState === ws.OPEN) {
          ws.send(line);
          record(id, { in: line });
        }
      }
    });
    tcp.on('error', () => {});                 // 'close' follows and handles the retry
    tcp.on('close', () => {
      pending = '';
      status('agent_down');
      if (!closed) retry = setTimeout(connect, 1000);
    });
  };

  ws.on('message', (msg) => {
    const cmd = msg.toString().trim();
    if (cmd.startsWith('#')) record(id, marker(cmd));          // capture marker: not for the agent
    else if (cmd && tcp && tcp.readyState === 'open') {
      tcp.write(cmd + '\n');
      record(id, { out: cmd });
    }
  });
  ws.on('close', () => {
    closed = true;
    clearTimeout(retry);
    tcp?.destroy();
  });

  console.log('bridge: dashboard connected');
  connect();
});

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
import net from 'node:net';
import { WebSocketServer } from 'ws';

const WS_PORT = 8080;
const AGENT = { host: '127.0.0.1', port: 9090 };

const wss = new WebSocketServer({ host: '127.0.0.1', port: WS_PORT });
console.log(`bridge: ws://localhost:${WS_PORT}  <->  tcp://${AGENT.host}:${AGENT.port} (QNX fault agent)`);

wss.on('connection', (ws) => {
  let tcp = null;
  let pending = '';
  let closed = false;
  let retry = null;
  let lastStatus = null;

  const status = (s) => {
    if (s === lastStatus || ws.readyState !== ws.OPEN) return;
    lastStatus = s;
    ws.send(JSON.stringify({ bridge: s }));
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
        if (line && ws.readyState === ws.OPEN) ws.send(line);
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
    if (cmd && tcp && tcp.readyState === 'open') tcp.write(cmd + '\n');
  });
  ws.on('close', () => {
    closed = true;
    clearTimeout(retry);
    tcp?.destroy();
  });

  console.log('bridge: dashboard connected');
  connect();
});

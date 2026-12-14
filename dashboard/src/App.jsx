import { useState } from 'react';
import Header from './components/Header.jsx';
import SuiteBar from './components/SuiteBar.jsx';
import StatTiles from './components/StatTiles.jsx';
import BlockingGraph from './components/BlockingGraph.jsx';
import ResilienceMatrix from './components/ResilienceMatrix.jsx';
import ReplayBar from './components/ReplayBar.jsx';
import LatencyChart from './components/LatencyChart.jsx';
import ProcessTable from './components/ProcessTable.jsx';
import ChaosPanel from './components/ChaosPanel.jsx';
import RecoveryChart from './components/RecoveryChart.jsx';
import EventLog from './components/EventLog.jsx';
import { useFaultLab } from './lib/useFaultLab.js';
import { useSuite } from './lib/suite.js';

function OfflineBanner({ link }) {
  return (
    <div className="rounded-lg border border-line bg-raised px-4 py-3 text-sm text-ink-2">
      <span className="mr-2 inline-block rounded-sm bg-warn px-1.5 text-xs font-bold text-[#0b0b0b]">!</span>
      {link.bridge ? (
        <>The bridge is up but the QNX fault agent isn’t answering on port 9090. Start the VM and backend:{' '}
          <code className="num text-ink">./run_qnx.sh --bg && ./backend.sh start</code></>
      ) : (
        <>The bridge (ws:8080) isn’t running. In <code className="num text-ink">dashboard/</code> run{' '}
          <code className="num text-ink">npm start</code></>
      )}
      <span className="text-ink-3"> · retrying every second</span>
    </div>
  );
}

export default function App() {
  const fl = useFaultLab();
  const [floodPrio, setFloodPrio] = useState(8);
  const { suite, runSuite, abortSuite } = useSuite(fl, floodPrio);
  const suiteRunning = suite.status === 'running';
  const replay = fl.replay;

  return (
    <div className="page-bg min-h-full">
      <Header link={fl.link} engine={fl.engine} replay={replay} />
      <main className="mx-auto max-w-[1680px] space-y-4 p-4 lg:p-6">
        {replay ? <ReplayBar replay={replay} ctl={fl.replayCtl} /> : !fl.link.agent && <OfflineBanner link={fl.link} />}
        <SuiteBar suite={suite} runSuite={runSuite} abortSuite={abortSuite} link={fl.link} floodPrio={floodPrio}
          clock={fl.clock} replay={replay} />
        <StatTiles frames={fl.frames} totals={fl.totals} recoveries={fl.recoveries} link={fl.link} />
        <BlockingGraph graph={fl.graph} latestTs={fl.frames[fl.frames.length - 1]?.ts_ms} clock={fl.clock} />
        <ResilienceMatrix events={fl.events} frames={fl.frames} />
        <div className="grid gap-4 xl:grid-cols-12">
          <div className="min-w-0 space-y-4 xl:col-span-8">
            <LatencyChart frames={fl.frames} events={fl.events} />
            <ProcessTable procs={fl.procs} clock={fl.clock} samplerPrio={fl.graph?.sampler?.prio} />
          </div>
          <div className="min-w-0 space-y-4 xl:col-span-4">
            <ChaosPanel send={fl.send} link={fl.link} activeFault={fl.activeFault} lastAck={fl.lastAck}
              floodPrio={floodPrio} setFloodPrio={setFloodPrio} suiteRunning={suiteRunning} replay={!!replay} />
            <RecoveryChart recoveries={fl.recoveries} />
            <EventLog events={fl.events} />
          </div>
        </div>
        <footer className="pb-2 text-center text-xs text-ink-3">
          FaultLab · QNX 8.0 native IPC chaos testing · {replay
            ? 'replaying a capture of the agent’s TCP stream, recorded by bridge.mjs --record'
            : 'telemetry streamed from QNX over TCP :9090 via the ws:8080 bridge'}
        </footer>
      </main>
    </div>
  );
}

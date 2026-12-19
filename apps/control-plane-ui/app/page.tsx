'use client';
import { CdcPanel } from '@/components/CdcPanel';
import { DiffInspector } from '@/components/DiffInspector';
import { EventLog } from '@/components/EventLog';
import { LoadSimulator } from '@/components/LoadSimulator';
import { MigrationControl } from '@/components/MigrationControl';
import { ParityPanel } from '@/components/ParityPanel';
import { usePoll } from '@/lib/hooks';
import type { CdcStatus, DiffEntry, LoadStatus, ParityHistory, ParityReport, RouterConfig, RouterEvent, RouterStats } from '@/lib/types';

export default function Dashboard() {
  const config = usePoll<RouterConfig>('/api/router/config', 1500);
  const stats = usePoll<RouterStats>('/api/router/stats', 2000);
  const diffs = usePoll<{ diffs: DiffEntry[] }>('/api/router/diffs?limit=100', 2000);
  const events = usePoll<{ events: RouterEvent[] }>('/api/router/events?limit=30', 3000);
  const parity = usePoll<ParityReport>('/api/worker/parity', 2000);
  const history = usePoll<ParityHistory>('/api/worker/parity/history', 5000);
  const cdc = usePoll<CdcStatus>('/api/worker/cdc', 3000);
  const load = usePoll<LoadStatus>('/api/worker/load/status', 1000);

  const routerDown = config.error && !config.data;
  const tripped = config.data?.breaker.tripped;
  const status = routerDown ? { dot: 'bg-rose-400', text: 'router unreachable' } : tripped ? { dot: 'bg-amber-400', text: 'rolled back to legacy' } : { dot: 'bg-emerald-400', text: 'all systems nominal' };

  return (
    <main className="mx-auto max-w-[1400px] px-4 py-6 sm:px-6">
      <header className="mb-6 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-white">StrataBridge <span className="font-normal text-slate-500">Control Plane</span></h1>
          <p className="text-sm text-slate-500">Zero-downtime core banking migration: cutover, parity, shadow diffs</p>
        </div>
        <div className="flex items-center gap-2 rounded-full border border-slate-800 bg-slate-900 px-3 py-1.5 text-sm text-slate-300">
          <span className={`h-2 w-2 rounded-full ${status.dot}`} /> {status.text}
        </div>
      </header>

      <div className="grid gap-5 xl:grid-cols-2">
        <MigrationControl config={config.data} onChanged={() => { config.refresh(); events.refresh(); stats.refresh(); }} />
        <ParityPanel report={parity.data} history={history.data} error={parity.error} />
        <LoadSimulator load={load.data} stats={stats.data} error={load.error} />
        <CdcPanel cdc={cdc.data} error={cdc.error} />
        <div className="xl:col-span-2">
          <DiffInspector diffs={diffs.data?.diffs ?? []} stats={stats.data} onChanged={() => { diffs.refresh(); stats.refresh(); }} />
        </div>
        <div className="xl:col-span-2"><EventLog events={events.data?.events ?? []} /></div>
      </div>
    </main>
  );
}

'use client';
import { n } from '@/lib/format';
import type { CdcStatus } from '@/lib/types';
import { Badge, Card, Empty, Stat } from './ui';

export function CdcPanel({ cdc, error }: { cdc: CdcStatus | null; error: string | null }) {
  if (!cdc) return <Card title="CDC pipeline"><Empty>{error ? `Unavailable: ${error}` : 'Probing pipeline…'}</Empty></Card>;
  const conn = 'error' in cdc.connector ? null : cdc.connector;
  const healthy = conn?.state === 'RUNNING' && conn.taskState === 'RUNNING';
  const lagTone = cdc.totalLag > 100 ? 'bad' : cdc.totalLag > 10 ? 'warn' : 'ok';
  const row = (t: { topic: string; lag: number }, dir: string) => (
    <tr key={t.topic}>
      <td className="py-1.5 font-mono text-xs text-slate-300">{t.topic}</td>
      <td className="py-1.5 text-xs text-slate-500">{dir}</td>
      <td className={`num py-1.5 text-right ${t.lag > 100 ? 'text-rose-300' : t.lag > 10 ? 'text-amber-300' : 'text-emerald-300'}`}>{n(t.lag)}</td>
    </tr>
  );
  return (
    <Card title="CDC pipeline" aside={<Badge tone={healthy ? 'ok' : 'bad'}>{conn ? `Debezium ${conn.state}` : 'Debezium unreachable'}</Badge>}>
      <div className="grid grid-cols-3 gap-3">
        <Stat label="Consumer lag" value={n(cdc.totalLag)} tone={lagTone} sub="messages behind" />
        <Stat label="Dead letters" value={cdc.dlqDepth === null ? '—' : n(cdc.dlqDepth)} tone={cdc.dlqDepth ? 'warn' : 'ok'} sub="legacy.dlq" />
        <Stat label="Connector task" value={conn?.taskState ?? '—'} tone={healthy ? 'ok' : 'bad'} />
      </div>
      <table className="mt-4 w-full text-left">
        <thead className="text-[11px] uppercase text-slate-500"><tr><th className="pb-1 font-medium">Topic</th><th className="pb-1 font-medium">Path</th><th className="pb-1 text-right font-medium">Lag</th></tr></thead>
        <tbody className="divide-y divide-slate-800">
          {cdc.forwardLag.map((t) => row(t, 'legacy → modern'))}
          {cdc.reverseLag.map((t) => row(t, 'modern → legacy'))}
        </tbody>
      </table>
      {cdc.error && <div className="mt-3 text-xs text-amber-300">Kafka probe: {cdc.error}</div>}
    </Card>
  );
}

'use client';
import { useState } from 'react';
import { send } from '@/lib/hooks';
import { n } from '@/lib/format';
import type { LoadStatus, RouterStats } from '@/lib/types';
import { StackedBars } from './charts';
import { Badge, Button, Card, Stat } from './ui';

const MIXES = {
  balanced: { label: 'Balanced', mix: { transfer: 60, read: 30, deposit: 5, withdrawal: 5 } },
  writes: { label: 'Write-heavy', mix: { transfer: 80, read: 5, deposit: 8, withdrawal: 7 } },
  reads: { label: 'Read-heavy', mix: { transfer: 10, read: 85, deposit: 3, withdrawal: 2 } },
} as const;

export function LoadSimulator({ load, stats, error }: { load: LoadStatus | null; stats: RouterStats | null; error: string | null }) {
  const [rate, setRate] = useState(10);
  const [mixKey, setMixKey] = useState<keyof typeof MIXES>('balanced');
  const [duration, setDuration] = useState<number | null>(120);
  const [msg, setMsg] = useState<string | null>(null);

  const running = load?.running ?? false;
  const shownRate = running && load?.config ? load.config.ratePerSec : rate; // show what is actually running
  const t = load?.totals;
  const routed = load?.routedTo ?? {};
  const rTotal = (routed.legacy ?? 0) + (routed.modern ?? 0);
  const modernShare = rTotal ? ((routed.modern ?? 0) / rTotal) * 100 : 0;

  const start = async () => {
    setMsg(null);
    const r = await send<{ detail?: string }>('POST', '/api/worker/load/start', { ratePerSec: rate, durationSec: duration, mix: MIXES[mixKey].mix });
    if (!r.ok) setMsg(r.data.detail ?? 'Could not start');
  };

  return (
    <Card title="Load simulator" aside={<Badge tone={running ? 'ok' : 'mute'}>{running ? `running · ${load?.elapsedSec}s` : 'idle'}</Badge>}>
      <div className="grid gap-4 sm:grid-cols-[1fr_auto]">
        <div className="space-y-3">
          <div>
            <div className="mb-1 flex justify-between text-sm"><span className="text-slate-400">Request rate</span><span className="num font-semibold text-slate-100">{shownRate} req/s</span></div>
            <input type="range" min={1} max={100} value={shownRate} onChange={(e) => setRate(Number(e.target.value))} disabled={running} aria-label="Request rate" />
          </div>
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <select value={mixKey} onChange={(e) => setMixKey(e.target.value as keyof typeof MIXES)} disabled={running} className="rounded-md border border-slate-700 bg-slate-800 px-2 py-1.5">
              {Object.entries(MIXES).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
            </select>
            <select value={duration ?? 0} onChange={(e) => setDuration(Number(e.target.value) || null)} disabled={running} className="rounded-md border border-slate-700 bg-slate-800 px-2 py-1.5">
              <option value={30}>30 s</option><option value={120}>2 min</option><option value={600}>10 min</option><option value={0}>until stopped</option>
            </select>
          </div>
        </div>
        <div className="flex items-end">
          {running
            ? <Button variant="danger" onClick={() => send('POST', '/api/worker/load/stop')}>Stop traffic</Button>
            : <Button variant="primary" onClick={start} disabled={!!error && !load}>Run traffic generator</Button>}
        </div>
      </div>
      {msg && <div className="mt-2 text-sm text-rose-300">{msg}</div>}
      <p className="mt-2 text-xs text-slate-500">Transfers &amp; reads go through the router. Deposits &amp; withdrawals hit the legacy core directly, like branch/ATM channels that bypass the edge.</p>

      {!load || !t ? null : (
        <>
          <div className="mt-4"><StackedBars bars={load.series} /><div className="flex justify-between text-[11px] text-slate-600"><span>60s ago</span><span><span className="text-emerald-400">■</span> ok <span className="text-amber-400">■</span> rejected <span className="text-rose-400">■</span> failed</span><span>now</span></div></div>
          <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-5">
            <Stat label="Sent" value={n(t.sent)} />
            <Stat label="Succeeded" value={n(t.ok)} tone="ok" />
            <Stat label="Rejected" value={n(t.rejected)} tone={t.rejected ? 'warn' : undefined} sub="business rules" />
            <Stat label="Failed" value={n(t.failed)} tone={t.failed ? 'bad' : t.sent ? 'ok' : undefined} sub="infra errors" />
            <Stat label="Latency p50 / p99" value={`${load.latencyLast30s.p50Ms} / ${load.latencyLast30s.p99Ms}`} sub="ms, last 30s" />
          </div>
          <div className="mt-4">
            <div className="mb-1 flex justify-between text-xs text-slate-500">
              <span>Served by (edge calls)</span>
              <span><span className="text-slate-300">legacy {n(routed.legacy ?? 0)}</span> · <span className="text-emerald-300">modern {n(routed.modern ?? 0)}</span>{load.fallbacks > 0 && <span className="text-amber-300"> · {load.fallbacks} fell back</span>}</span>
            </div>
            <div className="h-2 overflow-hidden rounded-full bg-slate-700"><div className="h-full bg-emerald-400 transition-all" style={{ width: `${modernShare}%` }} /></div>
          </div>
          {t.sent > 0 && (
            <div className={`mt-4 rounded-lg border px-3 py-2 text-sm ${t.failed ? 'border-rose-500/40 bg-rose-500/10 text-rose-200' : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200'}`}>
              {t.failed ? `${t.failed} transaction${t.failed > 1 ? 's' : ''} failed: ${load.recentFailures[0]?.detail ?? ''}` : `Zero failed transactions across ${n(t.sent)} requests`}
              {stats && stats.router.fallbacks > 0 && !t.failed && <span className="text-emerald-300/70"> · {stats.router.fallbacks} read{stats.router.fallbacks > 1 ? 's' : ''} transparently fell back to legacy</span>}
            </div>
          )}
        </>
      )}
    </Card>
  );
}

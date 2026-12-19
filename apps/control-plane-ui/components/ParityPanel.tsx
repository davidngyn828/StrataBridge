'use client';
import { useState } from 'react';
import { send } from '@/lib/hooks';
import { ago, dur, usd } from '@/lib/format';
import type { ParityHistory, ParityReport } from '@/lib/types';
import { Sparkline } from './charts';
import { Badge, Button, Card, Empty, Stat } from './ui';

export function ParityPanel({ report, history, error }: { report: ParityReport | null; history: ParityHistory | null; error: string | null }) {
  const [running, setRunning] = useState(false);

  const score = report?.parityScore ?? null;
  const tone = score === null ? 'mute' : report!.confirmedDrift > 0 ? 'bad' : report!.pending > 0 ? 'warn' : 'ok';
  const color = { ok: 'text-emerald-300', warn: 'text-amber-300', bad: 'text-rose-300', mute: 'text-slate-500' }[tone];

  return (
    <Card
      title="Data parity"
      aside={<Button disabled={running} onClick={async () => { setRunning(true); await send('POST', '/api/worker/parity/run'); setRunning(false); }}>{running ? 'Checking…' : 'Run now'}</Button>}
    >
      {!report ? (
        <Empty>{error ? `Reconciler unavailable: ${error}` : 'Waiting for the first parity run…'}</Empty>
      ) : (
        <>
          <div className="flex items-end justify-between gap-4">
            <div>
              <div className={`num text-5xl font-semibold tracking-tight ${color}`}>{score!.toFixed(2)}%</div>
              <div className="mt-1 text-sm text-slate-400">
                {report.matched}/{report.accountsChecked} accounts match to the cent · checked {ago(report.at)}
              </div>
            </div>
            <div className="w-40 shrink-0">
              <Sparkline values={(history?.points ?? []).map((p) => p.parityScore)} min={Math.min(95, ...(history?.points ?? []).map((p) => p.parityScore))} max={100} />
              <div className="text-right text-[11px] text-slate-600">last {history?.points.length ?? 0} checks</div>
            </div>
          </div>

          {report.pipelineLag > 0 && report.mismatched > 0 && (
            <div className="mt-3 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-sm text-amber-200">
              {report.pipelineLag.toLocaleString()} messages still in the sync pipeline. Differences are expected until it drains, so none are flagged as drift yet.
            </div>
          )}

          <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
            <Stat label="Pending" value={report.pending} tone={report.pending ? 'warn' : undefined} sub="likely in flight" />
            <Stat label="Confirmed drift" value={report.confirmedDrift} tone={report.confirmedDrift ? 'bad' : 'ok'} sub="pipeline idle, >15s" />
            <Stat label="Net delta" value={usd(report.totals.deltaCents, true)} tone={report.totals.deltaCents ? 'bad' : 'ok'} sub="modern − legacy" />
            <Stat label="Ledger integrity" value={report.ledgerIntegrityViolations.length ? `${report.ledgerIntegrityViolations.length} broken` : 'OK'} tone={report.ledgerIntegrityViolations.length ? 'bad' : 'ok'} sub="balance = Σ entries" />
          </div>

          <div className="mt-4 grid grid-cols-2 gap-3 rounded-lg bg-slate-800/40 p-3 text-sm">
            <div><div className="text-[11px] uppercase text-slate-500">Legacy total</div><div className="num">{usd(report.totals.legacyCents)}</div></div>
            <div><div className="text-[11px] uppercase text-slate-500">Modern total</div><div className="num">{usd(report.totals.modernCents)}</div></div>
          </div>

          <div className="mt-4">
            <div className="mb-2 text-[11px] uppercase tracking-wide text-slate-500">
              Drift register {report.resolvedDuringSettle > 0 && <span className="normal-case text-slate-600">· {report.resolvedDuringSettle} resolved on re-check</span>}
            </div>
            {report.mismatches.length === 0 ? (
              <div className="rounded-lg border border-emerald-500/20 bg-emerald-500/5 py-3 text-center text-sm text-emerald-300">No penny-level drift detected</div>
            ) : (
              <table className="w-full text-left text-sm">
                <thead className="text-[11px] uppercase text-slate-500">
                  <tr><th className="pb-1 font-medium">Account</th><th className="pb-1 text-right font-medium">Legacy</th><th className="pb-1 text-right font-medium">Modern</th><th className="pb-1 text-right font-medium">Δ</th><th className="pb-1 pl-3 font-medium">State</th></tr>
                </thead>
                <tbody className="divide-y divide-slate-800">
                  {report.mismatches.map((m) => (
                    <tr key={m.accountId}>
                      <td className="py-1.5 font-mono text-xs">{m.accountId}</td>
                      <td className="num py-1.5 text-right">{m.kind === 'overdraft' ? `OD ${usd(m.legacyCents)}` : usd(m.legacyCents)}</td>
                      <td className="num py-1.5 text-right">{m.kind === 'overdraft' ? `OD ${usd(m.modernCents)}` : usd(m.modernCents)}</td>
                      <td className="num py-1.5 text-right text-rose-300">{m.deltaCents === null ? m.kind.replace(/-/g, ' ') : usd(m.deltaCents, true)}</td>
                      <td className="py-1.5 pl-3"><Badge tone={m.state === 'drift' ? 'bad' : 'warn'}>{m.state} · {dur(m.ageMs)}</Badge></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </>
      )}
    </Card>
  );
}

'use client';
import { useMemo, useState } from 'react';
import { send } from '@/lib/hooks';
import { ago, n } from '@/lib/format';
import type { DiffEntry, RouterStats } from '@/lib/types';
import { Badge, Button, Card, Empty, Stat } from './ui';

const show = (v: unknown) => (v === undefined ? '—' : typeof v === 'object' ? JSON.stringify(v) : String(v));
const HIDE = new Set(['transferId', 'createdAt', 'currency']);

export function DiffInspector({ diffs, stats, onChanged }: { diffs: DiffEntry[]; stats: RouterStats | null; onChanged: () => void }) {
  const [only, setOnly] = useState(false);
  const [selId, setSelId] = useState<string | null>(null);

  const list = useMemo(() => (only ? diffs.filter((d) => !d.match) : diffs), [diffs, only]);
  const sel = list.find((d) => d.id === selId) ?? list[0] ?? null;
  const c = stats?.shadow ?? {};
  const total = c.total ?? 0;

  return (
    <Card
      title="Shadow diff inspector"
      aside={
        <div className="flex items-center gap-2">
          <label className="flex cursor-pointer items-center gap-1.5 text-xs text-slate-400">
            <input type="checkbox" checked={only} onChange={(e) => setOnly(e.target.checked)} className="accent-emerald-400" /> mismatches only
          </label>
          <Button onClick={async () => { await send('DELETE', '/api/router/diffs'); setSelId(null); onChanged(); }}>Clear</Button>
        </div>
      }
    >
      <div className="mb-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Stat label="Compared" value={n(total)} />
        <Stat label="Behavioural match" value={total ? `${(((c.match ?? 0) / total) * 100).toFixed(1)}%` : '—'} tone={(c.mismatch ?? 0) > 0 ? 'bad' : total ? 'ok' : undefined} />
        <Stat label="Mismatches" value={n(c.mismatch ?? 0)} tone={(c.mismatch ?? 0) > 0 ? 'bad' : undefined} />
        <Stat label="Balance skew (info)" value={n(c.balanceDrift ?? 0)} tone={(c.balanceDrift ?? 0) > 0 ? 'warn' : undefined} sub="usually CDC lag" />
      </div>

      {list.length === 0 ? (
        <Empty>{diffs.length === 0 ? 'No shadow comparisons yet. Switch to Shadow mode and run traffic.' : 'No mismatches. The two systems agree.'}</Empty>
      ) : (
        <div className="grid gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
          <ul className="max-h-80 space-y-1 overflow-y-auto pr-1">
            {list.map((d) => (
              <li key={d.id}>
                <button onClick={() => setSelId(d.id)} className={`flex w-full items-center justify-between gap-2 rounded-md border px-3 py-2 text-left text-sm ${sel?.id === d.id ? 'border-slate-600 bg-slate-800' : 'border-transparent hover:bg-slate-800/60'}`}>
                  <span className="min-w-0">
                    <span className="block truncate font-mono text-xs text-slate-300">{d.subject}</span>
                    <span className="text-[11px] text-slate-500">{d.capability} · {ago(d.at)}</span>
                  </span>
                  {d.match ? (d.balanceDrift ? <Badge tone="warn">skew</Badge> : <Badge tone="ok">match</Badge>) : <Badge tone="bad">mismatch</Badge>}
                </button>
              </li>
            ))}
          </ul>

          {sel && (
            <div className="min-w-0 rounded-lg border border-slate-800">
              <div className="grid grid-cols-[1fr_1fr_1fr] border-b border-slate-800 bg-slate-800/40 px-3 py-2 text-[11px] uppercase tracking-wide text-slate-500">
                <span>Field</span>
                <span>Legacy <span className="normal-case text-slate-600">· {sel.legacy.status} · {sel.legacy.latencyMs}ms</span></span>
                <span>Modern <span className="normal-case text-slate-600">· {sel.modern.status} · {sel.modern.latencyMs}ms</span></span>
              </div>
              <FieldRows entry={sel} />
            </div>
          )}
        </div>
      )}
    </Card>
  );
}

function FieldRows({ entry }: { entry: DiffEntry }) {
  const l = (entry.legacy.body ?? {}) as Record<string, unknown>;
  const m = (entry.modern.body ?? {}) as Record<string, unknown>;
  const keys = [...new Set([...Object.keys(l), ...Object.keys(m)])].filter((k) => !HIDE.has(k));
  const sev = new Map(entry.diffs.map((d) => [d.path, d.severity]));
  const synthetic = entry.diffs.filter((d) => d.path.startsWith('$'));
  return (
    <div className="divide-y divide-slate-800/70 font-mono text-xs">
      {synthetic.map((d) => (
        <div key={d.path} className="grid grid-cols-[1fr_1fr_1fr] gap-2 bg-rose-500/10 px-3 py-1.5 text-rose-200">
          <span>{d.path}</span><span className="break-all">{show(d.legacy)}</span><span className="break-all">{show(d.modern)}</span>
        </div>
      ))}
      {keys.map((k) => {
        const s = sev.get(k);
        const bg = s === 'mismatch' ? 'bg-rose-500/10 text-rose-200' : s === 'info' ? 'bg-amber-500/10 text-amber-200' : 'text-slate-300';
        return (
          <div key={k} className={`grid grid-cols-[1fr_1fr_1fr] gap-2 px-3 py-1.5 ${bg}`}>
            <span className="text-slate-400">{k}</span><span className="break-all">{show(l[k])}</span><span className="break-all">{show(m[k])}</span>
          </div>
        );
      })}
      {keys.length === 0 && synthetic.length === 0 && <div className="px-3 py-3 text-slate-500">No comparable fields.</div>}
    </div>
  );
}

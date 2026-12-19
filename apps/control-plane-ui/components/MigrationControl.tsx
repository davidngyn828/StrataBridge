'use client';
import { useEffect, useRef, useState } from 'react';
import { send } from '@/lib/hooks';
import { ago } from '@/lib/format';
import { MODES, type Capability, type Mode, type RouterConfig } from '@/lib/types';
import { Badge, Button, Card, Stat } from './ui';

const STEPS: Record<Mode, { label: string; blurb: string }> = {
  LEGACY_ONLY: { label: 'Legacy only', blurb: '100% to the legacy core' },
  SHADOW_MODE: { label: 'Shadow', blurb: 'Legacy answers; modern mirrors & is diffed' },
  CANARY_SPLIT: { label: 'Canary', blurb: 'Per-account % of live traffic to modern' },
  MODERN_ONLY: { label: 'Modern only', blurb: 'Legacy bypassed' },
};

type Target = 'all' | Capability;

export function MigrationControl({ config, onChanged }: { config: RouterConfig | null; onChanged: () => void }) {
  const [target, setTarget] = useState<Target>('all');
  const [mode, setMode] = useState<Mode>('LEGACY_ONLY');
  const [percent, setPercent] = useState(10);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const seeded = useRef(false);

  // Seed the staged selection from live config exactly once; after that the operator's staging is theirs.
  useEffect(() => {
    if (config && !seeded.current) {
      seeded.current = true;
      setMode(config.capabilities.transfers.mode);
      setPercent(config.capabilities.transfers.canaryPercent || 10);
    }
  }, [config]);

  if (!config) return <Card title="Traffic cutover"><div className="text-sm text-slate-500">Connecting to router…</div></Card>;
  const { capabilities, breaker } = config;

  const apply = async () => {
    if (mode === 'MODERN_ONLY' && !window.confirm('Send 100% of traffic to the modern ledger and bypass the legacy core?')) return;
    setBusy(true);
    setMsg(null);
    const url = target === 'all' ? '/api/router/config' : `/api/router/config/${target}`;
    const r = await send<{ detail?: string }>('PUT', url, { mode, canaryPercent: mode === 'CANARY_SPLIT' ? percent : 0, reason: 'control-plane' });
    setBusy(false);
    setMsg(r.ok ? `Applied ${STEPS[mode].label}${mode === 'CANARY_SPLIT' ? ` ${percent}%` : ''} to ${target === 'all' ? 'all capabilities' : target}` : (r.data.detail ?? 'Failed'));
    onChanged();
  };

  return (
    <Card
      title="Traffic cutover"
      aside={breaker.tripped ? <Badge tone="bad">breaker tripped</Badge> : <Badge tone="ok">breaker armed</Badge>}
    >
      {breaker.tripped && (
        <div className="mb-4 flex items-start justify-between gap-4 rounded-lg border border-rose-500/40 bg-rose-500/10 p-3 text-sm text-rose-200">
          <div>
            <div className="font-semibold">Auto-rollback: traffic snapped back to LEGACY_ONLY</div>
            <div className="mt-0.5 text-rose-300/80">{breaker.tripReason} · {breaker.trippedAt && ago(breaker.trippedAt)}</div>
          </div>
          <Button onClick={async () => { await send('POST', '/api/router/breaker/reset'); onChanged(); }}>Clear</Button>
        </div>
      )}

      <div className="mb-4 flex flex-wrap items-center gap-2 text-sm">
        <span className="text-slate-500">Apply to</span>
        {(['all', 'accounts', 'transfers'] as Target[]).map((t) => (
          <button key={t} onClick={() => setTarget(t)} className={`rounded-md px-2.5 py-1 ${target === t ? 'bg-slate-700 text-white' : 'text-slate-400 hover:text-slate-200'}`}>
            {t === 'all' ? 'both' : t}
          </button>
        ))}
      </div>

      <ol className="grid gap-2 sm:grid-cols-4">
        {MODES.map((m, i) => {
          const active = mode === m;
          return (
            <li key={m}>
              <button
                onClick={() => setMode(m)}
                className={`h-full w-full rounded-lg border p-3 text-left transition ${active ? 'border-emerald-400/70 bg-emerald-400/10' : 'border-slate-700 bg-slate-800/40 hover:border-slate-600'}`}
              >
                <div className="text-[11px] text-slate-500">STEP {i + 1}</div>
                <div className={`text-sm font-semibold ${active ? 'text-emerald-200' : 'text-slate-200'}`}>{STEPS[m].label}</div>
                <div className="mt-1 text-xs leading-snug text-slate-400">{STEPS[m].blurb}</div>
              </button>
            </li>
          );
        })}
      </ol>

      {mode === 'CANARY_SPLIT' && (
        <div className="mt-4">
          <div className="mb-1 flex items-baseline justify-between text-sm">
            <span className="text-slate-400">Share of accounts routed to modern</span>
            <span className="num text-lg font-semibold text-emerald-300">{percent}%</span>
          </div>
          <input type="range" min={0} max={100} step={1} value={percent} onChange={(e) => setPercent(Number(e.target.value))} aria-label="Canary percentage" />
          <div className="mt-1 flex justify-between text-[11px] text-slate-600"><span>0%</span><span>25%</span><span>50%</span><span>75%</span><span>100%</span></div>
        </div>
      )}

      <div className="mt-4 flex items-center gap-3">
        <Button variant="primary" onClick={apply} disabled={busy}>{busy ? 'Applying…' : 'Apply cutover'}</Button>
        {msg && <span className="text-sm text-slate-400">{msg}</span>}
      </div>

      <div className="mt-5 grid gap-3 border-t border-slate-800 pt-4 sm:grid-cols-2">
        {(Object.keys(capabilities) as Capability[]).map((c) => {
          const cfg = capabilities[c];
          return (
            <div key={c} className="rounded-lg bg-slate-800/40 p-3">
              <div className="flex items-center justify-between">
                <span className="text-sm font-medium capitalize text-slate-200">{c}</span>
                <Badge tone={cfg.mode === 'LEGACY_ONLY' ? 'mute' : cfg.mode === 'SHADOW_MODE' ? 'info' : 'ok'}>
                  {STEPS[cfg.mode].label}{cfg.mode === 'CANARY_SPLIT' ? ` ${cfg.canaryPercent}%` : ''}
                </Badge>
              </div>
              <div className="mt-1 truncate text-xs text-slate-500" title={cfg.reason}>
                {cfg.reason} · {cfg.updatedAt.startsWith('1970') ? 'default' : ago(cfg.updatedAt)}
              </div>
            </div>
          );
        })}
      </div>

      <div className="mt-4 grid grid-cols-4 gap-3 border-t border-slate-800 pt-4">
        <Stat label="Modern calls (60s)" value={breaker.samples} />
        <Stat label="Error rate" value={`${(breaker.errorRate * 100).toFixed(1)}%`} tone={breaker.errorRate > 0.01 ? 'bad' : 'ok'} sub="limit 1%" />
        <Stat label="p50" value={`${breaker.p50Ms}ms`} />
        <Stat label="p99" value={`${breaker.p99Ms}ms`} sub="limit 2000ms" />
      </div>
    </Card>
  );
}

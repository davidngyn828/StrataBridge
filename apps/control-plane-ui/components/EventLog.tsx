'use client';
import { ago } from '@/lib/format';
import type { RouterEvent } from '@/lib/types';
import { Badge, Card, Empty } from './ui';

export function EventLog({ events }: { events: RouterEvent[] }) {
  return (
    <Card title="Migration events">
      {events.length === 0 ? (
        <Empty>No events yet.</Empty>
      ) : (
        <ul className="max-h-64 divide-y divide-slate-800 overflow-y-auto">
          {events.map((e, i) => (
            <li key={i} className="flex items-start gap-3 py-2 text-sm">
              <Badge tone={e.type === 'breaker-tripped' ? 'bad' : 'info'}>{e.type === 'breaker-tripped' ? 'rollback' : 'cutover'}</Badge>
              <div className="min-w-0 flex-1 text-slate-300">
                {e.type === 'breaker-tripped'
                  ? <>Circuit breaker tripped: {String(e.reason)}</>
                  : <>{Array.isArray(e.capabilities) ? (e.capabilities as string[]).join(' + ') : '?'} → <span className="font-medium">{String(e.mode)}</span>{e.mode === 'CANARY_SPLIT' ? ` ${e.canaryPercent}%` : ''} <span className="text-slate-500">({String(e.reason)})</span></>}
              </div>
              <span className="shrink-0 text-xs text-slate-500">{ago(e.at)}</span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

'use client';
import { useCallback, useEffect, useRef, useState } from 'react';

export interface Polled<T> { data: T | null; error: string | null; refresh: () => void }

/** Polls a JSON endpoint; pauses while the tab is hidden. Keeps the last good value on transient errors. */
export function usePoll<T>(url: string, intervalMs: number): Polled<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);

  const load = useCallback(async () => {
    try {
      const r = await fetch(url, { cache: 'no-store' });
      const j = await r.json();
      if (!alive.current) return;
      if (!r.ok) throw new Error(j?.detail ?? `HTTP ${r.status}`);
      setData(j as T);
      setError(null);
    } catch (e) {
      if (alive.current) setError((e as Error).message);
    }
  }, [url]);

  useEffect(() => {
    alive.current = true;
    void load();
    const id = setInterval(() => { if (!document.hidden) void load(); }, intervalMs);
    return () => { alive.current = false; clearInterval(id); };
  }, [load, intervalMs]);

  return { data, error, refresh: load };
}

export async function send<T = unknown>(method: string, url: string, body?: unknown): Promise<{ ok: boolean; data: T; status: number }> {
  const r = await fetch(url, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = (await r.json().catch(() => ({}))) as T;
  return { ok: r.ok, data, status: r.status };
}

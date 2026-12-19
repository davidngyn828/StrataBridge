export const usd = (cents: number | null | undefined, signed = false): string => {
  if (cents === null || cents === undefined) return '—';
  const abs = Math.abs(cents) / 100;
  const s = abs.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
  if (cents < 0) return `-${s}`;
  return signed && cents > 0 ? `+${s}` : s;
};

export const ago = (iso: string): string => {
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (s < 5) return 'just now';
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  return `${Math.floor(s / 3600)}h ago`;
};

export const dur = (ms: number): string => (ms < 1000 ? `${ms}ms` : ms < 60_000 ? `${(ms / 1000).toFixed(0)}s` : `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`);
export const n = (v: number) => v.toLocaleString('en-US');

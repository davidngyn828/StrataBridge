import { config } from './config';

export interface Mix {
  transfer: number;
  read: number;
  deposit: number;
  withdrawal: number;
}

export interface LoadConfig {
  ratePerSec: number;
  durationSec: number | null;
  mix: Mix;
  accounts: string[];
}

export const DEFAULT_ACCOUNTS = ['ACCT0000001', 'ACCT0000003', 'ACCT0000004', 'ACCT0000005', 'ACCT0000006'];
const MAX_INFLIGHT = 100;

type Outcome = 'ok' | 'rejected' | 'failed';

interface Bucket {
  t: number; // epoch second
  sent: number;
  ok: number;
  rejected: number;
  failed: number;
  lat: number[];
}

const pct = (sorted: number[], p: number) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))]! : 0);

export const validateLoadConfig = (b: any): LoadConfig | string => {
  const rate = Number(b?.ratePerSec ?? 5);
  if (!Number.isFinite(rate) || rate < 1 || rate > 200) return 'ratePerSec must be between 1 and 200';
  const dur = b?.durationSec === undefined || b.durationSec === null ? null : Number(b.durationSec);
  if (dur !== null && (!Number.isFinite(dur) || dur < 1 || dur > 3600)) return 'durationSec must be between 1 and 3600';
  const mix: Mix = { transfer: 60, read: 30, deposit: 5, withdrawal: 5, ...(b?.mix ?? {}) };
  const weights = Object.values(mix) as number[];
  if (weights.some((w) => !Number.isFinite(w) || w < 0) || weights.reduce((s, w) => s + w, 0) <= 0) return 'mix weights must be non-negative with a positive sum';
  const accounts: string[] = Array.isArray(b?.accounts) && b.accounts.length >= 2 ? b.accounts : DEFAULT_ACCOUNTS;
  if (!accounts.every((a) => /^[A-Z0-9]{1,12}$/.test(a))) return 'accounts must be 1-12 chars of A-Z0-9';
  return { ratePerSec: rate, durationSec: dur, mix, accounts };
};

/**
 * Synthetic banking traffic. Transfers and reads go through the strangler router (what real clients do);
 * deposits and withdrawals go straight to the legacy core (branch/ATM/batch channels that still bypass
 * the edge during migration), so CDC and reverse sync are exercised at the same time.
 * "failed" means an infrastructure failure (network, 5xx); business rejections (e.g. insufficient funds) are "rejected".
 */
export class LoadGenerator {
  private cfg: LoadConfig | null = null;
  private timer: NodeJS.Timeout | null = null;
  private stopAt: number | null = null;
  private budget = 0;
  private inflight = 0;
  private seq = 0;
  private runId = '';
  private startedAt: number | null = null;
  private buckets = new Map<number, Bucket>();
  private routed: Record<string, number> = {};
  private fallbacks = 0;
  private skipped = 0;
  private totals = { sent: 0, ok: 0, rejected: 0, failed: 0 };
  private failures: { at: string; op: string; detail: string }[] = [];

  get running(): boolean {
    return this.timer !== null;
  }

  start(cfg: LoadConfig): void {
    this.stop();
    this.cfg = cfg;
    this.runId = Date.now().toString(36);
    this.seq = 0;
    this.budget = 0;
    this.buckets.clear();
    this.routed = {};
    this.fallbacks = 0;
    this.skipped = 0;
    this.totals = { sent: 0, ok: 0, rejected: 0, failed: 0 };
    this.failures = [];
    this.startedAt = Date.now();
    this.stopAt = cfg.durationSec ? this.startedAt + cfg.durationSec * 1000 : null;
    this.timer = setInterval(() => this.tick(), 100);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private tick(): void {
    if (!this.cfg) return;
    if (this.stopAt && Date.now() >= this.stopAt) return this.stop();
    this.budget += this.cfg.ratePerSec / 10;
    while (this.budget >= 1) {
      this.budget -= 1;
      if (this.inflight >= MAX_INFLIGHT) {
        this.skipped++;
        continue;
      }
      this.inflight++;
      void this.fire().finally(() => this.inflight--);
    }
  }

  private pick<T>(arr: T[]): T {
    return arr[Math.floor(Math.random() * arr.length)]!;
  }

  private pickOp(): keyof Mix {
    const mix = this.cfg!.mix;
    let r = Math.random() * (mix.transfer + mix.read + mix.deposit + mix.withdrawal);
    for (const k of ['transfer', 'read', 'deposit', 'withdrawal'] as const) {
      if ((r -= mix[k]) < 0) return k;
    }
    return 'read';
  }

  private async fire(): Promise<void> {
    const cfg = this.cfg!;
    const op = this.pickOp();
    const id = `${this.runId}-${++this.seq}`;
    const amount = 100 + Math.floor(Math.random() * 4900); // $1.00 - $50.00
    const started = performance.now();
    let outcome: Outcome = 'failed';
    let detail = '';
    try {
      let res: Response;
      if (op === 'read') {
        res = await fetch(`${config.edgeUrl}/api/v1/accounts/${this.pick(cfg.accounts)}`, { signal: AbortSignal.timeout(8000) });
      } else if (op === 'transfer') {
        const from = this.pick(cfg.accounts);
        const to = this.pick(cfg.accounts.filter((a) => a !== from));
        res = await fetch(`${config.edgeUrl}/api/v1/transfers`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'idempotency-key': `gen-${id}` },
          body: JSON.stringify({ fromAccountId: from, toAccountId: to, amountCents: amount }),
          signal: AbortSignal.timeout(8000),
        });
      } else {
        res = await fetch(`${config.legacyUrl}/legacy/txn`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ TXN_ID: `G${id}`, TXN_TYP: op === 'deposit' ? 'DEP' : 'WDR', ACCT_ID: this.pick(cfg.accounts), AMT_CTS: amount }),
          signal: AbortSignal.timeout(8000),
        });
      }
      await res.arrayBuffer();
      const routedTo = res.headers.get('x-routed-to');
      if (routedTo) this.routed[routedTo] = (this.routed[routedTo] ?? 0) + 1;
      if (res.headers.get('x-fallback')) this.fallbacks++;
      outcome = res.status < 300 ? 'ok' : res.status < 500 ? 'rejected' : 'failed';
      if (outcome === 'failed') detail = `HTTP ${res.status}`;
    } catch (e) {
      detail = String((e as Error).message ?? e);
    }
    this.record(op, outcome, Math.round(performance.now() - started), detail);
  }

  private record(op: string, outcome: Outcome, latencyMs: number, detail: string): void {
    const sec = Math.floor(Date.now() / 1000);
    let b = this.buckets.get(sec);
    if (!b) {
      b = { t: sec, sent: 0, ok: 0, rejected: 0, failed: 0, lat: [] };
      this.buckets.set(sec, b);
      for (const k of this.buckets.keys()) if (k < sec - 120) this.buckets.delete(k);
    }
    b.sent++;
    b[outcome]++;
    b.lat.push(latencyMs);
    this.totals.sent++;
    this.totals[outcome]++;
    if (outcome === 'failed') {
      this.failures.unshift({ at: new Date().toISOString(), op, detail });
      this.failures.length = Math.min(this.failures.length, 20);
    }
  }

  status() {
    const now = Math.floor(Date.now() / 1000);
    const series = [];
    for (let t = now - 59; t <= now; t++) {
      const b = this.buckets.get(t);
      series.push({ t, sent: b?.sent ?? 0, ok: b?.ok ?? 0, rejected: b?.rejected ?? 0, failed: b?.failed ?? 0 });
    }
    const lat = [...this.buckets.values()].filter((b) => b.t > now - 30).flatMap((b) => b.lat).sort((a, b) => a - b);
    return {
      running: this.running,
      config: this.cfg,
      startedAt: this.startedAt ? new Date(this.startedAt).toISOString() : null,
      elapsedSec: this.startedAt ? Math.round((Date.now() - this.startedAt) / 1000) : 0,
      totals: this.totals,
      skippedByBackpressure: this.skipped,
      routedTo: this.routed,
      fallbacks: this.fallbacks,
      latencyLast30s: { p50Ms: pct(lat, 50), p99Ms: pct(lat, 99), samples: lat.length },
      series,
      recentFailures: this.failures,
    };
  }
}

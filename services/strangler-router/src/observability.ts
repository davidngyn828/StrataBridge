import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import { config } from './config';
import { percentile } from './breaker';
import type { DiffResult } from './diff';
import type { Capability, Route } from './types';

const DIFFS = 'sb:router:diffs';
const COUNTS = 'sb:router:shadow:counts';
const EVENTS = 'sb:router:events';

export interface ShadowSide {
  status: number;
  latencyMs: number;
  failure?: string;
  body: unknown;
}

export interface DiffEntry extends DiffResult {
  id: string;
  at: string;
  capability: Capability;
  requestId: string;
  subject: string;
  legacy: ShadowSide;
  modern: ShadowSide;
}

/** Shadow diffs and operational events live in Redis so the control plane (and any router replica) can read them. Best-effort writes. */
export class Telemetry {
  constructor(private readonly redis: Redis) {}

  async recordDiff(e: Omit<DiffEntry, 'id' | 'at'>): Promise<void> {
    const entry: DiffEntry = { id: randomUUID(), at: new Date().toISOString(), ...e };
    try {
      await this.redis
        .multi()
        .lpush(DIFFS, JSON.stringify(entry))
        .ltrim(DIFFS, 0, config.diffBufferSize - 1)
        .hincrby(COUNTS, 'total', 1)
        .hincrby(COUNTS, e.match ? 'match' : 'mismatch', 1)
        .hincrby(COUNTS, `${e.capability}:${e.match ? 'match' : 'mismatch'}`, 1)
        .exec();
      if (e.balanceDrift) await this.redis.hincrby(COUNTS, 'balanceDrift', 1);
    } catch {
      /* telemetry must never affect traffic */
    }
  }

  async diffs(limit: number, onlyMismatches: boolean): Promise<DiffEntry[]> {
    const raw = await this.redis.lrange(DIFFS, 0, Math.max(1, Math.min(limit, config.diffBufferSize)) * (onlyMismatches ? 5 : 1) - 1);
    const all = raw.map((r) => JSON.parse(r) as DiffEntry);
    return (onlyMismatches ? all.filter((d) => !d.match) : all).slice(0, limit);
  }

  async shadowCounts(): Promise<Record<string, number>> {
    const raw = await this.redis.hgetall(COUNTS);
    return Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, Number(v)]));
  }

  async clearShadow(): Promise<void> {
    await this.redis.del(DIFFS, COUNTS);
  }

  async event(type: string, detail: Record<string, unknown>): Promise<void> {
    try {
      await this.redis.multi().lpush(EVENTS, JSON.stringify({ at: new Date().toISOString(), type, ...detail })).ltrim(EVENTS, 0, 199).exec();
    } catch {
      /* best effort */
    }
  }

  async events(limit: number): Promise<unknown[]> {
    return (await this.redis.lrange(EVENTS, 0, Math.min(limit, 200) - 1)).map((r) => JSON.parse(r));
  }
}

class Latencies {
  private buf: number[] = [];
  add(ms: number) {
    this.buf.push(ms);
    if (this.buf.length > 500) this.buf.shift();
  }
  summary() {
    const s = [...this.buf].sort((a, b) => a - b);
    return { samples: s.length, p50Ms: percentile(s, 50), p99Ms: percentile(s, 99) };
  }
}

/** In-process counters for this router instance. */
export class Stats {
  readonly startedAt = new Date().toISOString();
  served: Record<string, number> = {};
  fallbacks = 0;
  replays = 0;
  upstreamErrors: Record<Route, number> = { legacy: 0, modern: 0 };
  private lat: Record<Route, Latencies> = { legacy: new Latencies(), modern: new Latencies() };

  served_(cap: Capability, route: Route) {
    const k = `${cap}:${route}`;
    this.served[k] = (this.served[k] ?? 0) + 1;
  }
  observe(route: Route, ms: number, failed: boolean) {
    this.lat[route].add(ms);
    if (failed) this.upstreamErrors[route]++;
  }
  snapshot() {
    return {
      startedAt: this.startedAt,
      served: this.served,
      fallbacks: this.fallbacks,
      idempotentReplays: this.replays,
      upstreamErrors: this.upstreamErrors,
      latency: { legacy: this.lat.legacy.summary(), modern: this.lat.modern.summary() },
    };
  }
}

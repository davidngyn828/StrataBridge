import type { Redis } from 'ioredis';
import { config } from './config';
import type { Route } from './types';

export interface StoredResponse {
  status: number;
  body: unknown;
}

interface Record_ {
  state: 'inflight' | 'done' | 'ambiguous';
  hash: string;
  route: Route;
  response?: StoredResponse;
}

export type Begin =
  | { kind: 'new' }
  | { kind: 'replay'; response: StoredResponse; route: Route }
  | { kind: 'inflight' }
  | { kind: 'conflict' }
  | { kind: 'ambiguous'; route: Route };

const k = (key: string) => `sb:idem:${key}`;

/**
 * Router-level idempotency, independent of which backend serves the call. This is what makes a client
 * retry safe even when the migration mode changes between attempts: a completed key replays its stored
 * response, and a key whose outcome is unknown (timeout) is pinned to the backend that may have run it.
 * Business rejections are not stored, so a corrected retry can proceed.
 */
export class IdempotencyStore {
  constructor(private readonly redis: Redis) {}

  async begin(key: string, hash: string, route: Route): Promise<Begin> {
    const fresh: Record_ = { state: 'inflight', hash, route };
    const ok = await this.redis.set(k(key), JSON.stringify(fresh), 'EX', 30, 'NX');
    if (ok === 'OK') return { kind: 'new' };

    const raw = await this.redis.get(k(key));
    if (!raw) return this.begin(key, hash, route); // expired between SET and GET
    const rec = JSON.parse(raw) as Record_;
    if (rec.hash !== hash) return { kind: 'conflict' };
    if (rec.state === 'done' && rec.response) return { kind: 'replay', response: rec.response, route: rec.route };
    if (rec.state === 'ambiguous') return { kind: 'ambiguous', route: rec.route };
    return { kind: 'inflight' };
  }

  async complete(key: string, hash: string, route: Route, response: StoredResponse): Promise<void> {
    const rec: Record_ = { state: 'done', hash, route, response };
    await this.redis.set(k(key), JSON.stringify(rec), 'EX', config.idempotencyTtlSec);
  }

  /** Outcome unknown (timeout/5xx after dispatch): retries must go to the same backend. */
  async markAmbiguous(key: string, hash: string, route: Route): Promise<void> {
    const rec: Record_ = { state: 'ambiguous', hash, route };
    await this.redis.set(k(key), JSON.stringify(rec), 'EX', config.idempotencyTtlSec);
  }

  async release(key: string): Promise<void> {
    await this.redis.del(k(key));
  }
}

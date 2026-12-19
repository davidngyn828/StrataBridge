import type { Redis } from 'ioredis';
import { config } from './config';
import { CAPABILITIES, MODES, type Capability, type CapabilityConfig, type Mode } from './types';

const KEY = 'sb:router:config';

const defaults = (): CapabilityConfig => ({
  mode: 'LEGACY_ONLY',
  canaryPercent: 0,
  updatedAt: new Date(0).toISOString(),
  reason: 'default',
});

/**
 * Per-capability migration config in a Redis hash, so it can be changed live (and by the control plane)
 * with no restart. Reads go through a very short in-process cache; if Redis is unreachable the last
 * known config keeps being served, so the edge never fails because the config store did.
 */
export class ModeStore {
  private cache: Record<Capability, CapabilityConfig> | null = null;
  private cachedAt = 0;

  constructor(private readonly redis: Redis) {}

  async getAll(): Promise<Record<Capability, CapabilityConfig>> {
    const now = Date.now();
    if (this.cache && now - this.cachedAt < config.modeCacheMs) return this.cache;
    try {
      const raw = await this.redis.hgetall(KEY);
      const out = {} as Record<Capability, CapabilityConfig>;
      for (const cap of CAPABILITIES) out[cap] = raw[cap] ? { ...defaults(), ...JSON.parse(raw[cap]) } : defaults();
      this.cache = out;
      this.cachedAt = now;
    } catch {
      if (!this.cache) {
        this.cache = Object.fromEntries(CAPABILITIES.map((c) => [c, defaults()])) as Record<Capability, CapabilityConfig>;
      }
      this.cachedAt = now; // back off; keep serving last known config
    }
    return this.cache;
  }

  async get(cap: Capability): Promise<CapabilityConfig> {
    return (await this.getAll())[cap];
  }

  async set(cap: Capability, mode: Mode, canaryPercent: number, reason: string): Promise<CapabilityConfig> {
    if (!MODES.includes(mode)) throw new RangeError(`mode must be one of ${MODES.join(', ')}`);
    if (!Number.isInteger(canaryPercent) || canaryPercent < 0 || canaryPercent > 100) {
      throw new RangeError('canaryPercent must be an integer 0-100');
    }
    const next: CapabilityConfig = { mode, canaryPercent, updatedAt: new Date().toISOString(), reason };
    await this.redis.hset(KEY, cap, JSON.stringify(next));
    this.cache = null; // next read sees it immediately on this instance
    return next;
  }

  async setAll(mode: Mode, canaryPercent: number, reason: string): Promise<Record<Capability, CapabilityConfig>> {
    for (const cap of CAPABILITIES) await this.set(cap, mode, canaryPercent, reason);
    return this.getAll();
  }
}

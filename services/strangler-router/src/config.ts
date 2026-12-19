const int = (name: string, fallback: number): number => {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a non-negative number, got "${raw}"`);
  return n;
};

export const config = {
  port: int('PORT', 8080),
  redisUrl: process.env.REDIS_URL ?? 'redis://localhost:6390',
  legacyUrl: process.env.LEGACY_URL ?? 'http://localhost:8081',
  modernUrl: process.env.MODERN_URL ?? 'http://localhost:8082',
  upstreamTimeoutMs: int('UPSTREAM_TIMEOUT_MS', 5000),
  /** Optional shared secret for /admin/*. Empty = open (local dev). */
  adminToken: process.env.ADMIN_TOKEN ?? '',
  modeCacheMs: int('MODE_CACHE_MS', 250),
  breaker: {
    windowMs: int('BREAKER_WINDOW_MS', 60_000),
    minSamples: int('BREAKER_MIN_SAMPLES', 20),
    maxErrorRate: int('BREAKER_MAX_ERROR_RATE_PCT', 1) / 100,
    maxP99Ms: int('BREAKER_MAX_P99_MS', 2000),
  },
  diffBufferSize: int('DIFF_BUFFER_SIZE', 500),
  idempotencyTtlSec: int('IDEMPOTENCY_TTL_SEC', 86_400),
};

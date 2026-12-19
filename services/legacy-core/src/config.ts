const int = (name: string, fallback: number): number => {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} must be a non-negative integer, got "${raw}"`);
  return n;
};

export const config = {
  port: int('PORT', 8081),
  databaseUrl: process.env.DATABASE_URL ?? 'postgres://legacy:legacy@localhost:5440/legacy_db',
  // Simulated mainframe processing time, applied to every business call.
  minLatencyMs: int('LEGACY_MIN_LATENCY_MS', 150),
  maxLatencyMs: int('LEGACY_MAX_LATENCY_MS', 300),
};

if (config.maxLatencyMs < config.minLatencyMs) {
  throw new Error('LEGACY_MAX_LATENCY_MS must be >= LEGACY_MIN_LATENCY_MS');
}

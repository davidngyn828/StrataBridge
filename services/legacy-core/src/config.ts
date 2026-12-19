const int = (name: string, fallback: number): number => {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} must be a non-negative integer, got "${raw}"`);
  return n;
};

/**
 * DB connection: either a single DATABASE_URL (local/compose) or discrete DB_* parts, which is what
 * ECS provides when injecting individual fields of a Secrets Manager secret. DB_SSL=true enables TLS
 * (encrypted; the server certificate is not verified, see infra/aws-cdk/README.md).
 */
const dbOptions = () =>
  process.env.DB_HOST
    ? {
        host: process.env.DB_HOST,
        port: int('DB_PORT', 5432),
        database: process.env.DB_NAME ?? 'legacy_db',
        user: process.env.DB_USER ?? 'legacy',
        password: process.env.DB_PASSWORD,
        ssl: process.env.DB_SSL === 'true' ? { rejectUnauthorized: false } : undefined,
      }
    : { connectionString: process.env.DATABASE_URL ?? 'postgres://legacy:legacy@localhost:5440/legacy_db' };

export const config = {
  port: int('PORT', 8081),
  db: dbOptions(),
  // Simulated mainframe processing time, applied to every business call.
  minLatencyMs: int('LEGACY_MIN_LATENCY_MS', 150),
  maxLatencyMs: int('LEGACY_MAX_LATENCY_MS', 300),
};

if (config.maxLatencyMs < config.minLatencyMs) {
  throw new Error('LEGACY_MAX_LATENCY_MS must be >= LEGACY_MIN_LATENCY_MS');
}

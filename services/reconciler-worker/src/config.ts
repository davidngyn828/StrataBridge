const int = (name: string, fallback: number): number => {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a non-negative number, got "${raw}"`);
  return n;
};

/** Same convention as legacy-core: a URL locally, or discrete <PREFIX>_HOST/_PORT/_NAME/_USER/_PASSWORD parts (+ DB_SSL) on ECS. */
const dbOptions = (prefix: 'LEGACY_DB' | 'MODERN_DB', fallbackUrl: string) =>
  process.env[`${prefix}_HOST`]
    ? {
        host: process.env[`${prefix}_HOST`],
        port: int(`${prefix}_PORT`, 5432),
        database: process.env[`${prefix}_NAME`],
        user: process.env[`${prefix}_USER`],
        password: process.env[`${prefix}_PASSWORD`],
        ssl: process.env.DB_SSL === 'true' ? { rejectUnauthorized: false } : undefined,
      }
    : { connectionString: process.env[`${prefix}_URL`] ?? fallbackUrl };

export const config = {
  port: int('PORT', 8085),
  legacyDb: dbOptions('LEGACY_DB', 'postgres://legacy:legacy@localhost:5440/legacy_db'),
  modernDb: dbOptions('MODERN_DB', 'postgres://modern:modern@localhost:5441/modern_db'),
  edgeUrl: process.env.EDGE_URL ?? 'http://localhost:8080',
  legacyUrl: process.env.LEGACY_URL ?? 'http://localhost:8081',
  /** TLS to the brokers (MSK listens for TLS on 9094). */
  kafkaSsl: process.env.KAFKA_SSL === 'true',
  kafkaBrokers: (process.env.KAFKA_BROKERS ?? 'localhost:19092').split(','),
  connectUrl: process.env.CONNECT_URL ?? 'http://localhost:8083',
  parityIntervalMs: int('PARITY_INTERVAL_MS', 5000),
  /** Wait before re-reading mismatched accounts, so in-flight CDC/reverse-sync is not reported as drift. */
  settleMs: int('SETTLE_MS', 1500),
  /** A mismatch older than this (across runs) is confirmed drift rather than pending propagation. */
  driftConfirmMs: int('DRIFT_CONFIRM_MS', 15_000),
  cdcPollMs: int('CDC_POLL_MS', 3000),
  historySize: int('HISTORY_SIZE', 240),
};

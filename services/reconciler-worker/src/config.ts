const int = (name: string, fallback: number): number => {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a non-negative number, got "${raw}"`);
  return n;
};

export const config = {
  port: int('PORT', 8085),
  legacyDbUrl: process.env.LEGACY_DB_URL ?? 'postgres://legacy:legacy@localhost:5440/legacy_db',
  modernDbUrl: process.env.MODERN_DB_URL ?? 'postgres://modern:modern@localhost:5441/modern_db',
  edgeUrl: process.env.EDGE_URL ?? 'http://localhost:8080',
  legacyUrl: process.env.LEGACY_URL ?? 'http://localhost:8081',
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

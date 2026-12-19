import { Pool, types } from 'pg';
import { config } from './config';
import { classify, diffSnapshots, parityScore, type Mismatch, type Row } from './parity';

types.setTypeParser(20, (v) => Number(v)); // BIGINT -> number (cent balances stay far below 2^53)

const legacyPool = new Pool({ connectionString: config.legacyDbUrl, max: 2 });
const modernPool = new Pool({ connectionString: config.modernDbUrl, max: 2 });

export interface ParityReport {
  at: string;
  durationMs: number;
  accountsChecked: number;
  matched: number;
  mismatched: number;
  pending: number;
  confirmedDrift: number;
  /** Strict: every mismatch (pending or confirmed) counts against the score. */
  parityScore: number;
  totals: { legacyCents: number; modernCents: number; deltaCents: number };
  mismatches: Mismatch[];
  /** modern accounts whose balance != sum of their ledger entries (double-entry integrity). */
  ledgerIntegrityViolations: { accountId: string; balanceCents: number; journalCents: number }[];
  /** Mismatches that disappeared during the settle window (propagation lag, not drift). */
  resolvedDuringSettle: number;
  /** Unprocessed CDC + reverse-sync messages when this run executed; >0 means mismatches are expected. */
  pipelineLag: number;
}

export interface HistoryPoint {
  at: string;
  parityScore: number;
  mismatched: number;
  confirmedDrift: number;
}

const readLegacy = async (ids?: string[]): Promise<Map<string, Row>> => {
  const { rows } = ids
    ? await legacyPool.query('SELECT acct_id, bal_amt_cts, od_lmt_cts FROM acct_ldgr WHERE acct_id = ANY($1)', [ids])
    : await legacyPool.query('SELECT acct_id, bal_amt_cts, od_lmt_cts FROM acct_ldgr');
  return new Map(rows.map((r) => [String(r.acct_id), { balanceCents: r.bal_amt_cts, overdraftLimitCents: r.od_lmt_cts }]));
};

const readModern = async (ids?: string[]): Promise<Map<string, Row>> => {
  const { rows } = ids
    ? await modernPool.query('SELECT id, balance_cents, overdraft_limit_cents FROM account WHERE id = ANY($1)', [ids])
    : await modernPool.query('SELECT id, balance_cents, overdraft_limit_cents FROM account');
  return new Map(rows.map((r) => [String(r.id), { balanceCents: r.balance_cents, overdraftLimitCents: r.overdraft_limit_cents }]));
};

const ledgerIntegrity = async () => {
  const { rows } = await modernPool.query(`
    SELECT a.id, a.balance_cents,
           COALESCE(SUM(CASE e.direction WHEN 'CREDIT' THEN e.amount_cents ELSE -e.amount_cents END), 0)::bigint AS journal
      FROM account a LEFT JOIN ledger_entry e ON e.account_id = a.id
     GROUP BY a.id, a.balance_cents
    HAVING a.balance_cents <> COALESCE(SUM(CASE e.direction WHEN 'CREDIT' THEN e.amount_cents ELSE -e.amount_cents END), 0)`);
  return rows.map((r) => ({ accountId: String(r.id), balanceCents: r.balance_cents as number, journalCents: r.journal as number }));
};

export class Reconciler {
  latest: ParityReport | null = null;
  history: HistoryPoint[] = [];
  /** accountId -> epoch ms the current mismatch was first observed (survives across runs). */
  private firstSeen = new Map<string, number>();
  private running: Promise<ParityReport> | null = null;
  private timer: NodeJS.Timeout | null = null;
  lastError: string | null = null;
  /** Wired by the server to the CDC probe. */
  lagProvider: () => number = () => 0;

  start(): void {
    const tick = () => void this.run().catch((e) => { this.lastError = String(e?.message ?? e); });
    tick();
    this.timer = setInterval(tick, config.parityIntervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** Concurrent callers share one in-flight run. */
  run(): Promise<ParityReport> {
    this.running ??= this.execute().finally(() => { this.running = null; });
    return this.running;
  }

  private async execute(): Promise<ParityReport> {
    const started = Date.now();
    const [legacy, modern] = await Promise.all([readLegacy(), readModern()]);
    let candidates = diffSnapshots(legacy, modern);

    // Settle window: re-read only the mismatching accounts; in-flight propagation resolves itself.
    let resolved = 0;
    if (candidates.length > 0) {
      await new Promise((r) => setTimeout(r, config.settleMs));
      const ids = candidates.map((c) => c.accountId);
      const [l2, m2] = await Promise.all([readLegacy(ids), readModern(ids)]);
      const still = diffSnapshots(l2, m2);
      resolved = candidates.length - still.length;
      candidates = still;
    }

    const now = Date.now();
    const pipelineLag = this.lagProvider();
    const stillIds = new Set(candidates.map((c) => c.accountId));
    for (const id of [...this.firstSeen.keys()]) if (!stillIds.has(id)) this.firstSeen.delete(id);

    const mismatches: Mismatch[] = candidates.map((c) => {
      const first = this.firstSeen.get(c.accountId) ?? now;
      this.firstSeen.set(c.accountId, first);
      const age = now - first;
      return { ...c, state: classify(age, config.driftConfirmMs, pipelineLag), firstSeenAt: new Date(first).toISOString(), ageMs: age };
    });

    const sum = (m: Map<string, Row>) => [...m.values()].reduce((s, r) => s + r.balanceCents, 0);
    const totalAccounts = new Set([...legacy.keys(), ...modern.keys()]).size;
    const confirmed = mismatches.filter((m) => m.state === 'drift').length;
    const report: ParityReport = {
      at: new Date().toISOString(),
      durationMs: Date.now() - started,
      accountsChecked: totalAccounts,
      matched: totalAccounts - mismatches.length,
      mismatched: mismatches.length,
      pending: mismatches.length - confirmed,
      confirmedDrift: confirmed,
      parityScore: parityScore(totalAccounts, mismatches.length),
      totals: { legacyCents: sum(legacy), modernCents: sum(modern), deltaCents: sum(modern) - sum(legacy) },
      mismatches,
      ledgerIntegrityViolations: await ledgerIntegrity(),
      resolvedDuringSettle: resolved,
      pipelineLag,
    };
    this.latest = report;
    this.lastError = null;
    this.history.push({ at: report.at, parityScore: report.parityScore, mismatched: report.mismatched, confirmedDrift: report.confirmedDrift });
    if (this.history.length > config.historySize) this.history.shift();
    return report;
  }
}

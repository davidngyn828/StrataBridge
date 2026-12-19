export interface Row {
  balanceCents: number;
  overdraftLimitCents: number;
}

export type MismatchKind = 'balance' | 'overdraft' | 'missing-in-modern' | 'missing-in-legacy';
export type MismatchState = 'pending' | 'drift';

export interface Mismatch {
  accountId: string;
  kind: MismatchKind;
  legacyCents: number | null;
  modernCents: number | null;
  /** modern - legacy, in cents (null if either side is missing). */
  deltaCents: number | null;
  state: MismatchState;
  firstSeenAt: string;
  ageMs: number;
}

/** Pure comparison of two snapshots. Returns the mismatching accounts (kind only; state is applied by the caller). */
export const diffSnapshots = (
  legacy: Map<string, Row>,
  modern: Map<string, Row>,
): { accountId: string; kind: MismatchKind; legacyCents: number | null; modernCents: number | null; deltaCents: number | null }[] => {
  const out = [];
  const ids = new Set([...legacy.keys(), ...modern.keys()]);
  for (const id of [...ids].sort()) {
    const l = legacy.get(id);
    const m = modern.get(id);
    if (l && !m) out.push({ accountId: id, kind: 'missing-in-modern' as const, legacyCents: l.balanceCents, modernCents: null, deltaCents: null });
    else if (!l && m) out.push({ accountId: id, kind: 'missing-in-legacy' as const, legacyCents: null, modernCents: m.balanceCents, deltaCents: null });
    else if (l && m) {
      if (l.balanceCents !== m.balanceCents) {
        out.push({ accountId: id, kind: 'balance' as const, legacyCents: l.balanceCents, modernCents: m.balanceCents, deltaCents: m.balanceCents - l.balanceCents });
      } else if (l.overdraftLimitCents !== m.overdraftLimitCents) {
        out.push({ accountId: id, kind: 'overdraft' as const, legacyCents: l.overdraftLimitCents, modernCents: m.overdraftLimitCents, deltaCents: m.overdraftLimitCents - l.overdraftLimitCents });
      }
    }
  }
  return out;
};

/** Parity score as a percentage with two decimals, never rounding a non-perfect score up to 100.00. */
export const parityScore = (total: number, mismatched: number): number => {
  if (total === 0) return 100;
  const raw = ((total - mismatched) / total) * 100;
  const floored = Math.floor(raw * 100) / 100;
  return mismatched > 0 ? Math.min(floored, 99.99) : 100;
};

/**
 * A mismatch is only "confirmed drift" when nothing can still explain it: it has persisted past the
 * confirmation window AND the CDC/reverse-sync pipeline is idle. While messages are queued, a difference
 * is propagation in flight, however old it is (the legacy core's write-back rate is the bottleneck).
 */
export const classify = (ageMs: number, confirmMs: number, pipelineLag: number): MismatchState =>
  pipelineLag > 0 ? 'pending' : ageMs >= confirmMs ? 'drift' : 'pending';

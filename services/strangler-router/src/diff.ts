import type { Capability, EdgeError, UpstreamResult } from './types';

export type Severity = 'mismatch' | 'info';

export interface FieldDiff {
  path: string;
  legacy: unknown;
  modern: unknown;
  /** mismatch = the systems disagree on behaviour/structure. info = balance skew, usually CDC lag; the reconciler is the judge. */
  severity: Severity;
}

export interface DiffResult {
  diffs: FieldDiff[];
  match: boolean;
  balanceDrift: boolean;
}

const COMPARED: Record<Capability, { path: string; severity: Severity }[]> = {
  accounts: [
    { path: 'id', severity: 'mismatch' },
    { path: 'customerId', severity: 'mismatch' },
    { path: 'status', severity: 'mismatch' },
    { path: 'overdraftLimitCents', severity: 'mismatch' },
    { path: 'balanceCents', severity: 'info' },
    { path: 'availableCents', severity: 'info' },
  ],
  transfers: [
    { path: 'fromAccountId', severity: 'mismatch' },
    { path: 'toAccountId', severity: 'mismatch' },
    { path: 'amountCents', severity: 'mismatch' },
    { path: 'fromBalanceCents', severity: 'info' },
    { path: 'toBalanceCents', severity: 'info' },
  ],
};

const asRecord = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});

export const compare = (
  capability: Capability,
  legacy: UpstreamResult<unknown>,
  modern: UpstreamResult<unknown>,
): DiffResult => {
  const diffs: FieldDiff[] = [];

  if (modern.failure) {
    diffs.push({ path: '$upstream', legacy: 'ok', modern: `unavailable (${modern.failure}, HTTP ${modern.status})`, severity: 'mismatch' });
  } else if (legacy.failure) {
    diffs.push({ path: '$upstream', legacy: `unavailable (${legacy.failure}, HTTP ${legacy.status})`, modern: 'ok', severity: 'mismatch' });
  } else if (legacy.ok !== modern.ok) {
    const code = (r: UpstreamResult<unknown>) => (r.ok ? 'success' : `rejected:${(r.body as EdgeError).code}`);
    diffs.push({ path: '$outcome', legacy: code(legacy), modern: code(modern), severity: 'mismatch' });
  } else if (!legacy.ok) {
    const lc = (legacy.body as EdgeError).code;
    const mc = (modern.body as EdgeError).code;
    if (lc !== mc) diffs.push({ path: '$error.code', legacy: lc, modern: mc, severity: 'mismatch' });
  } else {
    const l = asRecord(legacy.body);
    const m = asRecord(modern.body);
    for (const { path, severity } of COMPARED[capability]) {
      if (l[path] !== m[path]) diffs.push({ path, legacy: l[path], modern: m[path], severity });
    }
  }

  return {
    diffs,
    match: diffs.every((d) => d.severity !== 'mismatch'),
    balanceDrift: diffs.some((d) => d.severity === 'info'),
  };
};

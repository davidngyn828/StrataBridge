import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classify, diffSnapshots, parityScore, type Row } from './parity';

const m = (o: Record<string, [number, number]>) => new Map<string, Row>(Object.entries(o).map(([k, [b, od]]) => [k, { balanceCents: b, overdraftLimitCents: od }]));

test('identical snapshots produce no mismatches', () => {
  assert.deepEqual(diffSnapshots(m({ A: [100, 0], B: [5, 1] }), m({ A: [100, 0], B: [5, 1] })), []);
});

test('a one-cent difference is flagged with the signed delta', () => {
  const d = diffSnapshots(m({ A: [100, 0] }), m({ A: [101, 0] }));
  assert.equal(d.length, 1);
  assert.equal(d[0]!.kind, 'balance');
  assert.equal(d[0]!.deltaCents, 1);
});

test('overdraft limit drift is flagged when balances agree', () => {
  assert.equal(diffSnapshots(m({ A: [100, 0] }), m({ A: [100, 500] }))[0]!.kind, 'overdraft');
});

test('accounts present on one side only are flagged', () => {
  const d = diffSnapshots(m({ A: [1, 0], B: [2, 0] }), m({ A: [1, 0], C: [3, 0] }));
  assert.deepEqual(d.map((x) => [x.accountId, x.kind]), [['B', 'missing-in-modern'], ['C', 'missing-in-legacy']]);
});

test('parity score never rounds an imperfect result up to 100', () => {
  assert.equal(parityScore(0, 0), 100);
  assert.equal(parityScore(8, 0), 100);
  assert.equal(parityScore(8, 1), 87.5);
  assert.equal(parityScore(100000, 1), 99.99);
});

test('old mismatches stay pending while the pipeline has a backlog, confirm once it is idle', () => {
  assert.equal(classify(60_000, 15_000, 169), 'pending');
  assert.equal(classify(5_000, 15_000, 0), 'pending');
  assert.equal(classify(15_000, 15_000, 0), 'drift');
});

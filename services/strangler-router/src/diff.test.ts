import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compare } from './diff';
import type { UpstreamResult } from './types';

const ok = (body: object): UpstreamResult<unknown> => ({ ok: true, status: 200, latencyMs: 5, body });
const rej = (code: string, status = 422): UpstreamResult<unknown> => ({ ok: false, status, latencyMs: 5, body: { code, detail: '' } });
const down = (): UpstreamResult<unknown> => ({ ok: false, status: 502, latencyMs: 5, failure: 'connect', body: { code: 'upstream-unavailable', detail: '' } });

const acct = (over: object = {}) => ({ id: 'A1', customerId: 'C1', status: 'ACTIVE', balanceCents: 100, overdraftLimitCents: 0, availableCents: 100, ...over });

test('identical accounts match', () => {
  const r = compare('accounts', ok(acct()), ok(acct()));
  assert.equal(r.match, true);
  assert.deepEqual(r.diffs, []);
});

test('balance skew is info (lag), not a mismatch', () => {
  const r = compare('accounts', ok(acct()), ok(acct({ balanceCents: 90, availableCents: 90 })));
  assert.equal(r.match, true);
  assert.equal(r.balanceDrift, true);
  assert.ok(r.diffs.every((d) => d.severity === 'info'));
});

test('status disagreement is a mismatch', () => {
  const r = compare('accounts', ok(acct()), ok(acct({ status: 'FROZEN' })));
  assert.equal(r.match, false);
  assert.equal(r.diffs[0]!.path, 'status');
});

test('success vs rejection is a mismatch', () => {
  const r = compare('transfers', ok({ fromAccountId: 'A', toAccountId: 'B', amountCents: 1 }), rej('insufficient-funds'));
  assert.equal(r.match, false);
  assert.equal(r.diffs[0]!.path, '$outcome');
});

test('both rejecting with the same code matches; different codes do not', () => {
  assert.equal(compare('transfers', rej('insufficient-funds'), rej('insufficient-funds')).match, true);
  assert.equal(compare('transfers', rej('insufficient-funds'), rej('account-not-active')).match, false);
});

test('modern being down is a mismatch', () => {
  const r = compare('accounts', ok(acct()), down());
  assert.equal(r.match, false);
  assert.equal(r.diffs[0]!.path, '$upstream');
});

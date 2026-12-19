import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bucketOf, decide } from './routing';
import type { CapabilityConfig } from './types';

const cfg = (mode: CapabilityConfig['mode'], canaryPercent = 0): CapabilityConfig => ({ mode, canaryPercent, updatedAt: '', reason: '' });

test('LEGACY_ONLY and MODERN_ONLY ignore the key', () => {
  assert.deepEqual(decide(cfg('LEGACY_ONLY', 100), 'A'), { primary: 'legacy', shadow: false });
  assert.deepEqual(decide(cfg('MODERN_ONLY'), 'A'), { primary: 'modern', shadow: false });
});

test('SHADOW_MODE serves legacy and mirrors', () => {
  assert.deepEqual(decide(cfg('SHADOW_MODE'), 'A'), { primary: 'legacy', shadow: true });
});

test('canary 0% is all legacy, 100% is all modern', () => {
  for (let i = 0; i < 200; i++) {
    assert.equal(decide(cfg('CANARY_SPLIT', 0), `ACCT${i}`).primary, 'legacy');
    assert.equal(decide(cfg('CANARY_SPLIT', 100), `ACCT${i}`).primary, 'modern');
  }
});

test('canary routing is deterministic per account', () => {
  const c = cfg('CANARY_SPLIT', 37);
  for (let i = 0; i < 100; i++) {
    const k = `ACCT${i}`;
    assert.equal(decide(c, k).primary, decide(c, k).primary);
  }
});

test('canary percentage is approximately honoured', () => {
  const c = cfg('CANARY_SPLIT', 25);
  let modern = 0;
  const n = 10_000;
  for (let i = 0; i < n; i++) if (decide(c, `ACCT${i}`).primary === 'modern') modern++;
  assert.ok(Math.abs(modern / n - 0.25) < 0.03, `got ${modern / n}`);
});

test('raising the percentage never moves an account back to legacy', () => {
  for (let i = 0; i < 500; i++) {
    const b = bucketOf(`ACCT${i}`);
    for (const p of [10, 50, 90]) {
      if (b < p) assert.equal(decide(cfg('CANARY_SPLIT', p + 5), `ACCT${i}`).primary, 'modern');
    }
  }
});

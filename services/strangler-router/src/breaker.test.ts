import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CircuitBreaker, percentile } from './breaker';

const limits = { windowMs: 60_000, minSamples: 20, maxErrorRate: 0.01, maxP99Ms: 1000 };

test('percentile basics', () => {
  assert.equal(percentile([], 99), 0);
  assert.equal(percentile([5], 99), 5);
  assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 50), 5);
  assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 99), 10);
});

test('does not trip below the minimum sample count', () => {
  const b = new CircuitBreaker(limits);
  for (let i = 0; i < 19; i++) assert.equal(b.record(10, 'server'), null);
  assert.equal(b.snapshot().tripped, false);
});

test('trips once when error rate exceeds 1% with enough samples', () => {
  const b = new CircuitBreaker(limits);
  for (let i = 0; i < 99; i++) assert.equal(b.record(10, undefined), null);
  const reason = b.record(10, 'timeout'); // 1/100 = 1.0% -> not above
  assert.equal(reason, null);
  const second = b.record(10, 'timeout'); // 2/101 > 1%
  assert.match(second ?? '', /error rate/);
  assert.equal(b.record(10, 'timeout'), null, 'only reports the first breach');
  assert.equal(b.snapshot().tripped, true);
});

test('trips on p99 latency spike', () => {
  const b = new CircuitBreaker(limits);
  let reason: string | null = null;
  for (let i = 0; i < 30; i++) reason = b.record(i < 28 ? 20 : 5000, undefined) ?? reason;
  assert.match(reason ?? '', /p99/);
});

test('old samples fall out of the window', () => {
  let t = 0;
  const b = new CircuitBreaker(limits, () => t);
  for (let i = 0; i < 10; i++) b.record(10, 'server');
  t = 120_000;
  for (let i = 0; i < 25; i++) assert.equal(b.record(10, undefined), null);
  assert.equal(b.snapshot().errors, 0);
});

test('reset clears the trip', () => {
  const b = new CircuitBreaker(limits);
  for (let i = 0; i < 25; i++) b.record(10, 'server');
  assert.equal(b.snapshot().tripped, true);
  b.reset();
  assert.equal(b.snapshot().tripped, false);
  assert.equal(b.snapshot().samples, 0);
});

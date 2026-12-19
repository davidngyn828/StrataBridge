import type { Failure } from './types';

export interface BreakerLimits {
  windowMs: number;
  minSamples: number;
  maxErrorRate: number;
  maxP99Ms: number;
}

interface Sample {
  at: number;
  ms: number;
  failure: boolean;
}

export interface BreakerSnapshot {
  samples: number;
  errors: number;
  errorRate: number;
  p50Ms: number;
  p99Ms: number;
  tripped: boolean;
  trippedAt: string | null;
  tripReason: string | null;
}

export const percentile = (sortedAsc: number[], p: number): number => {
  if (sortedAsc.length === 0) return 0;
  const idx = Math.min(sortedAsc.length - 1, Math.max(0, Math.ceil((p / 100) * sortedAsc.length) - 1));
  return sortedAsc[idx]!;
};

/**
 * Sliding-window health tracker for calls that served live traffic from the modern side.
 * Only infrastructure failures (connect/timeout/5xx) count as errors; business rejections do not.
 * `record` returns a trip reason the first time a limit is breached, so the caller can snap traffic
 * back to the legacy core.
 */
export class CircuitBreaker {
  private samples: Sample[] = [];
  private tripped = false;
  private trippedAt: number | null = null;
  private tripReason: string | null = null;

  constructor(
    private readonly limits: BreakerLimits,
    private readonly now: () => number = Date.now,
  ) {}

  record(latencyMs: number, failure: Failure | undefined): string | null {
    const t = this.now();
    this.samples.push({ at: t, ms: latencyMs, failure: failure !== undefined });
    this.prune(t);
    if (this.tripped) return null;

    const s = this.snapshot();
    if (s.samples < this.limits.minSamples) return null;
    let reason: string | null = null;
    if (s.errorRate > this.limits.maxErrorRate) {
      reason = `error rate ${(s.errorRate * 100).toFixed(1)}% > ${(this.limits.maxErrorRate * 100).toFixed(1)}% over ${s.samples} calls`;
    } else if (s.p99Ms > this.limits.maxP99Ms) {
      reason = `p99 latency ${s.p99Ms}ms > ${this.limits.maxP99Ms}ms over ${s.samples} calls`;
    }
    if (reason) {
      this.tripped = true;
      this.trippedAt = t;
      this.tripReason = reason;
    }
    return reason;
  }

  /** Clears trip state and history (called when an operator re-enables modern routing). */
  reset(): void {
    this.samples = [];
    this.tripped = false;
    this.trippedAt = null;
    this.tripReason = null;
  }

  snapshot(): BreakerSnapshot {
    this.prune(this.now());
    const lat = this.samples.map((x) => x.ms).sort((a, b) => a - b);
    const errors = this.samples.filter((x) => x.failure).length;
    return {
      samples: this.samples.length,
      errors,
      errorRate: this.samples.length ? errors / this.samples.length : 0,
      p50Ms: percentile(lat, 50),
      p99Ms: percentile(lat, 99),
      tripped: this.tripped,
      trippedAt: this.trippedAt ? new Date(this.trippedAt).toISOString() : null,
      tripReason: this.tripReason,
    };
  }

  private prune(t: number): void {
    const cutoff = t - this.limits.windowMs;
    let i = 0;
    while (i < this.samples.length && this.samples[i]!.at < cutoff) i++;
    if (i > 0) this.samples.splice(0, i);
  }
}

export const MODES = ['LEGACY_ONLY', 'SHADOW_MODE', 'CANARY_SPLIT', 'MODERN_ONLY'] as const;
export type Mode = (typeof MODES)[number];
export type Capability = 'accounts' | 'transfers';

export interface CapabilityConfig { mode: Mode; canaryPercent: number; updatedAt: string; reason: string }
export interface BreakerSnapshot {
  samples: number; errors: number; errorRate: number; p50Ms: number; p99Ms: number;
  tripped: boolean; trippedAt: string | null; tripReason: string | null;
}
export interface RouterConfig { capabilities: Record<Capability, CapabilityConfig>; breaker: BreakerSnapshot }

export interface RouterStats {
  router: {
    startedAt: string; served: Record<string, number>; fallbacks: number; idempotentReplays: number;
    upstreamErrors: { legacy: number; modern: number };
    latency: { legacy: { samples: number; p50Ms: number; p99Ms: number }; modern: { samples: number; p50Ms: number; p99Ms: number } };
  };
  breaker: BreakerSnapshot;
  shadow: Record<string, number>;
}

export interface FieldDiff { path: string; legacy: unknown; modern: unknown; severity: 'mismatch' | 'info' }
export interface ShadowSide { status: number; latencyMs: number; failure?: string; body: unknown }
export interface DiffEntry {
  id: string; at: string; capability: Capability; requestId: string; subject: string;
  match: boolean; balanceDrift: boolean; diffs: FieldDiff[]; legacy: ShadowSide; modern: ShadowSide;
}
export interface RouterEvent { at: string; type: string; [k: string]: unknown }

export interface Mismatch {
  accountId: string; kind: string; legacyCents: number | null; modernCents: number | null;
  deltaCents: number | null; state: 'pending' | 'drift'; firstSeenAt: string; ageMs: number;
}
export interface ParityReport {
  at: string; durationMs: number; accountsChecked: number; matched: number; mismatched: number;
  pending: number; confirmedDrift: number; parityScore: number; intervalMs: number;
  totals: { legacyCents: number; modernCents: number; deltaCents: number };
  mismatches: Mismatch[]; resolvedDuringSettle: number; pipelineLag: number;
  ledgerIntegrityViolations: { accountId: string; balanceCents: number; journalCents: number }[];
}
export interface ParityHistory { points: { at: string; parityScore: number; mismatched: number; confirmedDrift: number }[] }

export interface TopicLag { topic: string; group: string; lag: number }
export interface CdcStatus {
  at: string;
  connector: { name: string; state: string; taskState: string | null } | { error: string };
  forwardLag: TopicLag[]; reverseLag: TopicLag[]; totalLag: number; dlqDepth: number | null; error?: string;
}

export interface LoadStatus {
  running: boolean;
  config: { ratePerSec: number; durationSec: number | null; mix: Record<string, number> } | null;
  elapsedSec: number;
  totals: { sent: number; ok: number; rejected: number; failed: number };
  skippedByBackpressure: number;
  routedTo: Record<string, number>;
  fallbacks: number;
  latencyLast30s: { p50Ms: number; p99Ms: number; samples: number };
  series: { t: number; sent: number; ok: number; rejected: number; failed: number }[];
  recentFailures: { at: string; op: string; detail: string }[];
}

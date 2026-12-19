export const MODES = ['LEGACY_ONLY', 'SHADOW_MODE', 'CANARY_SPLIT', 'MODERN_ONLY'] as const;
export type Mode = (typeof MODES)[number];

export const CAPABILITIES = ['accounts', 'transfers'] as const;
export type Capability = (typeof CAPABILITIES)[number];

export interface CapabilityConfig {
  mode: Mode;
  /** 0-100; only used by CANARY_SPLIT. */
  canaryPercent: number;
  updatedAt: string;
  /** Who/what last changed it ("admin", "circuit-breaker: ..."). */
  reason: string;
}

export type Route = 'legacy' | 'modern';

/** Edge (client-facing) shapes. Identical regardless of which backend served the call. */
export interface AccountView {
  id: string;
  customerId: string;
  status: string;
  currency: 'USD';
  balanceCents: number;
  overdraftLimitCents: number;
  availableCents: number;
}

export interface TransferView {
  transferId: string;
  status: 'COMPLETED';
  fromAccountId: string;
  toAccountId: string;
  amountCents: number;
  fromBalanceCents: number;
  toBalanceCents: number;
  createdAt: string;
}

export interface EdgeError {
  code: string;
  detail: string;
}

/** Infrastructure failure classes: these count against modern's health. Business 4xx never do. */
export type Failure = 'connect' | 'timeout' | 'server';

export interface UpstreamResult<T> {
  ok: boolean;
  status: number;
  body: T | EdgeError;
  latencyMs: number;
  failure?: Failure;
  /** True when the request provably never reached business logic (connect error / 503): safe to retry elsewhere. */
  notExecuted?: boolean;
}

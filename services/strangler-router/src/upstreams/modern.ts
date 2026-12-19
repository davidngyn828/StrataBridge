import { config } from '../config';
import type { AccountView, EdgeError, TransferView, UpstreamResult } from '../types';
import { call } from './http';

const unavailable = (r: { status: number; latencyMs: number; failure?: any; notExecuted?: boolean }): UpstreamResult<never> => ({
  ok: false,
  status: r.status >= 500 ? r.status : 502,
  latencyMs: r.latencyMs,
  failure: r.failure,
  notExecuted: r.notExecuted,
  body: { code: 'upstream-unavailable', detail: 'modern-ledger unavailable' },
});

const problem = (json: any, status: number, latencyMs: number): UpstreamResult<never> => {
  const code = json?.code === 'validation-failed' || json?.code === 'malformed-body' ? 'invalid-request' : (json?.code ?? 'rejected');
  const err: EdgeError = { code, detail: String(json?.detail ?? 'rejected') };
  return { ok: false, status, latencyMs, body: err };
};

type TransferReq = { fromAccountId: string; toAccountId: string; amountCents: number };

export const modern = {
  async getAccount(id: string): Promise<UpstreamResult<AccountView>> {
    const r = await call(`${config.modernUrl}/api/v1/accounts/${encodeURIComponent(id)}`);
    if (r.failure) return unavailable(r);
    if (r.status !== 200) return problem(r.json, r.status, r.latencyMs);
    const a = r.json;
    return {
      ok: true,
      status: 200,
      latencyMs: r.latencyMs,
      body: {
        id: a.id,
        customerId: a.customerId,
        status: a.status,
        currency: 'USD',
        balanceCents: a.balanceCents,
        overdraftLimitCents: a.overdraftLimitCents,
        availableCents: a.availableCents,
      },
    };
  },

  /** dryRun=true evaluates without side effects (shadow mode). Real calls must carry the idempotency key. */
  async transfer(idempotencyKey: string | null, req: TransferReq, dryRun = false): Promise<UpstreamResult<TransferView>> {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;
    const r = await call(`${config.modernUrl}/api/v1/transfers${dryRun ? '?dryRun=true' : ''}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(req),
    });
    if (r.failure) return unavailable(r);
    if (r.status !== 200 && r.status !== 201) return problem(r.json, r.status, r.latencyMs);
    const t = r.json;
    return {
      ok: true,
      status: 200,
      latencyMs: r.latencyMs,
      body: {
        transferId: t.transferId,
        status: 'COMPLETED',
        fromAccountId: t.fromAccountId,
        toAccountId: t.toAccountId,
        amountCents: t.amountCents,
        fromBalanceCents: t.fromBalanceCents,
        toBalanceCents: t.toBalanceCents,
        createdAt: t.createdAt,
      },
    };
  },
};

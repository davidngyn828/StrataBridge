import { createHash } from 'node:crypto';
import { config } from '../config';
import type { AccountView, EdgeError, TransferView, UpstreamResult } from '../types';
import { call } from './http';

const STATUS: Record<string, string> = { A: 'ACTIVE', I: 'INACTIVE', F: 'FROZEN' };

/** Legacy RSP_CD -> edge HTTP status + stable error code (same vocabulary modern-ledger uses). */
const ERRORS: Record<string, { status: number; code: string }> = {
  '14': { status: 404, code: 'account-not-found' },
  '51': { status: 422, code: 'insufficient-funds' },
  '62': { status: 422, code: 'account-not-active' },
  '12': { status: 422, code: 'same-account' },
  '30': { status: 400, code: 'invalid-request' },
  '09': { status: 409, code: 'duplicate-transaction' },
};

const unavailable = (r: { status: number; latencyMs: number; failure?: any; notExecuted?: boolean }): UpstreamResult<never> => ({
  ok: false,
  status: r.status >= 500 ? r.status : 502,
  latencyMs: r.latencyMs,
  failure: r.failure,
  notExecuted: r.notExecuted,
  body: { code: 'upstream-unavailable', detail: 'legacy-core unavailable' },
});

const failure = (rsp: any, latencyMs: number, httpStatus: number): UpstreamResult<never> => {
  const m = ERRORS[String(rsp?.RSP_CD)] ?? { status: httpStatus >= 400 ? httpStatus : 422, code: 'rejected' };
  const err: EdgeError = { code: m.code, detail: String(rsp?.DETAIL ?? rsp?.RSP_MSG ?? 'rejected').toLowerCase() };
  return { ok: false, status: m.status, latencyMs, body: err };
};

/** Legacy TXN_ID is <=36 chars of [A-Za-z0-9._-]; derive it deterministically from the client's key. */
export const txnIdFor = (idempotencyKey: string): string =>
  'R' + createHash('sha256').update(idempotencyKey).digest('hex').slice(0, 35);

export const legacy = {
  async getAccount(id: string): Promise<UpstreamResult<AccountView>> {
    const r = await call(`${config.legacyUrl}/legacy/acct/${encodeURIComponent(id)}`);
    if (r.failure) return unavailable(r);
    if (r.status !== 200 || r.json?.RSP_CD !== '00') return failure(r.json, r.latencyMs, r.status);
    const a = r.json;
    return {
      ok: true,
      status: 200,
      latencyMs: r.latencyMs,
      body: {
        id: a.ACCT_ID,
        customerId: a.CUST_NO,
        status: STATUS[a.STAT_CD] ?? 'UNKNOWN',
        currency: 'USD',
        balanceCents: a.BAL_AMT_CTS,
        overdraftLimitCents: a.OD_LMT_CTS,
        availableCents: a.BAL_AMT_CTS + a.OD_LMT_CTS,
      },
    };
  },

  async transfer(
    idempotencyKey: string,
    req: { fromAccountId: string; toAccountId: string; amountCents: number },
  ): Promise<UpstreamResult<TransferView>> {
    const txnId = txnIdFor(idempotencyKey);
    const r = await call(`${config.legacyUrl}/legacy/txn`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        TXN_ID: txnId,
        TXN_TYP: 'XFR',
        ACCT_ID: req.fromAccountId,
        TO_ACCT_ID: req.toAccountId,
        AMT_CTS: req.amountCents,
      }),
    });
    if (r.failure) return unavailable(r);
    if (r.status !== 200 || r.json?.RSP_CD !== '00') return failure(r.json, r.latencyMs, r.status);
    return {
      ok: true,
      status: 200,
      latencyMs: r.latencyMs,
      body: {
        transferId: txnId,
        status: 'COMPLETED',
        fromAccountId: r.json.ACCT_ID,
        toAccountId: r.json.TO_ACCT_ID,
        amountCents: req.amountCents,
        fromBalanceCents: r.json.BAL_AMT_CTS,
        toBalanceCents: r.json.TO_BAL_AMT_CTS,
        createdAt: new Date().toISOString(),
      },
    };
  },
};

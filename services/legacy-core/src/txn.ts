import type { PoolClient } from 'pg';
import { pool } from './db';

// Legacy response codes (ISO 8583-flavoured, as a mainframe would return them).
export const RSP = {
  OK: '00',
  DUPLICATE: '09',
  SAME_ACCT: '12',
  BAD_REQUEST: '30',
  NOT_FOUND: '14',
  CUST_NOT_ACTIVE: '62',
  INSUFFICIENT_FUNDS: '51',
  SYSTEM_ERROR: '96',
} as const;
export type RspCd = (typeof RSP)[keyof typeof RSP];

export type TxnTyp = 'DEP' | 'WDR' | 'XFR';

export interface TxnRequest {
  TXN_ID: string;
  TXN_TYP: TxnTyp;
  ACCT_ID: string;
  TO_ACCT_ID?: string;
  AMT_CTS: number;
}

export interface TxnResult {
  http: number;
  body: Record<string, unknown>;
}

const MSG: Record<RspCd, string> = {
  '00': 'TXN POSTED',
  '09': 'DUPLICATE TXN ID',
  '12': 'INVALID TXN - SAME ACCT',
  '30': 'FORMAT ERROR',
  '14': 'ACCT NOT FOUND',
  '62': 'CUST STATUS RESTRICTED',
  '51': 'INSUFFICIENT FUNDS',
  '96': 'SYSTEM MALFUNCTION',
};

const HTTP: Record<RspCd, number> = {
  '00': 200,
  '09': 409,
  '12': 422,
  '30': 400,
  '14': 404,
  '62': 422,
  '51': 422,
  '96': 500,
};

export const reply = (rsp: RspCd, extra: Record<string, unknown> = {}): TxnResult => ({
  http: HTTP[rsp],
  body: { RSP_CD: rsp, RSP_MSG: MSG[rsp], ...extra },
});

interface AcctRow {
  acct_id: string;
  bal_amt_cts: number;
  od_lmt_cts: number;
  stat_cd: string;
}

/**
 * Rigid legacy validation. Returns a response code, or null when the request
 * is well-formed. Deliberately strict: unknown fields, lower-case ids, or
 * non-integer cents are all rejected, like a fixed-layout mainframe record.
 */
export const validate = (b: unknown): { rsp: RspCd; detail: string } | { req: TxnRequest } => {
  const bad = (detail: string) => ({ rsp: RSP.BAD_REQUEST as RspCd, detail });
  if (typeof b !== 'object' || b === null || Array.isArray(b)) return bad('BODY MUST BE AN OBJECT');
  const o = b as Record<string, unknown>;

  const allowed = new Set(['TXN_ID', 'TXN_TYP', 'ACCT_ID', 'TO_ACCT_ID', 'AMT_CTS']);
  for (const k of Object.keys(o)) if (!allowed.has(k)) return bad(`UNKNOWN FIELD ${k}`);

  const { TXN_ID, TXN_TYP, ACCT_ID, TO_ACCT_ID, AMT_CTS } = o;
  if (typeof TXN_ID !== 'string' || !/^[A-Za-z0-9._-]{1,36}$/.test(TXN_ID)) return bad('TXN_ID INVALID');
  if (TXN_TYP !== 'DEP' && TXN_TYP !== 'WDR' && TXN_TYP !== 'XFR') return bad('TXN_TYP INVALID');
  if (typeof ACCT_ID !== 'string' || !/^[A-Z0-9]{1,12}$/.test(ACCT_ID)) return bad('ACCT_ID INVALID');
  if (typeof AMT_CTS !== 'number' || !Number.isSafeInteger(AMT_CTS) || AMT_CTS <= 0) {
    return bad('AMT_CTS MUST BE POSITIVE INTEGER CENTS');
  }
  if (TXN_TYP === 'XFR') {
    if (typeof TO_ACCT_ID !== 'string' || !/^[A-Z0-9]{1,12}$/.test(TO_ACCT_ID)) return bad('TO_ACCT_ID INVALID');
  } else if (TO_ACCT_ID !== undefined) {
    return bad('TO_ACCT_ID ONLY VALID FOR XFR');
  }
  return { req: { TXN_ID, TXN_TYP, ACCT_ID, AMT_CTS, ...(TO_ACCT_ID ? { TO_ACCT_ID: TO_ACCT_ID as string } : {}) } };
};

const lockAccounts = async (c: PoolClient, ids: string[]): Promise<Map<string, AcctRow>> => {
  // Sorted + FOR UPDATE: two opposite-direction transfers cannot deadlock.
  const sorted = [...new Set(ids)].sort();
  const { rows } = await c.query<AcctRow>(
    `SELECT a.acct_id, a.bal_amt_cts, a.od_lmt_cts, m.stat_cd
       FROM acct_ldgr a JOIN cust_mstr m ON m.cust_no = a.cust_no
      WHERE a.acct_id = ANY($1::varchar[])
      ORDER BY a.acct_id
        FOR UPDATE OF a`,
    [sorted],
  );
  return new Map(rows.map((r) => [r.acct_id, r]));
};

const setBalance = (c: PoolClient, acctId: string, bal: number, txnId: string) =>
  c.query(
    `UPDATE acct_ldgr
        SET bal_amt_cts = $2, lst_updt_src = 'LEG', lst_txn_id = $3, lst_updt_ts = now()
      WHERE acct_id = $1`,
    [acctId, bal, txnId],
  );

/** Posts a transaction atomically. Every account write is tagged LST_UPDT_SRC='LEG'. */
export const postTxn = async (req: TxnRequest): Promise<TxnResult> => {
  if (req.TXN_TYP === 'XFR' && req.ACCT_ID === req.TO_ACCT_ID) return reply(RSP.SAME_ACCT, { TXN_ID: req.TXN_ID });

  const c = await pool.connect();
  try {
    await c.query('BEGIN');

    const ins = await c.query(
      `INSERT INTO txn_jrnl (txn_id, txn_typ, acct_id, to_acct_id, amt_cts)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT (txn_id) DO NOTHING`,
      [req.TXN_ID, req.TXN_TYP, req.ACCT_ID, req.TO_ACCT_ID ?? null, req.AMT_CTS],
    );
    if (ins.rowCount === 0) {
      await c.query('ROLLBACK');
      return reply(RSP.DUPLICATE, { TXN_ID: req.TXN_ID });
    }

    const ids = req.TO_ACCT_ID ? [req.ACCT_ID, req.TO_ACCT_ID] : [req.ACCT_ID];
    const accts = await lockAccounts(c, ids);
    const src = accts.get(req.ACCT_ID);
    const dst = req.TO_ACCT_ID ? accts.get(req.TO_ACCT_ID) : undefined;

    const reject = async (rsp: RspCd): Promise<TxnResult> => {
      await c.query('ROLLBACK');
      return reply(rsp, { TXN_ID: req.TXN_ID });
    };

    if (!src || (req.TXN_TYP === 'XFR' && !dst)) return reject(RSP.NOT_FOUND);
    // Only STAT_CD 'A' customers may transact (I = inactive, F = frozen).
    if (src.stat_cd !== 'A' || (dst && dst.stat_cd !== 'A')) return reject(RSP.CUST_NOT_ACTIVE);

    let srcBal = src.bal_amt_cts;
    let dstBal = dst?.bal_amt_cts;
    if (req.TXN_TYP === 'DEP') {
      srcBal += req.AMT_CTS;
    } else {
      if (srcBal - req.AMT_CTS < -src.od_lmt_cts) return reject(RSP.INSUFFICIENT_FUNDS);
      srcBal -= req.AMT_CTS;
      if (dst && dstBal !== undefined) dstBal += req.AMT_CTS;
    }

    await setBalance(c, req.ACCT_ID, srcBal, req.TXN_ID);
    if (dst && dstBal !== undefined && req.TO_ACCT_ID) await setBalance(c, req.TO_ACCT_ID, dstBal, req.TXN_ID);
    await c.query('COMMIT');

    return reply(RSP.OK, {
      TXN_ID: req.TXN_ID,
      TXN_TYP: req.TXN_TYP,
      ACCT_ID: req.ACCT_ID,
      BAL_AMT_CTS: srcBal,
      ...(dst && dstBal !== undefined ? { TO_ACCT_ID: req.TO_ACCT_ID, TO_BAL_AMT_CTS: dstBal } : {}),
    });
  } catch (err) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    c.release();
  }
};

export const getAccount = async (acctId: string): Promise<TxnResult> => {
  const { rows } = await pool.query(
    `SELECT a.acct_id, a.cust_no, m.stat_cd, a.bal_amt_cts, a.od_lmt_cts,
            a.lst_updt_src, a.lst_txn_id, a.lst_updt_ts
       FROM acct_ldgr a JOIN cust_mstr m ON m.cust_no = a.cust_no
      WHERE a.acct_id = $1`,
    [acctId],
  );
  const r = rows[0];
  if (!r) return reply(RSP.NOT_FOUND, { ACCT_ID: acctId });
  return reply(RSP.OK, {
    RSP_MSG: 'INQUIRY OK',
    ACCT_ID: r.acct_id,
    CUST_NO: r.cust_no,
    STAT_CD: r.stat_cd,
    BAL_AMT_CTS: r.bal_amt_cts,
    OD_LMT_CTS: r.od_lmt_cts,
    LST_UPDT_SRC: r.lst_updt_src,
    LST_TXN_ID: r.lst_txn_id,
    LST_UPDT_TS: (r.lst_updt_ts as Date).toISOString(),
  });
};

export interface SyncRequest {
  TXN_ID: string;
  ACCT_ID: string;
  DELTA_CTS: number;
}

export const validateSync = (b: unknown): { rsp: RspCd; detail: string } | { req: SyncRequest } => {
  const bad = (detail: string) => ({ rsp: RSP.BAD_REQUEST as RspCd, detail });
  if (typeof b !== 'object' || b === null || Array.isArray(b)) return bad('BODY MUST BE AN OBJECT');
  const o = b as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!['TXN_ID', 'ACCT_ID', 'DELTA_CTS', 'SRC'].includes(k)) return bad(`UNKNOWN FIELD ${k}`);
  if (o.SRC !== 'MOD') return bad('SRC MUST BE MOD');
  if (typeof o.TXN_ID !== 'string' || !/^[A-Za-z0-9._-]{1,36}$/.test(o.TXN_ID)) return bad('TXN_ID INVALID');
  if (typeof o.ACCT_ID !== 'string' || !/^[A-Z0-9]{1,12}$/.test(o.ACCT_ID)) return bad('ACCT_ID INVALID');
  if (typeof o.DELTA_CTS !== 'number' || !Number.isSafeInteger(o.DELTA_CTS) || o.DELTA_CTS === 0) {
    return bad('DELTA_CTS MUST BE NON-ZERO INTEGER CENTS');
  }
  return { req: { TXN_ID: o.TXN_ID, ACCT_ID: o.ACCT_ID, DELTA_CTS: o.DELTA_CTS } };
};

/**
 * Reverse-sync interface (the "nightly batch feed" of the migration): applies a balance adjustment
 * that the modern ledger already validated and committed. Business rules are deliberately skipped,
 * the row is tagged LST_UPDT_SRC='MOD' so the ACL drops its CDC event, and redelivery is a no-op.
 */
export const applySync = async (req: SyncRequest): Promise<TxnResult> => {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const ins = await c.query(
      `INSERT INTO rev_sync_jrnl (txn_id, acct_id, delta_cts) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
      [req.TXN_ID, req.ACCT_ID, req.DELTA_CTS],
    );
    if (ins.rowCount === 0) {
      await c.query('ROLLBACK');
      return { http: 200, body: { RSP_CD: RSP.OK, RSP_MSG: 'ALREADY APPLIED', TXN_ID: req.TXN_ID, ACCT_ID: req.ACCT_ID } };
    }
    const upd = await c.query(
      `UPDATE acct_ldgr
          SET bal_amt_cts = bal_amt_cts + $2, lst_updt_src = 'MOD', lst_txn_id = $3, lst_updt_ts = now()
        WHERE acct_id = $1 RETURNING bal_amt_cts`,
      [req.ACCT_ID, req.DELTA_CTS, req.TXN_ID],
    );
    if (upd.rowCount === 0) {
      await c.query('ROLLBACK');
      return reply(RSP.NOT_FOUND, { TXN_ID: req.TXN_ID, ACCT_ID: req.ACCT_ID });
    }
    await c.query('COMMIT');
    return reply(RSP.OK, { RSP_MSG: 'SYNC APPLIED', TXN_ID: req.TXN_ID, ACCT_ID: req.ACCT_ID, BAL_AMT_CTS: upd.rows[0].bal_amt_cts });
  } catch (err) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    c.release();
  }
};
